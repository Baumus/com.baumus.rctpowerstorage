/* eslint-env jest */

'use strict';

jest.mock('homey', () => ({ Device: class {} }), { virtual: true });

const Optimizer = require('../drivers/energy-optimizer/device');

function fixture(enabled = true) {
  const settings = {
    tibber_token: 'fixture',
    tibber_home_id: 'home',
    battery_device_id: 'old',
    target_soc: 85,
    charge_power_kw: 6,
    min_soc_threshold: 7,
  };
  const host = Object.assign(new Optimizer(), {
    homey: { __: (key) => key, clock: { getTimezone: () => 'Europe/Berlin' } },
    getSetting: (key) => settings[key],
    getSettings: () => settings,
    getCapabilityValue: () => enabled,
    controlStopped: !enabled,
    controlEpoch: 1,
    lastOptimizationSlot: Date.now(),
    currentStrategy: { old: true },
    _lastStrategyInputHash: 'old',
    _deviceCache: new Map([['battery:new', {}]]),
    liveEnergyState: { capacity: 10 },
    lastMeterReading: { old: true },
    releaseOverride: jest.fn(),
    setCapabilityValueIfChanged: jest.fn(),
    collectCurrentData: jest.fn(),
    saveHistoricalData: jest.fn(),
    flushStoreWrites: jest.fn(),
    log: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    decisionInputs: jest.fn(async () => ({
      current: () => true, soc: 55, capacity: settings.battery_device_id === 'new' ? 16 : 10,
    })),
    executeOptimizationStrategy: jest.fn(async () => true),
    calculateOptimalStrategy: jest.fn(async () => {
      host.currentStrategy = { reserve: host.getSetting('min_soc_threshold') };
    }),
  });
  host.normalizeNumericSettings();
  const prices = Array.from({ length: 192 }, (_, i) => ({
    startsAt: new Date(Date.now() + i * 900000).toISOString(), total: 0.1,
  }));
  const home = { id: 'home', currentSubscription: { priceInfo: { today: prices } } };
  host._fetchWithRetry = jest.fn(async () => ({
    ok: true, json: async () => ({ data: { viewer: { homes: [home] } } }),
  }));
  const change = (patch) => host.onSettings({
    oldSettings: settings, newSettings: { ...settings, ...patch }, changedKeys: Object.keys(patch),
  });
  return { host, settings, change };
}

describe('optimizer settings commit', function() {
  beforeEach(function() {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-01-15T13:45:00Z'));
  });
  afterEach(function() {
    jest.useRealTimers();
  });

  for (const patch of [
    { min_soc_threshold: 0 },
    { grid_device_id: 'meter' },
    { solar_device_id: 'pv' },
    { battery_device_id: 'new' },
    {
      battery_device_id: 'new',
      grid_device_id: 'meter',
      solar_device_id: 'pv',
      target_soc: 90,
      charge_power_kw: 4,
      min_soc_threshold: 12,
      battery_efficiency_loss: 5,
      min_profit_cent_per_kwh: 3,
      expensive_price_factor: 1.2,
    },
  ]) {
    test(`one fresh decision after Homey commits ${JSON.stringify(patch)}`, async function() {
      const { host, settings, change } = fixture();
      expect(await host.fetchPricesFromTibber()).toBe(true);
      const session = host.priceSession;
      await change(patch);
      expect(host.priceSession).toBe(session);
      if (patch.target_soc) {
        expect(host).toMatchObject({
          normalizedTargetSoc: 0.9,
          normalizedChargePowerKW: 4,
          normalizedEfficiencyLoss: 0.05,
          normalizedMinProfitEurPerKWh: 0.03,
          normalizedExpensivePriceFactor: 1.2,
        });
      }
      expect(host.currentStrategy).toBeNull();
      expect(host._lastStrategyInputHash).toBeNull();
      expect(host.releaseOverride).toHaveBeenCalledTimes(1);
      expect(host.calculateOptimalStrategy).not.toHaveBeenCalled();
      if (patch.battery_device_id || patch.grid_device_id || patch.solar_device_id) {
        expect(host._deviceCache.size).toBe(0);
        expect(host.lastMeterReading).toBeNull();
        expect(host.liveEnergyState).toBeNull();
      }
      Object.assign(settings, patch);
      await host.updateDeviceData();
      await host.updateDeviceData();
      expect(host.error).not.toHaveBeenCalled();
      expect(host._fetchWithRetry).toHaveBeenCalledTimes(1);
      expect(host.calculateOptimalStrategy).toHaveBeenCalledTimes(1);
      expect(host.calculateOptimalStrategy).toHaveBeenCalledWith({
        force: true, measuredSoc: 55, measuredCapacity: patch.battery_device_id ? 16 : 10,
      });
      expect(host.currentStrategy.reserve).toBe(settings.min_soc_threshold);
      expect(host.executeOptimizationStrategy).toHaveBeenCalledTimes(1);
    });
  }

  for (const patch of [
    { battery_device_id: ' ' }, { min_soc_threshold: 95 }, { charge_power_kw: NaN },
    { battery_efficiency_loss: -1 }, { forecast_days: 1.5 }, { tibber_token: '' },
  ]) {
    test(`rejects invalid snapshots atomically ${JSON.stringify(patch)}`, async function() {
      const { host, change } = fixture();
      await expect(change({ target_soc: 91, grid_device_id: 'new', ...patch })).rejects.toThrow();
      expect(host.normalizedTargetSoc).toBe(0.85);
      expect(host.controlEpoch).toBe(1);
      expect(host._deviceCache.size).toBe(1);
      expect(host.currentStrategy).toEqual({ old: true });
      expect(host.releaseOverride).not.toHaveBeenCalled();
      expect(host.calculateOptimalStrategy).not.toHaveBeenCalled();
      expect(host._fetchWithRetry).not.toHaveBeenCalled();
    });
  }

  test('zero reserve does not clear a partly charged battery log at the default threshold', async function() {
    const { host, settings, change } = fixture(false);
    await change({ min_soc_threshold: 0 });
    settings.min_soc_threshold = 0;
    host.batteryChargeLog = [{ charged: 1 }];
    host.lastMeterReading = null;
    host.getDeviceById = () => ({});
    host.getCapabilitySafe = (device, key) => (key === 'measure_battery' ? 5 : 0);
    host.queueStoreValue = jest.fn();
    await host.trackBatteryCharging(0);
    expect(host.lastMeterReading).not.toBeNull();
    expect(host.batteryChargeLog).toHaveLength(1);
  });

  test('a simultaneous tariff change recovers first and replans once with the new battery', async function() {
    const { host, settings, change } = fixture();
    await host.fetchPricesFromTibber();
    const patch = { tibber_token: 'replacement', battery_device_id: 'new', charge_power_kw: 2 };
    await change(patch);
    expect(host.priceCache).toEqual([]);
    expect(host.normalizedChargePowerKW).toBe(2);
    expect(host._fetchWithRetry).toHaveBeenCalledTimes(1);
    Object.assign(settings, patch);
    await host.updateDeviceData();
    expect(host.calculateOptimalStrategy).not.toHaveBeenCalled();
    await host.updateDeviceData();
    await host.updateDeviceData();
    expect(host._fetchWithRetry).toHaveBeenCalledTimes(2);
    expect(host.calculateOptimalStrategy).toHaveBeenCalledTimes(1);
    expect(host.calculateOptimalStrategy).toHaveBeenCalledWith(expect.objectContaining({ measuredCapacity: 16 }));
  });

  test('disabled stays idle even with cached prices', async function() {
    const { host, change } = fixture(false);
    host.priceCache = [{}];
    await change({ battery_device_id: 'new', charge_power_kw: 3 });
    await host.updateDeviceData();
    expect(host.controlStopped).toBe(true);
    expect(host.normalizedChargePowerKW).toBe(3);
    expect(host.currentStrategy).toBeNull();
    expect(host._deviceCache.size).toBe(0);
    expect(host.releaseOverride).not.toHaveBeenCalled();
    expect(host.calculateOptimalStrategy).not.toHaveBeenCalled();
    expect(host._fetchWithRetry).not.toHaveBeenCalled();
  });
});
