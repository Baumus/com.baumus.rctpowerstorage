'use strict';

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
    const minutesSinceMidnight = now.getHours() * 60 + now.getMinutes();
    const intervalIndex = Math.floor(minutesSinceMidnight / INTERVAL_MINUTES); // 0-95
    let latestSolarPower = null;
    let latestGridPower = null;
    let latestBatteryPower = null;

    const forecastDays = host.getSettingOrDefault('forecast_days', DEFAULT_FORECAST_DAYS);

    // Collect solar production data
    const solarDeviceId = typeof host.getSetting === 'function' ? host.getSetting('solar_device_id') : '';
    if (solarDeviceId && solarDeviceId.trim() !== '') {
      try {
        const solarDevice = host.getDeviceById('solar-panel', solarDeviceId);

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
        const gridDevice = host.getDeviceById('grid-meter', gridDeviceId);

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
        const batteryDevice = host.getDeviceById('rct-power-storage-dc', batteryDeviceId);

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

    // Only combine values read during this poll. Unconfigured sources contribute
    // zero; unknown readings from configured devices invalidate this balance.
    const pv = solarDeviceId?.trim() ? latestSolarPower : 0;
    const battery = batteryDeviceId?.trim() ? latestBatteryPower : 0;
    const load = houseLoadWatts(latestGridPower, pv, battery);
    if (!host.houseLoadHistory) host.houseLoadHistory = {};
    appendSample(host.houseLoadHistory, intervalIndex, load, forecastDays);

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
