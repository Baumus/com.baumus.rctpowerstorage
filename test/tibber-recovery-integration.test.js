/* eslint-env jest */

'use strict';

jest.mock('homey', () => ({ Device: class {} }), { virtual: true });

const { coverage } = require('../drivers/energy-optimizer/services/tibber-prices');
const service = require('../drivers/energy-optimizer/services/strategy-calculation');
const Optimizer = require('../drivers/energy-optimizer/device');

function entries(start, count) {
  return Array.from({ length: count }, (_, i) => ({
    startsAt: new Date(start + 900000 * i).toISOString(),
    total: i - 1,
  }));
}

function response(today, tomorrow = [], id = 'a') {
  const home = { id, currentSubscription: { priceInfo: { today, tomorrow } } };
  return { ok: true, json: async () => ({ data: { viewer: { homes: [home] } } }) };
}

function fixture() {
  const host = new Optimizer();
  Object.assign(host, {
    homey: { __: (k) => k, clock: { getTimezone: () => 'Europe/Berlin' } },
    getSetting: (k) => ({ tibber_home_id: host.home, tibber_token: 'fixture', battery_device_id: 'mock' })[k],
    home: 'a',
    getCapabilityValue: () => true,
    getStoreValue: () => null,
    setCapabilityValueIfChanged: jest.fn(),
    setAvailable: jest.fn(),
    setUnavailable: jest.fn(),
    log: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    collectCurrentData: jest.fn(),
    decisionInputs: jest.fn(async () => null),
    calculateOptimalStrategy: jest.fn(),
    executeOptimizationStrategy: jest.fn(),
    releaseOverride: jest.fn(),
    _fetchWithRetry: jest.fn(),
  });
  return host;
}

describe('Tibber recovery through optimizer ticks', function() {
  beforeEach(function() {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-01-15T13:45:00Z'));
  });
  afterEach(function() {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  test('fresh telemetry restores only a future preview in a reserved quarter', async function() {
    const host = fixture();
    const preview = { previewOnly: true, chargeIntervals: [] };
    const plan = jest.spyOn(service, 'calculateOptimalStrategy').mockResolvedValue(preview);
    host._fetchWithRetry.mockResolvedValueOnce(response(entries(Date.now(), 133)));
    await host.fetchPricesFromTibber();
    host.lastOptimizationSlot = Date.now();
    host.currentStrategy = null;
    await host.updateDeviceData();
    expect(plan).not.toHaveBeenCalled();
    host.decisionInputs.mockResolvedValue({ current: () => true, soc: 9, capacity: 23.4 });
    await host.updateDeviceData();
    await host.updateDeviceData();
    expect(plan).toHaveBeenCalledTimes(1);
    expect(plan.mock.calls[0][1].previewAfter).toBe(Date.now());
    expect(host.displayStrategy()).toBe(preview);
    expect(host.currentStrategy).toBeNull();
    expect(host.executeOptimizationStrategy).not.toHaveBeenCalled();
    expect(host.lastOptimizationSlot).toBe(Date.now());
    jest.advanceTimersByTime(900000);
    expect(host.displayStrategy()).toBeNull();
  });

  test('discard a preview if control changes while solving', async function() {
    const host = fixture();
    host.controlEpoch = 1;
    host._fetchWithRetry.mockResolvedValueOnce(response(entries(Date.now(), 133)));
    await host.fetchPricesFromTibber();
    host.lastOptimizationSlot = Date.now();
    host.decisionInputs.mockResolvedValue({ current: () => true, soc: 9, capacity: 23.4 });
    const solve = jest.spyOn(service, 'calculateOptimalStrategy').mockImplementation(async () => {
      host.controlEpoch = 2;
      return { previewOnly: true };
    });
    await host.updateDeviceData();
    expect(solve).toHaveBeenCalled();
    expect(host.planPreview).toBeUndefined();
  });

  test('missed Berlin fetch; release precedes retries; no catch-up on successful boundary', async function() {
    const host = fixture();
    const today = entries(Date.now(), 37);
    const tomorrow = entries(Date.parse('2026-01-15T23:00:00Z'), 96);
    host._fetchWithRetry.mockResolvedValueOnce(response(today));
    expect(await host.fetchPricesFromTibber()).toBe(true);
    host.currentStrategy = { old: true };
    host.controlledId = 'mock';
    host.releaseOverride.mockImplementation(() => {
      host.controlledId = null;
    });
    jest.advanceTimersByTime(29 * 60000);
    host._fetchWithRetry.mockImplementationOnce(async () => {
      expect(host.releaseOverride).toHaveBeenCalledWith(true);
      return response([], tomorrow.slice(1));
    });
    await host.updateDeviceData();
    expect(host.currentStrategy).toBeNull();
    expect(host.priceCache).toContainEqual(today[1]);
    expect(host.setCapabilityValueIfChanged).toHaveBeenLastCalledWith('optimizer_status', 'status.prices_incomplete');
    await host.updateDeviceData();
    expect(host._fetchWithRetry).toHaveBeenCalledTimes(2);
    jest.advanceTimersByTime(60000);
    host._fetchWithRetry.mockResolvedValueOnce(response([], [tomorrow[0]]));
    await host.updateDeviceData();
    expect(host.setCapabilityValueIfChanged).toHaveBeenLastCalledWith('optimizer_status', 'status.prices_ready');
    expect(host.decisionInputs).not.toHaveBeenCalled();
    await host.updateDeviceData();
    expect(host.decisionInputs).toHaveBeenCalledTimes(1);
    expect(host.setCapabilityValueIfChanged).toHaveBeenLastCalledWith('optimizer_status', 'status.plan_waiting');
    expect(host.priceCache).toContainEqual(tomorrow[0]);
    expect(host.calculateOptimalStrategy).not.toHaveBeenCalled();
    expect(host.executeOptimizationStrategy).not.toHaveBeenCalled();
    expect(host.setAvailable).not.toHaveBeenCalled();
    expect(host.error).not.toHaveBeenCalled();
  });

  test('startup gap blocks planning, exception settles and retries only after backoff', async function() {
    const host = fixture();
    const today = entries(Date.now(), 37);
    host._fetchWithRetry.mockResolvedValueOnce(response(today.slice(1)))
      .mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(response(today));
    await host.startOptimizer();
    expect(host.setCapabilityValueIfChanged).toHaveBeenLastCalledWith('optimizer_status', 'status.prices_incomplete');
    jest.advanceTimersByTime(60000);
    await host.updateDeviceData();
    jest.advanceTimersByTime(119999);
    await host.updateDeviceData();
    expect(host._fetchWithRetry).toHaveBeenCalledTimes(2);
    jest.advanceTimersByTime(1);
    await host.updateDeviceData();
    expect(host.priceCache).toEqual(today);
    expect(host.executeOptimizationStrategy).not.toHaveBeenCalled();
    expect(host.calculateOptimalStrategy).not.toHaveBeenCalled();
  });

  test('hung body times out; late completion cannot replace newer cache', async function() {
    const host = fixture();
    let resolve;
    const body = new Promise((done) => {
      resolve = done;
    });
    host._fetchWithRetry.mockResolvedValueOnce({ ok: true, json: () => body });
    const first = host.fetchPricesFromTibber();
    await jest.advanceTimersByTimeAsync(45000);
    expect(await first).toBe(false);
    const today = entries(Date.parse('2026-01-15T13:45:00Z'), 37);
    jest.advanceTimersByTime(60000);
    host._fetchWithRetry.mockResolvedValueOnce(response(today));
    expect(await host.fetchPricesFromTibber()).toBe(true);
    resolve(await response([{ ...today[0], total: 99 }]).json());
    await jest.advanceTimersByTimeAsync(0);
    expect(host.priceCache).toEqual(today);
  });

  test('changed home and OFF invalidate outstanding responses and backoff', async function() {
    const host = fixture();
    const today = entries(Date.now(), 37);
    let resolve;
    host._fetchWithRetry.mockReturnValueOnce(new Promise((done) => {
      resolve = done;
    }));
    const first = host.fetchPricesFromTibber();
    host.home = 'b';
    host._fetchWithRetry.mockResolvedValueOnce(response([today[1]], [], 'b'));
    expect(await host.fetchPricesFromTibber()).toBe(false);
    resolve(response(today));
    expect(await first).toBe(false);
    expect(host.priceCache).toEqual([today[1]]);
    host.cancelControl();
    host.controlStopped = false;
    host._fetchWithRetry.mockReturnValueOnce(new Promise((done) => {
      resolve = done;
    }));
    const late = host.fetchPricesFromTibber();
    host.cancelControl();
    resolve(response(today, [], 'b'));
    expect(await late).toBe(false);
    expect(host.priceCache).toEqual([]);
    expect(host.priceSession).toBeNull();
  });

  test('onSettings waits for the committed home; next poll only refreshes prices', async function() {
    const host = fixture();
    host.saveHistoricalData = jest.fn();
    host.flushStoreWrites = jest.fn();
    host.normalizeNumericSettings = jest.fn();
    await host.onSettings({ changedKeys: ['tibber_home_id'], newSettings: { tibber_home_id: 'b' } });
    expect(host._fetchWithRetry).not.toHaveBeenCalled();
    host.home = 'b';
    const today = entries(Date.now(), 37);
    host._fetchWithRetry.mockResolvedValueOnce(response(today, [], 'b'));
    await host.updateDeviceData();
    expect(host.priceCache).toEqual(today);
    expect(host.calculateOptimalStrategy).not.toHaveBeenCalled();
    expect(host.executeOptimizationStrategy).not.toHaveBeenCalled();
    expect(host.error).not.toHaveBeenCalled();
  });

  test('R-001: elapsed optional gap republishes 94 slots without a fetch or dispatch', async function() {
    const host = fixture();
    const today = entries(Date.now(), 37);
    const tomorrow = entries(Date.parse('2026-01-15T23:00:00Z'), 96);
    host._fetchWithRetry.mockResolvedValueOnce(response(today, tomorrow.slice(1)));
    expect(await host.fetchPricesFromTibber()).toBe(true);
    expect(host.priceCache).toEqual(today);
    jest.setSystemTime(new Date('2026-01-15T23:30:00Z'));
    const state = coverage(host);
    expect(state).toMatchObject({ complete: true, fetchDue: false });
    expect(state.cache).toHaveLength(94);
    expect(host.priceCache).toHaveLength(94);
    expect(host.priceCache).toEqual(tomorrow.slice(2));
    await host.updateDeviceData();
    await host.updateDeviceData();
    expect(host._fetchWithRetry).toHaveBeenCalledTimes(1);
    expect(host.calculateOptimalStrategy).not.toHaveBeenCalled();
    expect(host.executeOptimizationStrategy).not.toHaveBeenCalled();
  });

  test('optional slots behind a gap stay out of planning but survive the next merge', async function() {
    const host = fixture();
    const today = entries(Date.now(), 37);
    const tomorrow = entries(Date.parse('2026-01-15T23:00:00Z'), 96);
    host._fetchWithRetry.mockResolvedValueOnce(response(today, tomorrow.slice(1)))
      .mockResolvedValueOnce(response([], [tomorrow[0]]));
    expect(await host.fetchPricesFromTibber()).toBe(true);
    expect(host.priceCache).toEqual(today);
    jest.advanceTimersByTime(900000);
    await host.updateDeviceData();
    expect(host.priceCache).toEqual([...today.slice(1), ...tomorrow]);
    expect(host.executeOptimizationStrategy).not.toHaveBeenCalled();
  });

  test('late startup success across a boundary cannot trigger immediate dispatch', async function() {
    const host = fixture();
    const today = entries(Date.now(), 133);
    jest.advanceTimersByTime(899000);
    host._fetchWithRetry.mockImplementation(async () => {
      jest.advanceTimersByTime(2000);
      return response(today);
    });
    await host.startOptimizer();
    expect(host.setCapabilityValueIfChanged).toHaveBeenLastCalledWith('optimizer_status', 'status.prices_ready');
    expect(host.decisionInputs).not.toHaveBeenCalled();
    await host.updateDeviceData();
    expect(host.decisionInputs).toHaveBeenCalledTimes(1);
    expect(host.setCapabilityValueIfChanged).toHaveBeenLastCalledWith('optimizer_status', 'status.plan_waiting');
    expect(host.calculateOptimalStrategy).not.toHaveBeenCalled();
    expect(host.executeOptimizationStrategy).not.toHaveBeenCalled();
    expect(host.error).not.toHaveBeenCalled();
  });
});
