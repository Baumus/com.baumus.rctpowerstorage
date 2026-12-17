'use strict';

const ranges = {
  target_soc: [50, 100, 5],
  reserve_soc: [10, 40],
  charge_power_kw: [1, 6, 0.5],
  battery_efficiency_loss: [0, 25],
  solar_feed_in_cent_per_kwh: [0, 100, 0.01],
  wear_cent_kwh: [0, 20, 0.01],
  pv_detection_w: [20, 300],
  grid_tolerance_w: [20, 300],
  forecast_days: [1, 14],
  daily_fetch_hour: [0, 23],
};

function validate(key, value, [min, max, step = 1] = ranges[key]) {
  const ticks = (value - min) / step;
  if (!Number.isFinite(value) || value < min || value > max || Math.abs(ticks - Math.round(ticks)) > 1e-7) {
    throw new Error(`Invalid setting: ${key} (${min}–${max}, step ${step})`);
  }
}

function zone(host) {
  return host.homey?.clock?.getTimezone?.() || 'Europe/Berlin';
}

function floor(host) {
  const value = host.getSetting?.('reserve_soc');
  if (Number.isInteger(value) && value >= 10 && value <= 40) return value;
  const legacy = host.getSettingOrDefault?.('min_soc_threshold', 10) ?? host.getSetting?.('min_soc_threshold');
  return Number.isInteger(legacy) && legacy > 10 && legacy <= 20 ? legacy : 10;
}

module.exports = { ranges, validate, zone, floor };

function returnMode(settings) {
  const {
    default_soc_strategy: strategy, default_max_grid_charge_power: watts,
    default_use_grid_power_enabled: grid, max_grid_charge_power: limit,
  } = settings;
  validate('max_grid_charge_power', limit, [0, 6000]);
  if (settings.native_return === true) return ['Internal', 0, false];
  validate('default_max_grid_charge_power', watts, [0, limit]);
  if (typeof grid !== 'boolean' || !['Internal', 'Schedule', 'SOC', 'Constant', 'Middle Voltage', 'External'].includes(strategy)
    || (grid && (strategy !== 'External' || watts === 0))) {
    throw new Error('Invalid return mode: grid requires External and positive power');
  }
  return [strategy, watts, grid];
}

module.exports.returnMode = returnMode;
