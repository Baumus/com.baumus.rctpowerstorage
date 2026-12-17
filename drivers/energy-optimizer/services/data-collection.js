'use strict';

const { zone } = require('../../../lib/settings-policy');
const { getMinutesSinceMidnightInTimeZone } = require('../sunrise-core');

const { houseLoadWatts } = require('../house-load');

const {
  INTERVAL_MINUTES,
  DEFAULT_FORECAST_DAYS,
} = require('../constants');

function appendSample(history, slot, value, limit) {
  if (!Number.isFinite(value)) return;
  if (!Array.isArray(history[slot])) history[slot] = [];
  const samples = history[slot];
  samples.push(value);
  if (samples.length > limit) samples.shift();
}

// Grid/PV default to 60 s and battery to 20 s. Allow one actual poll
// (never over a minute), and at most the fastest cycle across all registers.
// Each optimizer consumes each acquisition at most once, even across cache hits.
function aligned(host, sources, now) {
  if (!host.usedPowerTimes) host.usedPowerTimes = new WeakMap();
  const times = [];
  let skew = 60000;
  for (const [device, watts, count] of sources) {
    const sample = device?.powerSample;
    if (!sample || device.deleted || sample.watts !== watts || !Number.isFinite(watts)
      || !Number.isFinite(sample.interval) || sample.interval <= 0
      || !Array.isArray(sample.times) || sample.times.length !== count) return false;
    const previous = host.usedPowerTimes.get(device) || [];
    const age = Math.min(sample.interval, 60000);
    skew = Math.min(skew, age);
    for (const [index, time] of sample.times.entries()) {
      if (!Number.isSafeInteger(time) || time <= (previous[index] || 0)
        || time > now || now - time > age) return false;
      times.push(time);
    }
  }
  if (Math.max(...times) - Math.min(...times) > skew) return false;
  for (const [device] of sources) host.usedPowerTimes.set(device, device.powerSample.times);
  return true;
}

/**
 * Data collection for forecasting.
 * Host-based service module: operates on the EnergyOptimizerDevice instance.
 */
async function collectCurrentData(host) {
  if (!host.getCapabilityValue || !host.getCapabilityValue('onoff')) {
    return; // Optimizer is disabled
  }

  try {
    const now = new Date();
    const minutesSinceMidnight = getMinutesSinceMidnightInTimeZone(now, zone(host));
    const intervalIndex = Math.floor(minutesSinceMidnight / INTERVAL_MINUTES); // 0-95
    let solarDevice;
    let gridDevice;
    let batteryDevice;
    let latestSolarPower = null;
    let latestGridPower = null;
    let latestBatteryPower = null;

    const forecastDays = host.getSettingOrDefault('forecast_days', DEFAULT_FORECAST_DAYS);

    // Collect solar production data
    const solarDeviceId = typeof host.getSetting === 'function' ? host.getSetting('solar_device_id') : '';
    if (solarDeviceId && solarDeviceId.trim() !== '') {
      try {
        solarDevice = host.getDeviceById('solar-panel', solarDeviceId);

        if (solarDevice && solarDevice.hasCapability('measure_power')) {
          const solarPower = solarDevice.getCapabilityValue('measure_power');
          if (Number.isFinite(solarPower)) latestSolarPower = solarPower;

          appendSample(host.productionHistory, intervalIndex, solarPower, forecastDays);
        }
      } catch (error) {
        // Solar device not found or error - not critical
        host.logThrottled('solar-device-error', 5 * 60 * 1000, 'Solar device not accessible:', error.message);
      }
    }

    // Collect consumption data from grid meter
    const gridDeviceId = typeof host.getSetting === 'function' ? host.getSetting('grid_device_id') : '';
    if (gridDeviceId && gridDeviceId.trim() !== '') {
      try {
        gridDevice = host.getDeviceById('grid-meter', gridDeviceId);

        if (gridDevice && gridDevice.hasCapability('measure_power')) {
          const gridPower = gridDevice.getCapabilityValue('measure_power');
          if (Number.isFinite(gridPower)) latestGridPower = gridPower;

          appendSample(host.consumptionHistory, intervalIndex, gridPower, forecastDays);
        }
      } catch (error) {
        // Grid device not found or error - not critical
        host.logThrottled('grid-device-error', 5 * 60 * 1000, 'Grid device not accessible:', error.message);
      }
    }

    // Collect battery power data
    const batteryDeviceId = typeof host.getSetting === 'function' ? host.getSetting('battery_device_id') : '';
    if (batteryDeviceId && batteryDeviceId.trim() !== '') {
      try {
        batteryDevice = host.getDeviceById('rct-power-storage-dc', batteryDeviceId);

        if (batteryDevice) {
          // Battery driver provides measure_power
          const batteryPower = host.getCapabilitySafe(batteryDevice, 'measure_power');
          latestBatteryPower = (typeof batteryPower === 'number' && Number.isFinite(batteryPower)) ? batteryPower : null;

          appendSample(host.batteryHistory, intervalIndex, batteryPower, forecastDays);

          // Track charging events with prices for cost calculation
          // Always call this regardless of current power to track meter deltas
          await host.trackBatteryCharging(batteryPower);
        }
      } catch (error) {
        // Battery device not found or error - not critical
        host.logThrottled('battery-device-error', 5 * 60 * 1000, 'Battery device not accessible:', error.message);
      }
    }

    const sources = [[gridDevice, latestGridPower, 1]];
    if (solarDeviceId?.trim()) sources.push([solarDevice, latestSolarPower, 2]);
    if (batteryDeviceId?.trim()) sources.push([batteryDevice, latestBatteryPower, 1]);
    if (aligned(host, sources, now.getTime())) {
      const load = houseLoadWatts(latestGridPower, latestSolarPower ?? 0, latestBatteryPower ?? 0);
      if (!host.houseLoadHistory) host.houseLoadHistory = {};
      appendSample(host.houseLoadHistory, intervalIndex, load, forecastDays);
    }

    if (typeof host.updateLiveEnergyState === 'function') {
      host.updateLiveEnergyState({
        solarPowerW: latestSolarPower,
        gridPowerW: latestGridPower,
        batteryPowerW: latestBatteryPower,
        source: 'data-collection',
        updatedAt: now.toISOString(),
      });
    }

    // Save historical data every hour (at intervals 0, 4, 8, etc.)
    if (intervalIndex % 4 === 0) {
      await host.saveHistoricalData();
    }
  } catch (error) {
    host.error('Error collecting data:', error);
  }
}

module.exports = {
  collectCurrentData,
};
