/* eslint-env jest */

'use strict';

jest.mock('homey', () => ({ Device: class {} }), { virtual: true });

const core = require('../drivers/energy-optimizer/plan-worker');

const plan = jest.spyOn(core, 'optimizeStrategyWithLp');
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

async function delayedChange(first) {
  const state = fixture();
  const { host, change } = state;
  expect(await host.fetchPricesFromTibber()).toBe(true);
  const session = host.priceSession;
  let release;
  host.releaseOverride.mockImplementationOnce(() => new Promise((resolve) => {
    release = resolve;
  }));
  const pending = change(first);
  expect(host.controlStopped).toBe(true);
  return {
    ...state, session, release, pending,
  };
}

describe('optimizer settings commit', function() {
  beforeEach(function() {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-01-15T13:45:00Z'));
  });
  afterEach(function() {
    jest.useRealTimers();
  });

  test('changing only the inactive margin does not invalidate dispatch', async function() {
    const { host, change } = fixture();
    const strategy = host.currentStrategy;
    await change({ min_profit_cent_per_kwh: 3 });
    expect(host.currentStrategy).toBe(strategy);
    expect(host.releaseOverride).not.toHaveBeenCalled();
    expect(host.calculateOptimalStrategy).not.toHaveBeenCalled();
  });

  for (const patch of [
    { min_soc_threshold: 0 },
    { solar_feed_in_cent_per_kwh: 0 },
    { solar_feed_in_cent_per_kwh: 12 },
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
      expect(host.solarTariffEurPerKWh).toBe((patch.solar_feed_in_cent_per_kwh ?? 7) / 100);
      if (patch.target_soc) {
        expect(host).toMatchObject({
          normalizedTargetSoc: 0.9,
          normalizedChargePowerKW: 4,
          normalizedEfficiencyLoss: 0.05,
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
    { solar_feed_in_cent_per_kwh: -1 }, { solar_feed_in_cent_per_kwh: 101 },
    { solar_feed_in_cent_per_kwh: '7' }, { solar_feed_in_cent_per_kwh: NaN },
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

  for (const tariffFirst of [false, true]) {
    test(`overlap: tariff first = ${tariffFirst}, recover once then plan at committed power`, async function() {
      const tariff = { tibber_token: 'replacement' };
      const params = { target_soc: 91, charge_power_kw: 3 };
      const [first, second] = tariffFirst ? [tariff, params] : [params, tariff];
      const {
        host, settings, change, pending, release,
      } = await delayedChange(first);
      // Test the settings/dispatch race, not host-dependent worker timing.
      plan.mockClear().mockResolvedValue({
        chargeIntervals: [], dischargeIntervals: [], totalChargeKWh: 0, totalDischargeKWh: 0, savings: 0,
      });
      host.calculateOptimalStrategy = Optimizer.prototype.calculateOptimalStrategy;
      host.getDeviceById = () => ({ getSetting: () => 5000, readControlSoc: async () => 50 });
      host.calculateBatteryEnergyCost = () => null;
      await change(second);
      Object.assign(settings, second);
      await host.updateDeviceData();
      expect(host.controlStopped).toBe(true);
      release();
      await pending;
      expect(host.priceSession === null).toBe(true);
      expect(host.priceCache).toEqual([]);
      expect(host.refreshPriceSettings).toBe(true);
      expect(host.releaseOverride).toHaveBeenCalledTimes(1);
      await host.updateDeviceData();
      expect(host._fetchWithRetry).toHaveBeenCalledTimes(1);
      Object.assign(settings, first);
      await host.updateDeviceData();
      expect(host._fetchWithRetry.mock.calls[1][1].headers.Authorization).toBe('Bearer replacement');
      expect(plan).not.toHaveBeenCalled();
      await host.updateDeviceData();
      await host.updateDeviceData();
      expect(host.error).not.toHaveBeenCalled();
      expect(host._fetchWithRetry).toHaveBeenCalledTimes(2);
      expect(plan).toHaveBeenCalledTimes(1);
      expect(plan.mock.calls[0][1]).toMatchObject({ chargePowerKW: 3, targetSoc: 0.91 });
      expect(host.executeOptimizationStrategy).toHaveBeenCalledTimes(1);
    });
  }

  test('rejected overlap leaves the pending target and settled prices intact', async function() {
    const {
      host, change, pending, release, session,
    } = await delayedChange({ target_soc: 91 });
    await expect(change({ tibber_token: '', charge_power_kw: 2 })).rejects.toThrow();
    release();
    await pending;
    expect(host.priceSession).toBe(session);
    expect(host.refreshPriceSettings).toBe(false);
    expect(host.normalizedTargetSoc).toBe(0.91);
    expect(host.normalizedChargePowerKW).toBe(6);
    expect(host.releaseOverride).toHaveBeenCalledTimes(1);
  });

  for (const deleting of [false, true]) {
    test(`pending settings never resume after ${deleting ? 'deletion' : 'OFF'}`, async function() {
      const { host, pending, release } = await delayedChange({ target_soc: 91 });
      host.setStoreValue = jest.fn();
      if (deleting) await host.onDeleted();
      else await host.onCapabilityOnoff(false);
      release();
      await pending;
      await host.updateDeviceData();
      expect(host.controlStopped).toBe(true);
      expect(host.priceSession).toBeNull();
      expect(host.calculateOptimalStrategy).not.toHaveBeenCalled();
    });
  }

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
