/* eslint-env jest */

'use strict';

const slotDelivery = require('../drivers/energy-optimizer/services/slot-delivery');
const { checkActiveSoc } = require('../drivers/energy-optimizer/services/strategy-execution');
const readInputs = require('../drivers/energy-optimizer/services/decision-inputs');

jest.mock('homey', () => ({
  Device: class {

    async setUnavailable(message) {
      this.unavailableReason = message;
    }

  },
}), { virtual: true });
jest.mock('../drivers/energy-optimizer/plan-worker', () => ({
  optimizeStrategyWithLp: jest.fn(),
}));

const { optimizeStrategyWithLp } = require('../drivers/energy-optimizer/plan-worker');
const Optimizer = require('../drivers/energy-optimizer/device');
const towerSoc = require('../lib/tower-soc');
const Battery = require('../drivers/rct-power-storage-dc/device');
const { Identifier, SOCStrategy, BatteryStatus } = require('../lib/rctjavalib/datagram');

const Connection = require('../lib/rctjavalib/connection');
const Parser = require('../lib/rctjavalib/parse');
const { Command, Datagram } = require('../lib/rctjavalib/datagram');

const strategy = Identifier.POWER_MNG_SOC_STRATEGY;
const power = Identifier.POWER_MNG_BATTERY_POWER_EXTERN_W;
const grid = Identifier.POWER_MNG_USE_GRID_POWER_ENABLE;
const normal = [[strategy, SOCStrategy.SCHEDULE], [power, 120], [grid, false]];
const charge = [[strategy, SOCStrategy.EXTERNAL], [power, -500], [grid, true]];
const full = [charge[0], [power, -6000], charge[2]];
const hold = [[strategy, SOCStrategy.EXTERNAL], [power, 0], [grid, true]];

function sdk(id, store) {
  return {
    log: jest.fn(),
    error: jest.fn(),
    homey: {
      __: (key) => key, i18n: { getLanguage: () => 'en' }, setTimeout, clearTimeout,
    },
    getData: () => ({ id }),
    getStoreValue: (key) => store.get(key),
    setStoreValue: jest.fn(async (key, value) => store.set(key, value)),
    unsetStoreValue: jest.fn(async (key) => store.delete(key)),
    setWarning: jest.fn(),
    unsetWarning: jest.fn(),
    setAvailable: jest.fn(),
    setUnavailable: jest.fn(),
  };
}

function fixture() {
  const values = new Map(normal);
  const store = new Map([['optimizer_enabled', false]]);
  const journal = new Map();
  const settings = {
    default_soc_strategy: 'Schedule',
    default_max_grid_charge_power: 120,
    default_use_grid_power_enabled: false,
    max_grid_charge_power: 500,
    enable_inverter_management: true,
    battery_device_id: 'battery',
    battery_capacity: 10,
  };
  const conn = {
    async writeMode(steps, { signal }) {
      let verified = 0;
      for (const { identifier, value } of steps) {
        if (signal?.aborted) return { outcome: verified ? 'partial' : 'cancelled', verified };
        try {
          await this.write(identifier, value);
        } catch (error) {
          if (error.code === 'BATTERY_NOT_NORMAL') throw error;
          return { outcome: 'unknown', verified, error };
        }
        verified += 1;
      }
      return { outcome: 'verified', verified };
    },
    cache: { entries: new Map() },
    queryFloat32: jest.fn(async () => 0.5),
    close: jest.fn(),
    query: jest.fn(async (reg) => (reg === strategy ? SOCStrategy.toString(values.get(reg)) : Number(values.get(reg)))),
    write: jest.fn(async (reg, value) => values.set(reg, value)),
  };
  const battery = Object.assign(new Battery(), sdk('battery', journal), {
    conn,
    _controlTowerCount: 1,
    getSetting: (key) => settings[key],
    getCapabilityValue: () => 50,
    setCapSOCStrategy: jest.fn(),
  });

  async function boot() {
    const caps = {};
    const listeners = {};
    const host = Object.assign(new Optimizer(), sdk('optimizer', store), {
      getDeviceById: () => battery,
      getSetting: (key) => settings[key],
      getSettings: () => settings,
      getCapabilitySafe: () => 50,
      hasCapability: () => true,
      getCapabilityValue: (key) => caps[key],
      setCapabilityValue: async (key, value) => {
        caps[key] = value;
      },
      registerCapabilityListener: (key, fn) => {
        listeners[key] = fn;
      },
      startPolling: jest.fn(),
      validateConfiguration: () => ({ valid: true }),
      decisionInputs: async () => ({ current: () => true, soc: 50, capacity: 10 }),
      collectGridPower: () => 0,
      collectCurrentData: jest.fn(),
      saveHistoricalData: jest.fn(),
      logBatteryModeChange: jest.fn(),
      updateBatteryStatus: jest.fn(),
      fetchPricesFromTibber: jest.fn(async () => {
        host.priceCache = [{ startsAt: new Date().toISOString(), total: 0.1 }];
        return true;
      }),
    });
    await host.onInit();
    const toggle = async (value) => {
      const accepted = listeners.onoff(value);
      const completion = host.switchTask;
      await accepted;
      caps.onoff = value;
      await completion;
    };
    return {
      host, toggle, caps, listener: listeners.onoff,
    };
  }
  return {
    boot, battery, conn, values, store, settings,
  };
}

const modes = require('../drivers/rct-power-storage-dc/mode-control');

test.each(['failed', 'cancelled', 'unknown'])('release after %s at first step', async (outcome) => {
  const { battery, conn } = fixture();
  for (const [reg, value] of charge) await conn.write(reg, value);
  conn.write.mockClear();
  const record = { owner: 'optimizer', expected: ['External', -500, 1] };
  await battery.setStoreValue('optimizer_override', record);
  jest.spyOn(conn, 'writeMode').mockResolvedValueOnce({
    outcome, verified: 0, error: outcome === 'cancelled' ? undefined : new Error('timeout'),
  });
  const release = () => modes.release(battery, 'optimizer', () => true);
  await expect(release()).rejects.toThrow();
  expect(conn.write).not.toHaveBeenCalled();
  battery.conn = conn;
  if (outcome === 'unknown') {
    expect(battery.getStoreValue('optimizer_override').uncertain).toBe(true);
  } else {
    expect(battery.getStoreValue('optimizer_override')).toEqual(record);
  }
  conn.query.mockClear();
  await release();
  expect(conn.query.mock.calls).toEqual([[strategy], [power], [grid], [strategy], [power], [grid]]);
  expect(conn.write.mock.calls).toEqual(normal);
});

function plan() {
  return {
    chargeIntervals: [{ startsAt: new Date().toISOString() }],
    dischargeIntervals: [],
    totalChargeKWh: 1,
    totalDischargeKWh: 0,
    savings: 0,
  };
}

describe('Energy Optimizer tile', function() {
  beforeEach(function() {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2025-01-15T17:00:00Z'));
    optimizeStrategyWithLp.mockReset().mockImplementation(plan);
  });

  afterEach(function() {
    return jest.useRealTimers();
  });

  test('7% with an uncertain legacy External override restores native defaults', async function() {
    const { boot, battery, conn, values, store } = fixture();
    for (const [register, value] of charge) values.set(register, value);
    await battery.setStoreValue('optimizer_override', { owner: 'legacy', uncertain: true });
    store.set('optimizer_enabled', true);
    store.set('controlled_battery', 'battery');
    conn.queryFloat32.mockResolvedValue(0.07);
    await boot();
    expect(conn.write.mock.calls).toEqual(normal);
    expect(battery.getStoreValue('optimizer_override')).toBeUndefined();
    expect(battery.getStoreValue('optimizer_mode_journal').at(-1)).toMatchObject({
      before: ['External', -500, 1],
      target: ['Schedule', 120, 0],
      result: 'verified',
    });
  });

  async function verifyInterval(seconds) {
    const {
      boot, settings, conn, battery,
    } = fixture();
    settings.polling_interval = seconds;
    const { host, toggle } = await boot();
    optimizeStrategyWithLp.mockImplementation(() => ({
      ...plan(), chargeIntervals: [], dischargeIntervals: [{ index: 0, demandKWh: 1 }],
    }));
    await toggle(true);
    delete host.startPolling;
    host.decisionInputs = async () => ({
      current: () => true, soc: 9.9, capacity: 10, battery,
    });
    host.startPolling();
    await jest.advanceTimersByTimeAsync(0);
    conn.queryFloat32.mockClear();
    conn.write.mockClear();
    conn.queryFloat32.mockResolvedValue(0.099);
    await jest.advanceTimersByTimeAsync(seconds * 1000 - 1);
    expect(conn.queryFloat32).not.toHaveBeenCalledWith(Identifier.BATTERY_TOWER_1_SOC);
    await jest.advanceTimersByTimeAsync(1);
    expect(conn.write.mock.calls).toEqual(hold);
    host.stopPolling();
  }

  test('reserve follows 10 s polling', async function() {
    await verifyInterval(10);
  });
  test('reserve follows 30 s polling', async function() {
    await verifyInterval(30);
  });
  test('reserve follows 59 s polling', async function() {
    await verifyInterval(59);
  });

  test('settings replace both timers without an extra poll', async function() {
    const { boot, battery } = fixture();
    const { host } = await boot();
    delete host.startPolling;
    for (const device of [battery, host]) {
      device.updateDeviceData = jest.fn(async () => {});
      device.startPolling(10);
      await device.onSettings({ changedKeys: ['polling_interval'], newSettings: { polling_interval: 30 } });
      await jest.advanceTimersByTimeAsync(29999);
      expect(device.updateDeviceData).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(1);
      expect(device.updateDeviceData).toHaveBeenCalledTimes(2);
      device.stopPolling();
    }
  });

  test('display and optimizer share fractional readings but pre-write checks refresh', async function() {
    const { battery, conn } = fixture();
    const register = Identifier.BATTERY_TOWER_1_SOC;
    const shared = () => battery.readControlSoc(true, { started: Date.now() });
    conn.queryFloat32.mockResolvedValue(0.0891);
    const [display, control] = await Promise.all([towerSoc(battery, register), shared()]);
    expect(Math.round(display.value * 100)).toBe(9);
    expect(control).toBe(8.91);
    expect(conn.queryFloat32).toHaveBeenCalledTimes(1);
    conn.queryFloat32.mockResolvedValue(0.08);
    await expect(battery.readControlSoc(true, { started: Date.now(), fresh: true })).resolves.toBe(8);
    conn.conn = {};
    conn.queryFloat32.mockResolvedValue(0.11);
    await expect(shared()).resolves.toBe(11);
    jest.advanceTimersByTime(1000);
    await shared();
    expect(conn.queryFloat32).toHaveBeenCalledTimes(4);
  });

  test('reserve locks mid-slot, tops up once, and stops on disable', async function() {
    const {
      boot, conn, battery, store,
    } = fixture();
    const { host, toggle } = await boot();
    host.decisionInputs = async () => ({
      current: () => true, soc: 50, capacity: 10, battery,
    });
    optimizeStrategyWithLp.mockImplementation(() => ({
      ...plan(), chargeIntervals: [], dischargeIntervals: [{ index: 0, demandKWh: 1 }],
    }));
    await toggle(true);
    expect(host.lastBatteryMode).toBe('NORMAL');
    conn.write.mockClear();
    conn.queryFloat32.mockResolvedValue(0.099);
    jest.advanceTimersByTime(2000);
    await host.updateDeviceData();
    expect(conn.write.mock.calls).toEqual(hold);
    conn.write.mockClear();
    conn.queryFloat32.mockResolvedValue(0.089);
    jest.advanceTimersByTime(2000);
    await host.updateDeviceData();
    expect(conn.write.mock.calls).toEqual(charge);
    expect(host.delivery.budget).toBeCloseTo(0.11);
    expect(store.get('grid_attempt_until')).toBe(Date.parse('2025-01-15T17:15:00Z'));
    conn.queryFloat32.mockResolvedValue(0.10);
    jest.advanceTimersByTime(2000);
    await host.updateDeviceData();
    expect(host.delivery).toBeNull();
    conn.queryFloat32.mockResolvedValue(0.089);
    conn.write.mockClear();
    jest.advanceTimersByTime(2000);
    await host.updateDeviceData();
    expect(conn.write.mock.calls).toEqual(hold);
    await toggle(false);
    conn.write.mockClear();
    jest.advanceTimersByTime(2000);
    await host.updateDeviceData();
    expect(conn.write).not.toHaveBeenCalled();
  });

  test('uninit during startup fences late prices, callbacks and poll creation', async function() {
    const { boot, conn, store } = fixture();
    const { host, listener } = await boot();
    const waiting = Promise.withResolvers();
    const entered = Promise.withResolvers();
    host.fetchPricesFromTibber.mockImplementationOnce(() => {
      entered.resolve();
      return waiting.promise;
    });
    store.set('optimizer_enabled', true);
    const old = host.onInit();
    await entered.promise;
    await host.onUninit();
    store.set('optimizer_enabled', false);
    await host.onInit();
    waiting.resolve(true);
    await old;
    await listener(true);
    expect(host.startPolling).toHaveBeenCalledTimes(2);
    expect(conn.write).not.toHaveBeenCalled();
    expect(store.get('optimizer_enabled')).toBe(false);
  });

  async function checkInterruptedFlow(outcome) {
    const { battery, conn } = fixture();
    conn.writeMode = async () => ({ outcome, verified: outcome === 'partial' ? 1 : 0 });
    await expect(battery.enableGridCharging()).rejects.toThrow(outcome);
    expect(battery.setCapSOCStrategy).not.toHaveBeenCalled();
  }

  test('Flow never acknowledges partial transport result', checkInterruptedFlow.bind(null, 'partial'));
  test('Flow never acknowledges cancelled transport result', checkInterruptedFlow.bind(null, 'cancelled'));

  test('late verification after socket replacement cannot close or report on the new socket', async function() {
    const { battery, conn } = fixture();
    conn.conn = {};
    conn.close = jest.fn();
    conn.write.mockImplementationOnce(async () => {
      conn.conn = {};
    });
    await expect(battery.enableGridCharging()).rejects.toThrow();
    expect(conn.write.mock.calls).toEqual(charge.slice(0, 1));
    expect(battery.setCapSOCStrategy).not.toHaveBeenCalled();
    expect(conn.close).not.toHaveBeenCalled();
  });

  test('late Flow verification and queued Flow cannot cross battery teardown', async function() {
    const { battery, conn } = fixture();
    const entered = Promise.withResolvers();
    const reply = Promise.withResolvers();
    conn.write.mockImplementationOnce(() => {
      entered.resolve();
      return reply.promise;
    });
    const first = battery.enableGridCharging();
    const queued = battery.disableBatteryDischarge();
    await entered.promise;
    await battery.onUninit();
    battery.deleted = false;
    battery.conn = conn;
    reply.resolve();
    const results = await Promise.allSettled([first, queued]);
    expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected']);
    expect(conn.write.mock.calls).toEqual(charge.slice(0, 1));
    expect(battery.setCapSOCStrategy).not.toHaveBeenCalled();
    expect(battery.conn).toBe(conn);
  });

  async function running() {
    const { boot, battery, conn } = fixture();
    const { host, toggle } = await boot();
    delete host.fetchPricesFromTibber;
    delete host.decisionInputs;
    conn._enqueueRequest = (job) => job();
    conn._queryNow = (id) => (id !== power && id.type === 'float32' ? conn.queryFloat32(id) : conn.query(id));
    const start = Date.now();
    const today = Array.from({ length: 192 }, (_, i) => ({
      startsAt: new Date(start + i * 900000).toISOString(),
      total: 0.1,
    }));
    const home = { id: 'home', currentSubscription: { priceInfo: { today } } };
    host.homey.clock = { getTimezone: () => 'Europe/Berlin' };
    host.getSettings().tibber_home_id = 'home';
    host._fetchWithRetry = jest.fn(async () => ({
      ok: true, json: async () => ({ data: { viewer: { homes: [home] } } }),
    }));
    const original = conn.query.getMockImplementation();
    conn.query.mockImplementation(async (id) => (id === Identifier.BATTERY_STATUS ? 0 : id === Identifier.BATTERY_SYSTEM_TOWER_COUNT ? 1 : original(id)));
    conn.queryFloat32.mockImplementation(async (id) => {
      if (id === Identifier.BATTERY_TOWER_1_CAPACITY_AH) return 50;
      if (id === Identifier.BATTERY_TOWER_1_VOLTAGE) return 200;
      return 0.5;
    });
    optimizeStrategyWithLp.mockImplementation(() => ({
      ...plan(), chargeIntervals: [{ startsAt: new Date(Math.floor(Date.now() / 900000) * 900000).toISOString() }],
    }));
    battery.getAvailable = () => true;
    conn.conn = { destroyed: false };
    await toggle(true);
    expect(conn.write.mock.calls).toEqual(charge);
    conn.write.mockClear();
    host.collectCurrentData.mockClear();
    return {
      host, toggle, conn, battery, boot,
    };
  }

  function latePlan(budget) {
    const startsAt = new Date(Math.floor(Date.now() / 900000) * 900000).toISOString();
    optimizeStrategyWithLp.mockReturnValue({ ...plan(), chargeIntervals: [{ startsAt, plannedGridEnergyKWh: budget }] });
  }

  async function checkOutage(budget) {
    jest.setSystemTime(new Date('2025-01-15T13:45:00Z'));
    const { host, conn, battery } = await running();
    jest.advanceTimersByTime(780000);
    conn.queryFloat32.mockRejectedValueOnce(new Error('offline'));
    await host.updateDeviceData();
    expect(host.currentStrategy).toBeNull();
    conn.write.mockClear();
    conn.conn = {};
    jest.advanceTimersByTime(540000);
    latePlan(budget);
    battery.readDelivery = async () => ({ at: Date.now(), gridW: 500, batteryW: 500 });
    await Promise.all([host.updateDeviceData(), host.updateDeviceData()]);
    await host.updateDeviceData();
    expect(conn.write.mock.calls).toEqual(charge);
    expect(host.delivery.deadline).toBe(Date.now() + Math.min(480000, budget * 7200000));
    await jest.advanceTimersByTimeAsync(host.delivery.deadline - Date.now());
    expect(conn.write.mock.calls).toEqual([...charge, ...normal]);
  }

  test('S12: outage 13:58, return 14:07, limited by energy', function() {
    return checkOutage(0.04);
  });
  test('S12: outage 13:58, return 14:07, limited by 14:15', function() {
    return checkOutage(0.1);
  });

  async function checkDual(field) {
    const { host, conn } = await running();
    await host.releaseOverride(true);
    conn.write.mockClear();
    jest.advanceTimersByTime(960000);
    let fail = true;
    const original = conn.query.getMockImplementation();
    conn.query.mockImplementation(async (id) => {
      if (id !== Identifier.BATTERY_SYSTEM_TOWER_COUNT) return original(id);
      return fail && field === 'SYSTEM_TOWER_COUNT' ? null : 2;
    });
    conn.queryFloat32.mockImplementation(async (id) => {
      if (fail && id === Identifier[`BATTERY_${field}`]) throw new Error('offline');
      if (id === Identifier.BATTERY_TOWER_1_SOC) return 0;
      if (id === Identifier.BATTERY_TOWER_2_SOC) return 0.8;
      if (id === Identifier.BATTERY_TOWER_1_CAPACITY_AH) return 10;
      if (id === Identifier.BATTERY_TOWER_2_CAPACITY_AH) return 30;
      return 200;
    });
    await host.updateDeviceData();
    expect(conn.write).not.toHaveBeenCalled();
    expect(host.currentStrategy).toBeNull();
    fail = false;
    await host.updateDeviceData();
    expect(optimizeStrategyWithLp.mock.lastCall[1]).toMatchObject({ currentSoc: 0.6, batteryCapacity: 8 });
    expect(conn.write.mock.calls).toEqual(charge);
  }

  test('S12: unknown topology then dual', function() {
    return checkDual('SYSTEM_TOWER_COUNT');
  });
  test('S12: incomplete capacity then dual', function() {
    return checkDual('TOWER_2_CAPACITY_AH');
  });
  test('S12: incomplete voltage then dual', function() {
    return checkDual('TOWER_2_VOLTAGE');
  });
  test('S12: incomplete SoC then dual', function() {
    return checkDual('TOWER_2_SOC');
  });

  test('S12: expired snapshot after LP must be replaced, not executed', async function() {
    const { host, conn } = await running();
    await host.releaseOverride(true);
    conn.write.mockClear();
    jest.advanceTimersByTime(960000);
    const calculate = host.calculateOptimalStrategy.bind(host);
    jest.spyOn(host, 'calculateOptimalStrategy').mockImplementationOnce(async (options) => {
      await calculate(options);
      jest.advanceTimersByTime(10000);
    });
    await host.updateDeviceData();
    expect(host.currentStrategy).toBeNull();
    expect(conn.write).not.toHaveBeenCalled();
    await host.updateDeviceData();
    expect(conn.write.mock.calls).toEqual(charge);
  });

  test('S12: configured grid and solar need fresh readings including valid zero', async function() {
    const { host, conn } = await running();
    await host.releaseOverride(true);
    conn.write.mockClear();
    jest.advanceTimersByTime(960000);
    Object.assign(host.getSettings(), { grid_device_id: 'grid', solar_device_id: 'pv' });
    const read = conn.queryFloat32.getMockImplementation();
    const sensors = [Identifier.TOTAL_GRID_POWER_W, Identifier.SOLAR_GEN_A_POWER_W, Identifier.SOLAR_GEN_B_POWER_W];
    let missing;
    conn.queryFloat32.mockImplementation(async (id) => {
      if (id === missing) return null;
      return sensors.includes(id) ? 0 : read(id);
    });
    for (const id of sensors) {
      missing = id;
      await host.updateDeviceData();
      expect(host.currentStrategy).toBeNull();
      expect(conn.write).not.toHaveBeenCalled();
    }
    missing = null;
    await host.updateDeviceData();
    expect(conn.write.mock.calls).toEqual(charge);
  });

  test('S12: final SoC failure discards plan and allows a fresh decision', async function() {
    const { host, conn, battery } = await running();
    await host.releaseOverride(true);
    conn.write.mockClear();
    jest.advanceTimersByTime(960000);
    jest.spyOn(battery, 'readControlSoc').mockResolvedValueOnce(null);
    await host.updateDeviceData();
    expect(host.currentStrategy).toBeNull();
    expect(host.lastBatteryMode).toBe('NORMAL');
    expect(conn.write).not.toHaveBeenCalled();
    await host.updateDeviceData();
    expect(optimizeStrategyWithLp).toHaveBeenCalledTimes(3);
    expect(conn.write.mock.calls).toEqual(charge);
  });

  test('S12: blocked first step permits a new plan', async function() {
    const { host, conn } = await running();
    await host.releaseOverride(true);
    conn.write.mockClear();
    jest.advanceTimersByTime(960000);
    latePlan(0.01);
    jest.spyOn(conn, 'writeMode').mockRejectedValueOnce(Object.assign(new Error('blocked'), {
      code: 'BATTERY_NOT_NORMAL', modeResult: { outcome: 'blocked', verified: 0 },
    }));
    await host.updateDeviceData();
    expect(conn.write).not.toHaveBeenCalled();
    expect(host.currentStrategy).toBeNull();
    await host.updateDeviceData();
    await host.updateDeviceData();
    expect(optimizeStrategyWithLp).toHaveBeenCalledTimes(3);
    expect(conn.write.mock.calls).toEqual(charge);
  });

  test('UTC slot: ON and immediate parallel polls share the start decision', async function() {
    const { host, conn } = await running();
    await Promise.all([host.updateDeviceData(), host.updateDeviceData()]);
    expect(conn.write).not.toHaveBeenCalled();
    expect(host.collectCurrentData).not.toHaveBeenCalled();
  });

  test('UTC slot: late polls replan once with fresh SoC, no replay or synthetic history', async function() {
    const { host, conn } = await running();
    const replan = jest.spyOn(host, 'calculateOptimalStrategy');
    const read = conn.queryFloat32.getMockImplementation();
    conn.queryFloat32.mockImplementation(async (id) => (id === Identifier.BATTERY_TOWER_1_SOC ? 0.42 : read(id)));
    jest.setSystemTime(new Date('2025-01-15T17:16:00Z'));
    await Promise.all([host.updateDeviceData(), host.updateDeviceData()]);
    await host.updateDeviceData();
    expect(replan).toHaveBeenCalledTimes(1);
    expect(replan).toHaveBeenCalledWith({ force: true, measuredSoc: 42, measuredCapacity: 10 });
    jest.setSystemTime(new Date('2025-01-15T18:17:00Z'));
    await host.updateDeviceData();
    expect(replan).toHaveBeenCalledTimes(2);
    expect(conn.write).not.toHaveBeenCalled(); // already at the requested register values
    expect(host.collectCurrentData).not.toHaveBeenCalled();
  });

  test('UTC slot: repeated Berlin hour and spring jump are distinct instants', async function() {
    for (const date of ['2026-10-25', '2026-03-29']) {
      jest.setSystemTime(new Date(`${date}T00:00:00Z`));
      const { host, conn } = await running();
      const replan = jest.spyOn(host, 'calculateOptimalStrategy');
      for (const hour of ['00', '01']) {
        jest.setSystemTime(new Date(`${date}T${hour}:16:00Z`));
        await host.updateDeviceData();
      }
      expect(replan).toHaveBeenCalledTimes(2);
      expect(conn.write).not.toHaveBeenCalled(); // already at the requested register values
    }
  });

  test('UTC slot: reconnect needs data, price recovery waits for a new plan, OFF stops', async function() {
    const { host, conn, toggle } = await running();
    const replan = jest.spyOn(host, 'calculateOptimalStrategy');
    jest.setSystemTime(new Date('2025-01-15T17:16:00Z'));
    conn.conn = { destroyed: false };
    conn.query.mockImplementationOnce(async () => null);
    await host.updateDeviceData();
    expect(replan).not.toHaveBeenCalled();
    host.priceSession.degraded = true;
    jest.setSystemTime(new Date('2025-01-15T17:31:00Z'));
    await host.updateDeviceData();
    expect(conn.write.mock.calls).toEqual(normal);
    await host.updateDeviceData();
    expect(conn.write.mock.calls).toEqual([...normal, ...charge]);
    await toggle(false);
    conn.write.mockClear();
    jest.setSystemTime(new Date('2025-01-15T18:01:00Z'));
    await host.updateDeviceData();
    expect(conn.write).not.toHaveBeenCalled();
    expect(replan).toHaveBeenCalledTimes(1);
  });

  test('UTC slot: delayed regular plan cannot execute in a later slot', async function() {
    const { host, conn } = await running();
    const calculate = host.calculateOptimalStrategy.bind(host);
    host.calculateOptimalStrategy = async (options) => {
      await calculate(options);
      jest.setSystemTime(new Date('2025-01-15T17:30:00Z'));
    };
    const execute = jest.spyOn(host, 'executeOptimizationStrategy');
    jest.setSystemTime(new Date('2025-01-15T17:15:00Z'));
    await host.updateDeviceData();
    expect(execute).not.toHaveBeenCalled();
    expect(conn.write).not.toHaveBeenCalled();
  });

  test('UTC slot: old grid reading cannot move a command across a boundary', async function() {
    const { host, conn } = await running();
    jest.advanceTimersByTime(900000);
    const entered = Promise.withResolvers();
    const reading = Promise.withResolvers();
    host.getSettings().grid_device_id = 'grid';
    const read = conn.queryFloat32.getMockImplementation();
    conn.queryFloat32.mockImplementation((id) => {
      if (id !== Identifier.TOTAL_GRID_POWER_W) return read(id);
      entered.resolve();
      return reading.promise;
    });
    const pending = host.updateDeviceData();
    await entered.promise;
    jest.advanceTimersByTime(900000);
    reading.resolve(0);
    await pending;
    expect(conn.write).not.toHaveBeenCalled();
  });

  test('UTC slot: restarted ON uses only its new plan, not an extra first poll', async function() {
    const { host, conn, boot } = await running();
    await host.onDeleted();
    conn.write.mockClear();
    jest.advanceTimersByTime(3600000);
    const restarted = await boot();
    await restarted.host.updateDeviceData();
    expect(conn.write.mock.calls).toEqual(charge);
  });

  test('UTC slot: a multi-slot gap landing on a boundary is not a regular tick', async function() {
    const { host, conn } = await running();
    const replan = jest.spyOn(host, 'calculateOptimalStrategy');
    jest.advanceTimersByTime(4 * 900000);
    await host.updateDeviceData();
    await host.updateDeviceData();
    expect(replan).toHaveBeenCalledTimes(1);
    expect(host.collectCurrentData).toHaveBeenCalledTimes(1);
    expect(conn.write).not.toHaveBeenCalled(); // already at the requested register values
  });

  test('UTC slot: repeated start calls and polls cannot duplicate ON', async function() {
    const { boot, conn } = fixture();
    const { host, toggle } = await boot();
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    host.collectCurrentData.mockImplementationOnce(() => {
      entered.resolve();
      return release.promise;
    });
    const on = toggle(true);
    await entered.promise;
    await host.startOptimizer();
    await host.updateDeviceData();
    release.resolve();
    await on;
    await toggle(true);
    await host.startOptimizer();
    await host.updateDeviceData();
    expect(conn.write.mock.calls).toEqual(charge);
  });

  test('UTC slot: OFF during late SoC sampling discards the result', async function() {
    const {
      host, battery, toggle, conn,
    } = await running();
    const entered = Promise.withResolvers();
    const reading = Promise.withResolvers();
    const replan = jest.spyOn(host, 'calculateOptimalStrategy');
    jest.spyOn(battery, 'readControlSoc').mockResolvedValueOnce(45);
    conn.queryFloat32.mockImplementationOnce(() => {
      entered.resolve();
      return reading.promise;
    });
    jest.advanceTimersByTime(960000);
    const tick = host.updateDeviceData();
    await entered.promise;
    await toggle(false);
    reading.resolve(50);
    await tick;
    expect(replan).not.toHaveBeenCalled();
    expect(conn.write.mock.calls).toEqual(normal);
  });

  async function repairToken(duringStop) {
    const { boot, settings, conn } = fixture();
    const { host, toggle } = await boot();
    delete host.validateConfiguration;
    delete host.fetchPricesFromTibber;
    delete host.setUnavailable;
    jest.spyOn(host, 'setUnavailable');
    host.getAvailable = () => !host.unavailableReason;
    host.setAvailable = jest.fn(async () => {
      host.unavailableReason = null;
    });
    host.homey.clock = { getTimezone: () => 'Europe/Berlin' };
    settings.tibber_home_id = 'home';
    const today = Array.from({ length: 120 }, (_, i) => ({
      startsAt: new Date(Date.now() + i * 900000).toISOString(),
      total: 0.1,
    }));
    const home = { id: 'home', currentSubscription: { priceInfo: { today } } };
    host._fetchWithRetry = jest.fn(async () => ({
      ok: true, json: async () => ({ data: { viewer: { homes: [home] } } }),
    }));
    await toggle(true);
    expect(host.setUnavailable).toHaveBeenCalledWith('error.missing_token');
    expect(host.getAvailable()).toBe(false);
    if (duringStop) host.saveHistoricalData.mockImplementationOnce(() => duringStop(host));
    await host.onSettings({ changedKeys: ['tibber_token'], newSettings: { tibber_token: 'fixture' } });
    expect(host._fetchWithRetry).not.toHaveBeenCalled();
    settings.tibber_token = 'fixture';
    await host.updateDeviceData();
    expect(host.priceCache).toHaveLength(120);
    expect(host.getAvailable()).toBe(false);
    expect(host.setAvailable).not.toHaveBeenCalled();
    expect(conn.write).not.toHaveBeenCalled();
    jest.advanceTimersByTime(900000);
    return { host, toggle, conn };
  }

  test('R-002: only successful regular planning and execution restore availability', async function() {
    const { host, conn } = await repairToken();
    await host.updateDeviceData();
    expect(optimizeStrategyWithLp).toHaveBeenCalled();
    expect(conn.write.mock.calls).toEqual(charge);
    expect(host.getAvailable()).toBe(true);
    expect(host.setAvailable).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(900000);
    await host.updateDeviceData();
    expect(host.setAvailable).toHaveBeenCalledTimes(1);
  });

  test('R-002: a later unrelated unavailable reason survives a successful tick', async function() {
    const { host, conn } = await repairToken();
    await host.setUnavailable('unrelated');
    await host.updateDeviceData();
    expect(conn.write.mock.calls).toEqual(charge);
    expect(host.unavailableReason).toBe('unrelated');
    expect(host.setAvailable).not.toHaveBeenCalled();
  });

  test('R-002: an unrelated report during settings teardown supersedes the config error', async function() {
    const { host, conn } = await repairToken((device) => device.setUnavailable('other'));
    await host.updateDeviceData();
    expect(conn.write.mock.calls).toEqual(charge);
    expect(host.unavailableReason).toBe('other');
    expect(host.setAvailable).not.toHaveBeenCalled();
  });

  test('R-002: solver failure cannot restore availability', async function() {
    const { host, conn } = await repairToken();
    optimizeStrategyWithLp.mockImplementationOnce(() => {
      throw new Error('failed planning');
    });
    await host.updateDeviceData();
    expect(optimizeStrategyWithLp).toHaveBeenCalled();
    expect(conn.write).not.toHaveBeenCalled();
    expect(host.setAvailable).not.toHaveBeenCalled();
  });

  test('R-002: unverified write cannot restore availability', async function() {
    const { host, conn } = await repairToken();
    conn.write.mockRejectedValueOnce(new Error('offline'));
    await host.updateDeviceData();
    expect(conn.write).toHaveBeenCalled();
    expect(host.setAvailable).not.toHaveBeenCalled();
  });

  test('R-002: OFF before regular tick leaves availability unchanged', async function() {
    const { host, toggle, conn } = await repairToken();
    await toggle(false);
    await host.updateDeviceData();
    expect(conn.write).not.toHaveBeenCalled();
    expect(host.setAvailable).not.toHaveBeenCalled();
  });

  test('R-002: delayed success from prior epoch after OFF cannot restore availability', async function() {
    const { host, toggle, conn } = await repairToken();
    let resume;
    let entered;
    const reporting = new Promise((resolve) => {
      entered = resolve;
    });
    host.updateBatteryStatus.mockImplementationOnce(() => new Promise((resolve) => {
      resume = resolve;
      entered();
    }));
    const tick = host.updateDeviceData();
    await reporting;
    expect(conn.write.mock.calls).toEqual(charge);
    await toggle(false);
    resume();
    await tick;
    expect(conn.write.mock.calls).toEqual([...charge, ...normal]);
    expect(host.setAvailable).not.toHaveBeenCalled();
  });

  async function metered({
    budget = 0.1, demand = null, watts = 6000, left = 900, beforeOn,
  } = {}) {
    const {
      boot, conn, settings, battery,
    } = fixture();
    settings.max_grid_charge_power = watts;
    settings.charge_power_kw = 6;
    const startsAt = new Date(Date.now() - (900 - left) * 1000).toISOString();
    const slot = { startsAt, plannedGridEnergyKWh: budget, plannedSolarEnergyKWh: 0.2 };
    optimizeStrategyWithLp.mockReturnValue({
      ...plan(),
      chargeIntervals: demand === null ? [slot] : [],
      dischargeIntervals: demand === null ? [] : [{ startsAt, demandKWh: demand }],
    });
    const { host, toggle } = await boot();
    host.fetchPricesFromTibber = async () => {
      host.priceCache = [{ startsAt, total: 0.1 }];
      return true;
    };
    const meter = { gridW: watts, batteryW: watts };
    conn.queryFloat32.mockImplementation(async (id) => {
      if (id === Identifier.BATTERY_POWER_W) return -meter.batteryW;
      if (id === Identifier.TOTAL_GRID_POWER_W) return meter.gridW;
      return 0.5;
    });
    beforeOn?.(battery);
    await toggle(true);
    const replan = jest.spyOn(host, 'calculateOptimalStrategy');
    const report = () => host.log.mock.calls.find(([key]) => key === 'Slot delivery')?.[1];
    return {
      conn, host, meter, replan, report, toggle, battery,
    };
  }

  async function crossing() {
    jest.setSystemTime(new Date('2025-01-15T17:14:00Z'));
    const state = await metered({ left: 60 });
    const { host } = state;
    const cleanup = Promise.withResolvers();
    const unset = host.unsetStoreValue.getMockImplementation();
    host.unsetStoreValue.mockImplementationOnce(async (key) => {
      await cleanup.promise;
      return unset(key);
    });
    const startsAt = '2025-01-15T17:15:00.000Z';
    host.priceCache.push({ startsAt, total: 0.1 });
    optimizeStrategyWithLp.mockReturnValue({
      ...plan(), chargeIntervals: [{ startsAt, plannedGridEnergyKWh: 0.1 }],
    });
    await jest.advanceTimersByTimeAsync(60000);
    expect(host.unsetStoreValue).toHaveBeenCalledWith('controlled_battery');
    const tick = host.updateDeviceData();
    await jest.advanceTimersByTimeAsync(1000);
    return { ...state, cleanup, tick };
  }

  test('F3: old deadline cleanup cannot remove the next slot ownership', async function() {
    const {
      host, conn, battery, cleanup, tick,
    } = await crossing();
    cleanup.resolve();
    await tick;
    await jest.advanceTimersByTimeAsync(0);
    expect(conn.write.mock.calls).toEqual([...full, ...normal, ...full]);
    const owned = [host.controlledId, host.getStoreValue('controlled_battery'), host.controlledBattery === battery];
    await jest.advanceTimersByTimeAsync(59000);
    expect(conn.write.mock.calls).toEqual([...full, ...normal, ...full, ...normal]);
    expect(owned).toEqual(['battery', 'battery', true]);
    expect(host.getStoreValue('controlled_battery')).toBeUndefined();
  });

  test('F3: OFF while waiting cancels the takeover without deadlock', async function() {
    const {
      toggle, cleanup, tick, conn, host,
    } = await crossing();
    const off = toggle(false);
    cleanup.resolve();
    await Promise.all([tick, off]);
    await jest.advanceTimersByTimeAsync(60000);
    expect(conn.write.mock.calls).toEqual([...full, ...normal]);
    expect(host.controlledId).toBeNull();
    expect(host.delivery).toBeNull();
  });

  async function cancelledCrossing(reason) {
    const {
      cleanup, tick, conn, host, battery,
    } = await crossing();
    expect(conn.write.mock.calls).toEqual([...full, ...normal]);
    if (reason === 'expired') await jest.advanceTimersByTimeAsync(10000);
    if (reason === 'deadline') await jest.advanceTimersByTimeAsync(60000);
    if (reason === 'plan') host.currentStrategy = { ...host.currentStrategy };
    if (reason === 'target') battery.readControlSoc = jest.fn(async () => 99);
    if (reason === 'unknown') battery.readControlSoc = jest.fn(async () => null);
    if (reason === 'failed') cleanup.reject(new Error('store unavailable'));
    else cleanup.resolve();
    await tick;
    await jest.advanceTimersByTimeAsync(60000);
    expect(conn.write.mock.calls).toEqual([...full, ...normal]);
    expect(host.delivery).toBeNull();
    if (reason === 'failed') {
      expect(host.releasePending).toBe(false);
      expect(host.unsetStoreValue).toHaveBeenCalledTimes(2);
    }
  }

  test('F3: expired SoC or deadline cannot authorize a delayed write', async function() {
    await cancelledCrossing('expired');
    await cancelledCrossing('deadline');
  });

  test('F3: replaced plan, target and unknown SoC prevent takeover', async function() {
    await cancelledCrossing('plan');
    await cancelledCrossing('target');
    await cancelledCrossing('unknown');
  });

  test('F3: failed owner cleanup stays pending without a blind retry', async function() {
    await cancelledCrossing('failed');
  });

  test('F3: new owner still monitors SoC before the second deadline', async function() {
    const {
      cleanup, tick, host, conn,
    } = await crossing();
    cleanup.resolve();
    await tick;
    await jest.advanceTimersByTimeAsync(5000);
    conn.queryFloat32.mockResolvedValueOnce(0.99);
    await host.updateDeviceData();
    expect(conn.write.mock.calls).toEqual([...full, ...normal, ...full, ...normal]);
    expect(host.lastBatteryMode).toBe('NORMAL');
    await jest.advanceTimersByTimeAsync(60000);
    expect(conn.write).toHaveBeenCalledTimes(12);
  });

  test('F1: confirmed ownership survives unsetWarning rejection until 60 s', async function() {
    const { conn, battery, host } = await metered({
      beforeOn: (device) => device.unsetWarning.mockRejectedValueOnce(new Error('warning failed')),
    });
    expect(battery.getStoreValue('optimizer_override').expected).toBeDefined();
    expect(host.error).toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(59999);
    expect(conn.write.mock.calls).toEqual(full);
    await jest.advanceTimersByTimeAsync(1);
    expect(conn.write.mock.calls).toEqual([...full, ...normal]);
    expect(host.releasePending).toBe(false);
  });

  test('F1: SOC reporting rejection after writes leaves ownership uncertain and visible', async function() {
    const { conn, battery, host } = await metered({
      beforeOn: (device) => device.setCapSOCStrategy.mockRejectedValueOnce(new Error('report failed')),
    });
    expect(battery.getStoreValue('optimizer_override').uncertain).toBe(true);
    battery.conn = conn;
    await jest.advanceTimersByTimeAsync(60000);
    expect(conn.write.mock.calls).toEqual([...full, ...normal]);
    expect(host.releasePending).toBe(false);
    expect(battery.setWarning).toHaveBeenCalled();
  });

  test('F2: target after 90 s settles once and replans from fresh SOC', async function() {
    const {
      conn, host, report, replan,
    } = await metered({ budget: 0.5 });
    await jest.advanceTimersByTimeAsync(90000);
    conn.queryFloat32.mockResolvedValueOnce(0.99).mockResolvedValueOnce(0.98);
    await host.updateDeviceData();
    expect(conn.write.mock.calls).toEqual([...full, ...normal]);
    expect(report()?.estimatedGridKWh).toBeCloseTo(0.15, 9);
    expect(report().plannedGridKWh).toBe(0.5);
    expect(replan).toHaveBeenCalledWith({ force: true, measuredSoc: 98 });
    await jest.advanceTimersByTimeAsync(210000);
    expect(replan).toHaveBeenCalledTimes(1);
    expect(conn.write.mock.calls).toEqual([...full, ...normal]);
  });

  test('F2: OFF after 90 s never replans or writes twice', async function() {
    const { conn, toggle, replan } = await metered({ budget: 0.5 });
    await jest.advanceTimersByTimeAsync(90000);
    await toggle(false);
    await jest.advanceTimersByTimeAsync(210000);
    expect(conn.write.mock.calls).toEqual([...full, ...normal]);
    expect(replan).not.toHaveBeenCalled();
  });

  test('100 Wh: fixed 60 s, verified release, no replay', async function() {
    const {
      host, conn, report,
    } = await metered();
    await jest.advanceTimersByTimeAsync(59999);
    expect(conn.write.mock.calls).toEqual(full);
    await jest.advanceTimersByTimeAsync(1);
    expect(report().estimatedGridKWh).toBeCloseTo(0.1, 10);
    expect(conn.query.mock.calls.slice(-3)).toEqual([[strategy], [power], [grid]]);
    await host.executeOptimizationStrategy();
    expect(conn.write.mock.calls).toEqual([...full, ...normal]);
  });

  test('partial slot caps duration and uses real driver setting', async function() {
    const {
      conn, report, replan,
    } = await metered({ left: 30, watts: 500 });
    await jest.advanceTimersByTimeAsync(30000);
    expect(report().estimatedGridKWh).toBeCloseTo((500 * 30) / 3600000, 10);
    expect(replan).toHaveBeenCalledWith({ force: true, measuredSoc: 50 });
    expect(conn.write.mock.calls).toEqual([...charge, ...normal]);
  });

  async function recovery(kind) {
    const {
      conn, meter, replan, report,
    } = await metered();
    if (kind === 'mixed PV') meter.gridW = 3000;
    else meter.batteryW = 3000;
    await jest.advanceTimersByTimeAsync(30000);
    meter.gridW = 6000;
    meter.batteryW = 6000;
    await jest.advanceTimersByTimeAsync(30000);
    expect(report().estimatedGridKWh).toBeCloseTo(0.075, 10);
    expect(report().reason).toBe('Delivery deadline');
    expect(replan).toHaveBeenCalledTimes(1);
    expect(conn.write.mock.calls).toEqual([...full, ...normal]);
  }

  test('mixed PV then recovery', async function() {
    await recovery('mixed PV');
  });

  test('reduced charge then recovery', async function() {
    await recovery('reduced charge');
  });

  async function discharge(demand) {
    const {
      conn, meter, replan, report,
    } = await metered({ demand, left: 60 });
    meter.batteryW = -3000;
    await jest.advanceTimersByTimeAsync(30000);
    meter.batteryW = -6000;
    await jest.advanceTimersByTimeAsync(30000);
    expect(report().measuredDischargeKWh).toBeCloseTo(0.075, 10);
    expect(replan).toHaveBeenCalledTimes(1);
    expect(conn.write).not.toHaveBeenCalled(); // already at the requested register values
  }

  test('unplanned discharge', async function() {
    await discharge(0);
  });

  test('reduced discharge then recovery', async function() {
    await discharge(0.1);
  });

  test('invalid plan retains measured charge exactly once without delaying release', async function() {
    jest.setSystemTime(new Date('2025-01-15T17:00:00Z'));
    const { host, conn } = await metered();
    await jest.advanceTimersByTimeAsync(30000);
    const slot = host.delivery;
    expect(slot.grid).toBeGreaterThan(0);
    const releasing = host.invalidPlan(host.controlEpoch);
    expect(host.delivery).toBeNull();
    await releasing;
    expect(conn.write.mock.calls).toEqual([...full, ...normal]);
    await host.invalidPlan(host.controlEpoch);
    expect(host.recentGridAttempts || []).toHaveLength(1);
    expect(host.recentGridAttempts[0]).toMatchObject({
      start: slot.start, estimatedGridKWh: slot.grid, reason: 'Invalid plan',
    });
  });

  test('reconcile target stop retains measured grid charge exactly once', async function() {
    jest.setSystemTime(new Date('2025-01-15T17:00:00Z'));
    const { host, battery, conn } = await metered();
    await jest.advanceTimersByTimeAsync(30000);
    const slot = host.delivery;
    expect(slot.grid).toBeGreaterThan(0);
    expect(await checkActiveSoc(host, host.controlEpoch)).toBe(true);
    battery.readControlSoc = async () => 100;
    await host.reconcileSlot(host.controlEpoch, slot.start);
    expect(host.delivery).toBeNull();
    expect(conn.write.mock.calls).toEqual([...full, ...normal]);
    expect(host.recentGridAttempts).toHaveLength(1);
    expect(host.recentGridAttempts[0]).toMatchObject({ start: slot.start, estimatedGridKWh: slot.grid });
  });

  test('reconcile limit records once even when switched off during release', async function() {
    jest.setSystemTime(new Date('2025-01-15T17:00:00Z'));
    const { host, toggle, conn } = await metered();
    await jest.advanceTimersByTimeAsync(30000);
    const slot = host.delivery;
    slot.budget = slot.grid;
    const gate = Promise.withResolvers();
    const entered = Promise.withResolvers();
    const clear = host.clearOverride.bind(host);
    jest.spyOn(host, 'clearOverride').mockImplementationOnce(async (...args) => {
      entered.resolve();
      await gate.promise;
      return clear(...args);
    });
    const running = host.reconcileSlot(host.controlEpoch, slot.start);
    await entered.promise;
    expect(host.delivery).toBeNull();
    const off = toggle(false);
    gate.resolve();
    await Promise.all([running, off]);
    await jest.advanceTimersByTimeAsync(60000);
    expect(host.recentGridAttempts).toHaveLength(1);
    expect(host.recentGridAttempts[0]).toMatchObject({
      start: slot.start, reason: 'Reconcile delivery limit', estimatedGridKWh: slot.grid,
    });
    expect(conn.write.mock.calls).toEqual([...full, ...normal]);
  });

  test('accounting failure does not prevent protective reconcile release', async function() {
    jest.setSystemTime(new Date('2025-01-15T17:00:00Z'));
    const { host, conn, battery } = await metered();
    await jest.advanceTimersByTimeAsync(30000);
    battery.readControlSoc = async () => 100;
    const failure = new Error('accounting unavailable');
    const record = jest.spyOn(slotDelivery, 'record')
      .mockImplementationOnce(() => {
        throw failure;
      });
    try {
      await host.reconcileSlot(host.controlEpoch, host.delivery.start);
      expect(host.error).toHaveBeenCalledWith('Reconciliation accounting failed', failure);
      expect(host.delivery).toBeNull();
      expect(conn.write.mock.calls).toEqual([...full, ...normal]);
    } finally {
      record.mockRestore();
    }
  });

  test('pending handback preserves a running charge exactly once without redispatch', async function() {
    const { host, conn } = await metered();
    const slot = host.delivery;
    const release = host.releaseOverride.bind(host);
    host.releaseOverride = async () => {
      slotDelivery.stop(host);
      host.releasePending = true;
    };
    const soc = slot.battery.readControlSoc;
    slot.battery.readControlSoc = async () => null;
    await checkActiveSoc(host, host.controlEpoch);
    expect(host.releasePending).toBe(true);
    expect(host.delivery).toBeNull();
    expect(host.recentGridAttempts).toHaveLength(1);
    expect(host.recentGridAttempts[0]).toMatchObject({
      start: slot.start, reason: 'Unknown SoC', estimatedGridKWh: slot.grid,
    });
    expect(conn.write.mock.calls).toEqual(full);
    slot.battery.readControlSoc = soc;
    host.releaseOverride = release;
    await checkActiveSoc(host, host.controlEpoch);
    expect(host.recentGridAttempts).toHaveLength(1);
    expect(conn.write.mock.calls).toEqual([...full, ...normal]);
  });

  test('measured charge survives a failed handback readback and reconciliation exactly once', async function() {
    const { host, conn, battery } = await metered();
    await jest.advanceTimersByTimeAsync(30000);
    const slot = host.delivery;
    expect(slot.grid).toBeCloseTo(0.05, 9);
    conn.query.mockResolvedValueOnce('External').mockResolvedValueOnce(-6000)
      .mockResolvedValueOnce(1).mockResolvedValueOnce('External');
    jest.spyOn(battery, 'readControlSoc').mockResolvedValueOnce(null);
    await checkActiveSoc(host, host.controlEpoch);
    expect(host.releasePending).toBe(true);
    expect(host.delivery).toBeNull();
    expect(host.recentGridAttempts).toHaveLength(1);
    expect(host.recentGridAttempts[0]).toMatchObject({
      start: slot.start, reason: 'Unknown SoC', measured: true, estimatedGridKWh: slot.grid,
    });
    battery.conn = conn;
    await jest.advanceTimersByTimeAsync(2000);
    expect(host.releasePending).toBe(false);
    expect(host.recentGridAttempts).toHaveLength(1);
    expect(host.recentGridAttempts[0].estimatedGridKWh).toBeCloseTo(0.05, 9);
    expect(conn.write.mock.calls).toEqual([...full, ...normal]);
  });

  async function activeTowerTimeout(fraction, reconcile = false) {
    const { host, conn, battery } = await metered();
    const wire = new Connection('offline.invalid', 1, 0);
    wire.connect = async () => {
      wire.conn = {
        destroy() {
          this.destroyed = true;
        },
      };
    };
    await wire.connect();
    const original = wire.conn;
    let sends = 0;
    wire.send = async () => {
      sends += 1;
      if (sends === 1 || fraction === null) return;
      wire._handleDatagram({ cmd: Command.RESPONSE, id: Identifier.BATTERY_TOWER_1_SOC.id, float32: () => fraction });
    };
    const source = { conn: wire, ensureConnection: async () => true, _controlTowerCount: 1 };
    Object.defineProperty(conn, 'conn', { get: () => wire.conn });
    const priorRead = battery.readControlSoc.bind(battery);
    battery.readControlSoc = (...args) => (args[1] ? Battery.prototype.readControlSoc.apply(source, args) : priorRead(...args));
    const check = reconcile ? host.reconcileSlot(host.controlEpoch, host.delivery.start)
      : checkActiveSoc(host, host.controlEpoch);
    await jest.advanceTimersByTimeAsync(10001);
    await check;
    expect(original.destroyed).toBe(true);
    expect(sends).toBe(2);
    expect(conn.write.mock.calls).toEqual(fraction === 0.5 ? full : [...full, ...normal]);
  }

  test('reconciliation after tower reconnect: 0.5', async function() {
    await activeTowerTimeout(0.5, true);
  });

  test('reconciliation after tower reconnect: 0.99', async function() {
    await activeTowerTimeout(0.99, true);
  });

  test('reconciliation after tower reconnect: null', async function() {
    await activeTowerTimeout(null, true);
  });

  test('reconciliation after tower reconnect: 0.08', async function() {
    await activeTowerTimeout(0.08, true);
  });

  test('active tower timeout recovers on a fresh socket', async function() {
    await activeTowerTimeout(0.5);
  });
  test('active tower timeout cannot mask a high reading', async function() {
    await activeTowerTimeout(0.99);
  });
  test('active tower timeout twice releases at the original deadline', async function() {
    await activeTowerTimeout(null);
  });

  test('reconciliation distinguishes missing SoC from invalid planning and releases control', async function() {
    const { host, conn, report } = await metered();
    host.controlledBattery.readControlSoc = jest.fn().mockResolvedValue(null);
    await host.reconcileSlot(host.controlEpoch, host.delivery.start);
    expect(conn.write.mock.calls).toEqual([...full, ...normal]);
    expect(report().reason).toBe('Unknown SoC');
  });

  async function queuedSoc(delay, fraction) {
    const { host, conn } = await metered();
    conn.conn = { destroyed: false };
    let rotate = true;
    let firstSoc = true;
    conn._enqueueRequest = async (run) => {
      if (rotate) {
        rotate = false;
        conn.conn.destroyed = true;
        conn.conn = { destroyed: false };
      }
      return run();
    };
    conn._queryNow = jest.fn(async (id) => {
      if (id !== Identifier.BATTERY_TOWER_1_SOC) {
        return id !== power && id.type === 'float32' ? conn.queryFloat32(id) : conn.query(id);
      }
      if (firstSoc) {
        firstSoc = false;
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
      return fraction;
    });
    const check = checkActiveSoc(host, host.controlEpoch);
    await jest.advanceTimersByTimeAsync(delay + 1);
    await check;
    return { host, conn };
  }

  test('active SoC queued behind reconnect reads fresh on the replacement stream', async function() {
    const { host, conn } = await queuedSoc(200, 0.5);
    expect(host.delivery?.running).toBe(true);
    expect(conn._queryNow).toHaveBeenCalledWith(Identifier.BATTERY_TOWER_1_SOC);
    expect(conn.write.mock.calls).toEqual(full);
  });

  test('active SoC retry cannot extend timeout', async function() {
    const { conn } = await queuedSoc(10001, 0.5);
    expect(conn.write.mock.calls).toEqual([...full, ...normal]);
  });

  test('active SoC retry cannot ignore a high reading', async function() {
    const high = await queuedSoc(100, 0.99);
    expect(high.conn.write.mock.calls).toEqual([...full, ...normal]);
  });

  test('socket rotation discards the partial pair and retries without a second dispatch', async function() {
    const { conn, host, report } = await metered();
    conn.conn = {};
    conn._enqueueRequest = async (run) => run();
    conn._queryNow = jest.fn(async (id) => (id !== power && id.type === 'float32' ? conn.queryFloat32(id) : conn.query(id))).mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10000));
      conn.conn = {};
      return -6000;
    });
    await jest.advanceTimersByTimeAsync(18000);
    expect(host.delivery?.running).toBe(true);
    expect(conn._queryNow).toHaveBeenCalledTimes(3);
    expect(host.delivery.grid).toBe(0);
    expect(conn.write.mock.calls).toEqual(full);
    await jest.advanceTimersByTimeAsync(42000);
    expect(report().unobservedMs).toBe(17000);
    expect(report().reason).toBe('Delivery deadline');
    expect(conn.write.mock.calls).toEqual([...full, ...normal]);
  });

  test('transient missing power recovers without dispatch or crediting the gap', async function() {
    const { conn, host, report } = await metered();
    conn.queryFloat32.mockRejectedValueOnce(new Error('Receive timed out'));
    await jest.advanceTimersByTimeAsync(8000);
    expect(host.delivery.running).toBe(true);
    expect(host.delivery.grid).toBe(0);
    expect(conn.write.mock.calls).toEqual(full);
    await jest.advanceTimersByTimeAsync(52000);
    expect(report().unobservedMs).toBe(7000);
    expect(report().missedSamples).toBe(1);
    expect(report().reason).toBe('Delivery deadline');
    expect(conn.write.mock.calls).toEqual([...full, ...normal]);
  });

  test('a shorter charging window ends even during a measurement gap', async function() {
    const { conn, meter, report } = await metered({ left: 30 });
    meter.gridW = NaN;
    await jest.advanceTimersByTimeAsync(30000);
    expect(report().reason).toBe('Delivery deadline');
    expect(conn.write.mock.calls).toEqual([...full, ...normal]);
  });

  test('invalid readings cannot renew the 60 second watchdog', async function() {
    const { conn, meter, report } = await metered({ budget: 0.2 });
    meter.gridW = NaN;
    await jest.advanceTimersByTimeAsync(59999);
    expect(conn.write.mock.calls).toEqual(full);
    await jest.advanceTimersByTimeAsync(1);
    expect(report().reason).toBe('Meter unavailable');
    expect(conn.write.mock.calls).toEqual([...full, ...normal]);
  });

  test('transport rejection after ACK is not a power shortfall', async function() {
    const {
      conn, host, report,
    } = await metered();
    const failure = new Error('socket closed');
    conn.queryFloat32.mockRejectedValueOnce(failure);
    await jest.advanceTimersByTimeAsync(60000);
    expect(host.error).toHaveBeenCalledWith('Meter unavailable', failure);
    expect(report().reason).toBe('Meter unavailable');
    expect(conn.write.mock.calls).toEqual([...full, ...normal]);
  });

  test('OFF interrupts a pending pair; late sample cannot restart or replan', async function() {
    const {
      conn, toggle, replan,
    } = await metered();
    let resume;
    conn.queryFloat32.mockImplementationOnce(() => new Promise((resolve) => {
      resume = resolve;
    }));
    await jest.advanceTimersByTimeAsync(5000);
    await toggle(false);
    resume(-6000);
    await jest.advanceTimersByTimeAsync(60000);
    expect(replan).not.toHaveBeenCalled();
    expect(conn.write.mock.calls).toEqual([...full, ...normal]);
  });

  test('discharge despite CONSTANT replans without another lock write', async function() {
    const { boot, conn } = fixture();
    optimizeStrategyWithLp.mockReturnValue({ ...plan(), chargeIntervals: [] });
    const { host, toggle } = await boot();
    await toggle(true);
    conn.queryFloat32.mockImplementation(async (id) => (id === Identifier.BATTERY_POWER_W ? 400 : 0.5));
    const replan = jest.spyOn(host, 'calculateOptimalStrategy');
    await jest.advanceTimersByTimeAsync(900000);
    expect(replan).toHaveBeenCalledTimes(1);
    expect(conn.write.mock.calls).toEqual(hold);
  });

  test('low delivery with unchanged register readback does not reassert', async function() {
    const { host, conn, meter } = await metered();
    meter.batteryW = 500;
    await jest.advanceTimersByTimeAsync(10000);
    await host.executeOptimizationStrategy();
    await jest.advanceTimersByTimeAsync(50000);
    expect(conn.write.mock.calls).toEqual([...full, ...normal]);
  });

  test('watchdog records an outstanding read without waiting for transport', async function() {
    const { battery, report, conn } = await metered({ budget: 0.2 });
    battery.readDelivery = async (trace) => {
      trace.phase = 'grid';
      return new Promise(() => {});
    };
    await jest.advanceTimersByTimeAsync(60000);
    expect(report().diagnostics.pending).toMatchObject({ phase: 'grid', elapsedMs: 55000 });
    expect(report().reason).toBe('Meter unavailable');
    expect(conn.write.mock.calls).toEqual([...full, ...normal]);
  });

  test('a stalled meter cannot defer the scheduled release or replay after ON', async function() {
    const {
      conn, toggle, host,
    } = await metered();
    conn.queryFloat32.mockImplementationOnce(() => new Promise(() => {}));
    await jest.advanceTimersByTimeAsync(5000);
    await toggle(true);
    await jest.advanceTimersByTimeAsync(55000);
    expect(host.lastBatteryMode).toBe('NORMAL');
    expect(conn.write.mock.calls).toEqual([...full, ...normal]);
  });

  test('early measured budget releases at the first qualifying pair', async function() {
    const { conn, meter, report } = await metered({ watts: 3000 });
    meter.batteryW = 6000;
    meter.gridW = 6000;
    await jest.advanceTimersByTimeAsync(65000);
    expect(report().reason).toBe('Grid budget reached');
    expect(conn.write.mock.calls).toEqual([charge[0], [power, -3000], charge[2], ...normal]);
  });

  test('readback mismatch on release never causes blind compensating writes', async function() {
    const { battery, conn, host } = await metered();
    conn.query.mockResolvedValueOnce('External').mockResolvedValueOnce(-6000)
      .mockResolvedValueOnce(1).mockResolvedValueOnce('External');
    await jest.advanceTimersByTimeAsync(60000);
    expect(host.releasePending).toBe(true);
    battery.conn = conn; // simulate reconnect after reportModeFailure
    expect(conn.write.mock.calls).toEqual([...full, ...normal]);
    await jest.advanceTimersByTimeAsync(2000);
    expect(host.releasePending).toBe(false);
    expect(conn.write.mock.calls).toEqual([...full, ...normal]);
  });

  test('failed dispatch is not delivery and is not retried', async function() {
    const { battery, boot, conn } = fixture();
    optimizeStrategyWithLp.mockReturnValue({
      ...plan(),
      chargeIntervals: [{ startsAt: new Date().toISOString(), plannedGridEnergyKWh: 0.1 }],
    });
    const { toggle, host } = await boot();
    conn.write.mockRejectedValueOnce(new Error('connection reset'));
    await toggle(true);
    await jest.advanceTimersByTimeAsync(900000);
    expect(host.error).toHaveBeenCalled();
    expect(host.delivery).toBeNull();
    expect(conn.write.mock.calls).toEqual([charge[0]]);
  });

  async function checkLostSoc(mode, writes) {
    const { boot, conn } = fixture();
    if (mode === 'CONSTANT') optimizeStrategyWithLp.mockReturnValue({ ...plan(), chargeIntervals: [] });
    const { toggle, host } = await boot();
    await toggle(true);
    // Settle all earlier meter pairs before failing the next control SoC read.
    await jest.advanceTimersByTimeAsync(90000);
    conn.queryFloat32.mockRejectedValueOnce(new Error('offline'));
    await host.updateDeviceData();
    expect(conn.write.mock.calls).toEqual([...writes, ...normal]);
    expect(host.lastBatteryMode).toBe('NORMAL');
    expect(optimizeStrategyWithLp).toHaveBeenCalledTimes(1);
    expect(host.currentStrategy).toBeNull();
    await host.executeOptimizationStrategy();
    expect(conn.write).toHaveBeenCalledTimes(6);
    jest.advanceTimersByTime(810000);
    await host.fetchPricesFromTibber();
    await host.updateDeviceData();
    expect(optimizeStrategyWithLp).toHaveBeenCalledTimes(2);
    expect(conn.write.mock.calls).toEqual([...writes, ...normal, ...writes]);
  }

  test('CHARGE releases on lost SoC between planning ticks', async function() {
    await checkLostSoc('CHARGE', charge);
  });

  test('CONSTANT releases on lost SoC between planning ticks', async function() {
    await checkLostSoc('CONSTANT', hold);
  });

  test('control bypasses cached SoC and requires both towers', async function() {
    const { battery, conn } = fixture();
    battery._controlTowerCount = 2;
    battery._tower1CapacityKWh = 1;
    battery._tower2CapacityKWh = 3;
    conn.cache.entries.set(Identifier.BATTERY_TOWER_1_SOC.id, 0.1);
    conn.cache.entries.set(Identifier.BATTERY_TOWER_2_SOC.id, 0.1);
    conn.queryFloat32.mockResolvedValueOnce(0.7).mockResolvedValueOnce(0.9);
    await expect(battery.readControlSoc()).resolves.toBe(85);
    expect(conn.cache.entries.size).toBe(0);
    conn.queryFloat32.mockResolvedValueOnce(0.1).mockRejectedValueOnce(new Error('tower unavailable'));
    await expect(battery.readControlSoc()).rejects.toThrow('tower unavailable');
  });

  test('configured target crossing releases mid-slot and prevents stale restart', async function() {
    const { boot, conn, settings } = fixture();
    settings.target_soc = 73;
    const { toggle, host } = await boot();
    conn.queryFloat32.mockResolvedValue(0.72);
    await toggle(true);
    jest.advanceTimersByTime(90000);
    conn.queryFloat32.mockResolvedValue(0.73);
    await host.updateDeviceData();
    expect(conn.write.mock.calls).toEqual([...charge, ...normal]);
    await host.executeOptimizationStrategy();
    expect(conn.write).toHaveBeenCalledTimes(6);
    expect(host.lastBatteryMode).toBe('NORMAL');
  });

  test('unknown SoC cannot start an override and ON restores defaults after a manual Flow', async function() {
    const { boot, conn, battery } = fixture();
    const { toggle, host } = await boot();
    conn.queryFloat32.mockResolvedValueOnce(null);
    await toggle(true);
    expect(host.lastBatteryMode).toBe('NORMAL');
    expect(conn.write).not.toHaveBeenCalled();
    await host.executeOptimizationStrategy();
    expect(conn.write).not.toHaveBeenCalled();
    await host.updateDeviceData();
    expect(conn.write.mock.calls).toEqual(charge);
    await battery.disableBatteryDischarge();
    conn.queryFloat32.mockResolvedValueOnce(Infinity);
    await host.executeOptimizationStrategy();
    expect(conn.write.mock.calls).toEqual([...charge, ...hold, ...normal]);
  });

  test('late sample cannot authorize charging', async function() {
    const { boot, conn } = fixture();
    const { toggle, host } = await boot();
    conn.queryFloat32.mockImplementationOnce(async () => {
      jest.advanceTimersByTime(10001);
      return 0.1;
    });
    await toggle(true);
    expect(host.lastBatteryMode).toBe('NORMAL');
    expect(conn.write).not.toHaveBeenCalled();
  });

  test('SoC expiring during queued control cannot authorize writes', async function() {
    const { boot, conn } = fixture();
    const { toggle, host } = await boot();
    conn.query.mockImplementationOnce(async () => {
      jest.advanceTimersByTime(10001);
      return 'Schedule';
    });
    await toggle(true);
    expect(host.lastBatteryMode).toBe('NORMAL');
    expect(conn.write).not.toHaveBeenCalled();
  });

  test('R-003: snapshot reads again after a pre-snapshot poll repopulates the FIFO cache', async function() {
    const conn = new Connection('offline', 0, 60000);
    const count = Identifier.BATTERY_SYSTEM_TOWER_COUNT;
    const parser = new Parser();
    const reads = [];
    conn.conn = {
      write(bytes, done) {
        parser.buffer = bytes;
        const { datagram } = parser.parse();
        reads.push([datagram.cmd, datagram.id]);
        done();
      },
    };
    const values = new Map([
      [count.id, [2]],
      [Identifier.BATTERY_TOWER_1_CAPACITY_AH.id, [66, 72, 0, 0]],
      [Identifier.BATTERY_TOWER_2_CAPACITY_AH.id, [66, 72, 0, 0]],
      [Identifier.BATTERY_TOWER_1_VOLTAGE.id, [67, 72, 0, 0]],
      [Identifier.BATTERY_TOWER_2_VOLTAGE.id, [67, 72, 0, 0]],
      [Identifier.BATTERY_TOWER_1_SOC.id, [62, 128, 0, 0]],
      [Identifier.BATTERY_TOWER_2_SOC.id, [63, 64, 0, 0]],
    ]);
    let release;
    conn._receive = jest.fn(async ({ expect: { id } }) => new Datagram(Command.RESPONSE, id, values.get(id)))
      .mockImplementationOnce(() => new Promise((resolve) => {
        release = () => resolve(new Datagram(Command.RESPONSE, count.id, [1]));
      }));
    const battery = { conn, ensureConnection: jest.fn(), setControlTowers: jest.fn() };
    const poll = conn.query(count);
    await jest.advanceTimersByTimeAsync(100);
    expect(reads).toEqual([[Command.READ, count.id]]);
    const snapshot = readInputs({ getSetting: jest.fn(), getDeviceById: () => battery, error: jest.fn() });
    await jest.advanceTimersByTimeAsync(100);
    expect(conn._requestQueue).toHaveLength(1);
    release();
    await jest.advanceTimersByTimeAsync(3000);
    expect(await poll).toBe(1);
    const inputs = await snapshot;
    expect(reads.filter(([, id]) => id === count.id)).toEqual([[Command.READ, count.id], [Command.READ, count.id]]);
    expect(inputs).toMatchObject({ capacity: 20, soc: 50 });
    expect(battery.setControlTowers).toHaveBeenCalledWith([10, 10]);
  });

  async function transport(delay, status = 0) {
    const { boot, battery } = fixture();
    const conn = new Connection('offline', 0, 0);
    battery.conn = conn;
    const parser = new Parser();
    const sent = [];
    const data = new Map([
      [strategy.id, [SOCStrategy.SCHEDULE]], [power.id, [66, 240, 0, 0]],
      [grid.id, [0]], [Identifier.BATTERY_TOWER_1_SOC.id, [63, 0, 0, 0]],
      [Identifier.BATTERY_STATUS.id, [0, 0, 0, status]],
    ]);
    const socket = {
      end() {},
      destroy() {},
      write(bytes, done) {
        parser.buffer = bytes;
        const { datagram } = parser.parse();
        if (datagram.cmd === Command.WRITE) {
          data.set(datagram.id, datagram.data);
          sent.push([datagram.id, datagram[datagram.id === power.id ? 'float32' : 'uint8']()]);
        }
        done();
      },
    };
    conn.conn = socket;
    const wait = () => new Promise((resolve) => setTimeout(resolve, 10000));
    conn.connect = async () => {
      await wait();
      conn.conn = socket;
    };
    const { toggle, host } = await boot();
    conn._receive = async ({ expect: { id } }) => {
      if (delay === 'unknown' && sent.length === 1 && id === strategy.id) await wait();
      if (['queue', 'blocked'].includes(delay) && id === grid.id) conn.query(Identifier.BATTERY_TOWER_2_SOC);
      if (id === Identifier.BATTERY_TOWER_2_SOC.id) {
        if (delay === 'blocked') jest.setSystemTime(Date.now() + 10000);
        else await wait();
        return new Datagram(Command.RESPONSE, id, [63, 0, 0, 0]);
      }
      if (id === Identifier.BATTERY_STATUS.id) {
        if (delay === 'uninit') await host.onUninit();
        if (delay === 'stop') await new Promise((resolve) => setTimeout(resolve, 500));
        if (delay === 'status') await wait();
        if (delay === 'prefix' && sent.length === 1) await wait();
        // _receive is armed before send; switch sockets only after dispatch.
        if (delay === 'connect') {
          await Promise.resolve();
          conn.conn = { ...socket };
        }
        if (!['prefix', 'unknown'].includes(delay)) delay = null;
      }
      return new Datagram(Command.RESPONSE, id, data.get(id));
    };
    const start = toggle(true);
    await jest.advanceTimersByTimeAsync(100);
    const stop = delay === 'stop' ? toggle(false) : null;
    await jest.advanceTimersByTimeAsync(30000);
    await Promise.all([start, stop]);
    await jest.advanceTimersByTimeAsync(30000);
    expect(conn._requestQueue).toHaveLength(0);
    return {
      boot, sent, host, battery, data,
    };
  }

  test('process loss: restart during calibration never replays the prior charge', async function() {
    const { boot, sent, data } = await transport(null);
    expect(sent).toHaveLength(3);
    // No shutdown hooks; lose timers, retain the Homey journal and register state.
    jest.clearAllTimers();
    sent.length = 0;
    data.set(Identifier.BATTERY_STATUS.id, [0, 0, 0, 8]);
    const restart = boot();
    await jest.advanceTimersByTimeAsync(30000);
    const { host, caps } = await restart;
    expect(sent).toEqual([[strategy.id, SOCStrategy.INTERNAL]]);
    expect(caps.optimizer_status).not.toBe('status.active');
    expect(host.lastBatteryMode).not.toBe('CHARGE');
  });

  async function checkStatusTeardown(status) {
    const { sent, host } = await transport('uninit', status);
    expect(sent).toEqual(status ? [[strategy.id, SOCStrategy.INTERNAL]] : []);
    expect(host.lastBatteryMode).toBeNull();
    expect(host.currentStrategy).toBeNull();
  }

  test('uninit during normal status cancels ordinary writes', checkStatusTeardown.bind(null, 0));
  test('uninit during calibration preserves INTERNAL', checkStatusTeardown.bind(null, 8));

  test('S12: real guarded rejection protects once, fresh normal status permits a new decision', async function() {
    const { sent, host, data } = await transport(null, 1);
    expect(sent).toEqual([[strategy.id, SOCStrategy.INTERNAL]]);
    expect(host.currentStrategy).toBeNull();
    data.set(Identifier.BATTERY_STATUS.id, [0, 0, 0, 0]);
    optimizeStrategyWithLp.mockReturnValue({ ...plan(), chargeIntervals: [host.priceCache[0]] });
    const tick = host.updateDeviceData();
    await jest.advanceTimersByTimeAsync(30000);
    await tick;
    expect(optimizeStrategyWithLp).toHaveBeenCalledTimes(2);
    expect(sent).toEqual([[strategy.id, SOCStrategy.INTERNAL], [strategy.id, SOCStrategy.SCHEDULE], [power.id, 120], [grid.id, 0], [strategy.id, SOCStrategy.EXTERNAL], [power.id, -500], [grid.id, 1]]);
  });

  async function checkCancelled(delay) {
    const { sent, host, battery } = await transport(delay);
    expect(sent).toEqual([]);
    expect(host.lastBatteryMode).toBe(delay === 'stop' ? null : 'NORMAL');
    expect(host.controlledId).toBeNull();
    expect(battery.getStoreValue('optimizer_override')).toBeUndefined();
  }

  test('no expired socket write after status wait', async function() {
    await checkCancelled('status');
  });

  test('no expired socket write after queue wait', async function() {
    await checkCancelled('queue');
  });

  test('queue crossing expiry before timeout callbacks cannot dispatch', async function() {
    await checkCancelled('blocked');
  });

  test('socket change after status fails closed without dispatch', async function() {
    const { sent, host, battery } = await transport('connect');
    expect(sent).toEqual([]);
    expect(host.lastBatteryMode).toBeNull();
    expect(battery.setWarning).toHaveBeenCalled();
  });

  test('expiry during verification reconciles defaults without replaying charge', async function() {
    const { sent, host, battery } = await transport('unknown');
    expect(sent).toEqual([[strategy.id, SOCStrategy.EXTERNAL], [strategy.id, SOCStrategy.SCHEDULE], [power.id, 120], [grid.id, 0]]);
    expect(host.lastBatteryMode).toBe('NORMAL');
    expect(battery.getStoreValue('optimizer_override')).toBeUndefined();
    expect(battery.setWarning).toHaveBeenCalled();
    expect(battery.setCapSOCStrategy).toHaveBeenLastCalledWith('Schedule');
  });

  test('uncertain delivery is reconciled from fresh reads, not a blind retry', async function() {
    const { battery, conn, values } = fixture();
    const control = { owner: 'optimizer', override: true, current: () => true };
    conn.write.mockImplementationOnce(async (reg, value) => {
      values.set(reg, value);
      throw new Error('lost acknowledgement');
    });
    await expect(battery.enableGridCharging(control)).rejects.toThrow();
    battery.conn = conn;
    expect(conn.write).toHaveBeenCalledTimes(1);
    expect(battery.getStoreValue('optimizer_override')).toMatchObject({ uncertain: true });
    conn.write.mockClear();
    conn.query.mockRejectedValueOnce(new Error('offline'));
    await expect(battery.enableDefaultOperatingMode({ ...control, override: false })).rejects.toThrow();
    expect(conn.write).not.toHaveBeenCalled();
    battery.conn = conn;
    await expect(battery.enableGridCharging(control)).resolves.toBe(true);
    expect(conn.write.mock.calls).toEqual(charge);
    conn.write.mockClear();
    await expect(battery.enableGridCharging(control)).resolves.toBe(true);
    expect(conn.write).not.toHaveBeenCalled();
    expect(battery.getStoreValue('optimizer_mode_journal')).toEqual(expect.arrayContaining([
      expect.objectContaining({ result: 'unknown' }),
      expect.objectContaining({ result: 'verified' }),
      expect.objectContaining({ result: 'matched' }),
    ]));
  });


  test('closed pooled connection is replaced before the next request', async function() {
    const { battery } = fixture();
    battery.getStoreValue = (key) => ({ address: 'offline', port: 8899 }[key]);
    battery.conn = Connection.getPooledConnection('offline', 8899, 5000);
    battery.conn.close();
    const fresh = Connection.getPooledConnection('offline', 8899, 5000);
    fresh.connect = jest.fn();
    await battery.ensureConnection();
    expect(battery.conn).toBe(fresh);
    expect(fresh.connect).toHaveBeenCalledTimes(1);
    fresh.close();
  });

  test('OFF during status wait cancels even a fresh socket write', async function() {
    await checkCancelled('stop');
  });

  test('fresh socket writes complete', async function() {
    const { sent } = await transport();
    expect(sent).toEqual(charge.map(([reg, value]) => [reg.id, Number(value)]));
  });

  test('expiry after verified prefix restores defaults', async function() {
    const { sent, host, battery } = await transport('prefix');
    expect(sent).toEqual([[strategy.id, SOCStrategy.EXTERNAL],
      ...normal.map(([reg, value]) => [reg.id, Number(value)])]);
    expect(host.lastBatteryMode).toBe('NORMAL');
    expect(battery.getStoreValue('optimizer_override')).toBeUndefined();
  });

  test('expired override never blocks protective INTERNAL', async function() {
    const { sent } = await transport('status', 1);
    expect(sent).toEqual([[strategy.id, SOCStrategy.INTERNAL]]);
  });

  test('failed target handback stays pending until verified', async function() {
    const { battery, boot, conn } = fixture();
    const { toggle, host, caps } = await boot();
    await toggle(true);
    conn.queryFloat32.mockResolvedValue(0.85);
    conn.query.mockRejectedValueOnce(new Error('read failed'));
    await expect(host.executeOptimizationStrategy()).resolves.toBe(false);
    expect(host.releasePending).toBe(true);
    battery.conn = conn; // simulate reconnect after reportModeFailure
    expect(caps.optimizer_status).toBe('status.release_pending');
    expect(host.lastBatteryMode).not.toBe('NORMAL');
    await jest.advanceTimersByTimeAsync(90000);
    await host.updateDeviceData();
    expect(host.releasePending).toBe(false);
    expect(conn.write.mock.calls).toEqual([...charge, ...normal]);
  });

  test("clears retained Homey warning only after verified control on upgrade", async () => {
    const { boot, store, conn } = fixture();
    store.set("optimizer_enabled", true);
    const { host } = await boot();
    expect(host.unsetWarning).toHaveBeenCalledTimes(1);
    expect(host.unsetWarning.mock.invocationCallOrder[0]).toBeGreaterThan(conn.query.mock.invocationCallOrder[5]);
  });

  test('tile ON reasserts unchanged target after Flow and external changes, OFF releases once', async function() {
    const {
      boot, battery, conn, store, values,
    } = fixture();
    const { toggle, host, caps } = await boot();
    await toggle(true);
    expect(conn.write.mock.calls).toEqual(charge);
    expect(store.get('optimizer_enabled')).toBe(true);
    await battery.disableBatteryDischarge();
    await host.updateDeviceData();
    expect(conn.write.mock.calls).toEqual([...charge, ...hold, ...charge]);
    values.set(power, -222);
    await host.updateDeviceData();
    expect(values.get(power)).toBe(-500);
    conn.query.mockClear();
    const before = conn.write.mock.calls.length;
    await host.updateDeviceData();
    for (const register of [strategy, power, grid]) expect(conn.query).toHaveBeenCalledWith(register);
    expect(conn.write).toHaveBeenCalledTimes(before);
    expect(caps.onoff).toBe(true);
    conn.write.mockClear();
    await toggle(false);
    await host.stopOptimizer();
    await toggle(false);
    expect(conn.write.mock.calls).toEqual(normal);
    expect(store.get('optimizer_enabled')).toBe(false);
    await battery.disableBatteryDischarge();
    conn.write.mockClear();
    await host.updateDeviceData();
    await host.onDeleted();
    const restarted = await boot();
    expect(restarted.caps.onoff).toBe(false);
    await restarted.host.updateDeviceData();
    expect(conn.write).not.toHaveBeenCalled();
    expect(values.get(power)).toBe(0);
  });

  test('identical Flow does not cancel the OFF handback', async function() {
    const { boot, conn, battery } = fixture();
    const { toggle } = await boot();
    await toggle(true);
    await battery.enableGridCharging();
    await toggle(false);
    expect(conn.write.mock.calls).toEqual([...charge, ...charge, ...normal]);
  });


  test('deletion releases CONSTANT once; persisted ON recovers with missing plan', async function() {
    const { boot, conn } = fixture();
    const { toggle } = await boot();
    await toggle(true);
    optimizeStrategyWithLp.mockReturnValue(null);
    const restarted = await boot();
    expect(restarted.caps.onoff).toBe(true);
    expect(conn.write.mock.calls).toEqual([...charge, ...normal]);
    conn.write.mockClear();
    optimizeStrategyWithLp.mockReturnValueOnce({ ...plan(), chargeIntervals: [] });
    await restarted.host.calculateOptimalStrategy({ force: true });
    await restarted.host.executeOptimizationStrategy();
    await restarted.host.onDeleted();
    await restarted.host.onDeleted();
    expect(conn.write.mock.calls).toEqual([...hold, ...normal]);
  });

  test('unknown measured SoC clears the old plan and releases without solving', async function() {
    const { boot, conn } = fixture();
    const { host, toggle } = await boot();
    await toggle(true);
    optimizeStrategyWithLp.mockClear();
    await host.calculateOptimalStrategy({ force: true, measuredSoc: null });
    expect(optimizeStrategyWithLp).not.toHaveBeenCalled();
    expect(host.currentStrategy).toBeNull();
    expect(conn.write.mock.calls).toEqual([...charge, ...normal]);
  });

  test('a late plan cannot undo a failed replan or reinstate the old override', async function() {
    const { boot, conn } = fixture();
    const { host, toggle } = await boot();
    await toggle(true);
    const pending = Promise.withResolvers();
    optimizeStrategyWithLp.mockReturnValueOnce(pending.promise);
    const old = host.calculateOptimalStrategy({ force: true });
    expect(host.currentStrategy).toBeNull();
    optimizeStrategyWithLp.mockResolvedValueOnce(null);
    await host.calculateOptimalStrategy({ force: true });
    pending.resolve(plan());
    await old;
    expect(host.currentStrategy.invalid).toBe(true);
    expect(host.currentStrategy.chargeIntervals).toEqual([]);
    expect(conn.write.mock.calls).toEqual([...charge, ...normal]);
  });

  test('expired prices, solver null and exception release while ON, valid plan resumes', async function() {
    const { boot, conn } = fixture();
    const { host, toggle, caps } = await boot();
    await toggle(true);
    jest.advanceTimersByTime(900000);
    await host.executeOptimizationStrategy();
    expect(conn.write.mock.calls).toEqual([...charge, ...normal]);
    await host.fetchPricesFromTibber();
    await host.calculateOptimalStrategy({ force: true });
    await host.executeOptimizationStrategy();
    optimizeStrategyWithLp.mockReturnValueOnce(null);
    await host.calculateOptimalStrategy({ force: true });
    await host.executeOptimizationStrategy();
    expect(conn.write.mock.calls).toEqual([...charge, ...normal, ...charge, ...normal]);
    await host.calculateOptimalStrategy({ force: true });
    await host.executeOptimizationStrategy();
    optimizeStrategyWithLp.mockImplementationOnce(() => {
      throw new Error('solver');
    });
    await expect(host.calculateOptimalStrategy({ force: true })).rejects.toThrow('solver');
    expect(conn.write.mock.calls.slice(-6)).toEqual([...charge, ...normal]);
    expect(caps.onoff).toBe(true);
  });

  test('OFF drains verified prefix, cancels remaining and queued writes, ON requires fresh plan', async function() {
    const { boot, conn, values } = fixture();
    const { host, toggle } = await boot();
    await toggle(true);
    conn.write.mockClear();
    let resume;
    let entered;
    const pending = new Promise((resolve) => {
      entered = resolve;
      values.set(power, -250);
    });
    conn.write.mockImplementationOnce((reg, value) => new Promise((resolve) => {
      resume = () => resolve(values.set(reg, value));
      entered();
    }));
    const first = host.executeOptimizationStrategy();
    await pending;
    const queued = host.executeOptimizationStrategy();
    const stop = toggle(false);
    const duplicate = toggle(false);
    resume();
    await Promise.all([first, queued, stop, duplicate]);
    expect(conn.write.mock.calls).toEqual([charge[0], ...normal]);
    optimizeStrategyWithLp.mockReturnValueOnce(null);
    await toggle(true);
    expect(conn.write).toHaveBeenCalledTimes(4);
    expect(host.fetchPricesFromTibber).toHaveBeenCalledTimes(2);
  });

  test('Homey acknowledges OFF and ON while release reads stall beyond 1000 ms', async function() {
    const { boot, conn, values } = fixture();
    const { host, toggle, listener, caps } = await boot();
    await toggle(true);
    conn.write.mockClear();
    const read = Promise.withResolvers();
    conn.query.mockImplementationOnce(() => read.promise);
    await expect(listener(false)).resolves.toBe(true);
    caps.onoff = false;
    await expect(listener(true)).resolves.toBe(true);
    caps.onoff = true;
    await jest.advanceTimersByTimeAsync(1500);
    expect(host.controlStopped).toBe(true);
    expect(host.fetchPricesFromTibber).toHaveBeenCalledTimes(1);
    expect(conn.write).not.toHaveBeenCalled();
    read.resolve(SOCStrategy.toString(values.get(strategy)));
    await host.switchTask;
    expect(conn.write.mock.calls).toEqual([...normal, ...charge]);
    expect(host.fetchPricesFromTibber).toHaveBeenCalledTimes(2);
    expect(host.releasePending).toBe(false);
  });

  test('unknown startup stays unavailable until defaults and a fresh verified slot', async function() {
    const { boot, conn, values, battery, settings } = fixture();
    const { host, toggle } = await boot();
    host.setAvailable.mockClear(); // Exclude initial RCTDevice.onInit().
    delete host.setUnavailable;
    host.getAvailable = () => !host.unavailableReason;
    host.homey.clock = { getTimezone: () => 'Europe/Berlin' };
    settings.tibber_home_id = 'home';
    settings.tibber_token = 'fixture';
    delete host.fetchPricesFromTibber;
    const today = Array.from({ length: 120 }, (_, i) => ({
      startsAt: new Date(Date.now() + i * 900000).toISOString(), total: 0.1,
    }));
    const home = { id: 'home', currentSubscription: { priceInfo: { today } } };
    host._fetchWithRetry = jest.fn(async () => ({
      ok: true, json: async () => ({ data: { viewer: { homes: [home] } } }),
    }));
    const original = conn.writeMode;
    conn.writeMode = async () => {
      values.set(strategy, SOCStrategy.EXTERNAL);
      return { outcome: 'unknown', verified: 0 };
    };
    await toggle(true);
    expect(host.unavailableReason).toContain('Mode request unknown');
    expect(battery.getStoreValue('optimizer_override')).toMatchObject({ uncertain: true });
    conn.writeMode = original;
    battery.conn = conn;
    await host.updateDeviceData();
    expect(host.releasePending).toBe(false);
    expect(conn.write.mock.calls).toEqual(normal);
    expect(host.setAvailable).not.toHaveBeenCalled();
    conn.write.mockClear();
    await host.updateDeviceData();
    expect(conn.write).not.toHaveBeenCalled();
    expect(host.setAvailable).not.toHaveBeenCalled();
    jest.advanceTimersByTime(900000);
    await host.updateDeviceData();
    expect(conn.write.mock.calls).toEqual(charge);
    expect(host.setAvailable).toHaveBeenCalledTimes(1);
  });

  async function checkRapidToggle(blocked) {
    const {
      boot, conn, values, store,
    } = fixture();
    const { host, toggle, caps } = await boot();
    await toggle(true);
    conn.write.mockClear();
    const releasing = Promise.withResolvers();
    const resume = Promise.withResolvers();
    conn.write.mockImplementationOnce(async (reg, value) => {
      releasing.resolve();
      await resume.promise;
      values.set(reg, value);
    });
    const first = toggle(false);
    await releasing.promise;
    const storing = Promise.withResolvers();
    const persist = Promise.withResolvers();
    host.setStoreValue.mockImplementationOnce(async (key, value) => {
      storing.resolve();
      if (blocked) await persist.promise;
      store.set(key, value);
    });
    const middle = toggle(true);
    await storing.promise;
    if (!blocked) {
      await host.switchWrite;
      expect(store.get('optimizer_enabled')).toBe(true);
      expect(host.controlStopped).toBe(true);
    }
    const last = toggle(false);
    persist.resolve();
    await host.switchWrite;
    const persistedBeforeRelease = store.get('optimizer_enabled');
    resume.resolve();
    await Promise.all([first, middle, last]);
    expect(persistedBeforeRelease).toBe(false);
    expect(host.controlStopped).toBe(true);
    expect(caps.onoff).toBe(false);
    expect(store.get('optimizer_enabled')).toBe(false);
    expect(host.setStoreValue.mock.calls.filter(([key]) => key === 'optimizer_enabled')
      .map(([, value]) => value)).toEqual([true, false, true, false]);
    await host.updateDeviceData();
    const restarted = await boot();
    expect(restarted.caps.onoff).toBe(false);
    expect(conn.write.mock.calls).toEqual(normal);
  }

  test('OFF → ON → OFF during release after ON persisted', function() {
    return checkRapidToggle(false);
  });
  test('OFF → ON → OFF during release while ON persistence blocked', function() {
    return checkRapidToggle(true);
  });

  test('pending OFF survives restart, then leaves manual changes alone', async function() {
    const { boot, conn, values, battery, store } = fixture();
    const { toggle, caps } = await boot();
    await toggle(true);
    conn.query.mockRejectedValueOnce(new Error('offline'));
    await toggle(false);
    expect(caps.optimizer_status).toBe('status.release_pending');
    expect(store.get('controlled_battery')).toBe('battery');
    values.set(power, -333);
    battery.conn = conn;
    const restarted = await boot();
    expect(restarted.caps.optimizer_status).toBe('status.stopped');
    expect(conn.write.mock.calls).toEqual([...charge, ...normal]);
    values.set(power, -222);
    await restarted.host.updateDeviceData();
    expect(conn.write.mock.calls).toEqual([...charge, ...normal]);
    expect(values.get(power)).toBe(-222);
  });


  test('partial handback waits for fresh readback before another decision', async function() {
    const { boot, conn, values, battery } = fixture();
    const { toggle, host } = await boot();
    await toggle(true);
    values.set(grid, false);
    conn.write.mockImplementationOnce(async (reg, value) => values.set(reg, value))
      .mockRejectedValueOnce(new Error('timeout'));
    await toggle(false);
    expect(conn.write.mock.calls).toEqual([...charge, ...normal.slice(0, 2)]);
    expect(host.releasePending).toBe(true);
    battery.conn = conn;
    conn.query.mockClear();
    await host.updateDeviceData();
    expect(conn.query).toHaveBeenCalledTimes(6);
    expect(conn.write.mock.calls).toEqual([...charge, ...normal.slice(0, 2), ...normal]);
    expect(host.releasePending).toBe(false);
  });


  test('OFF to ON does not reuse cached prices when the refresh fails', async function() {
    const { boot, conn } = fixture();
    const { toggle, host } = await boot();
    await toggle(true);
    await toggle(false);
    host.fetchPricesFromTibber.mockResolvedValueOnce(false);
    await toggle(true);
    await host.updateDeviceData();
    expect(host.currentStrategy).toBeNull();
    expect(conn.write.mock.calls).toEqual([...charge, ...normal]);
  });

  test('queued decision cannot cross a full OFF to ON cycle', async function() {
    const { boot, conn } = fixture();
    const { toggle, host } = await boot();
    await toggle(true);
    const entered = Promise.withResolvers();
    const reading = Promise.withResolvers();
    host.collectGridPower = jest.fn().mockImplementationOnce(() => {
      entered.resolve();
      return reading.promise;
    });
    const old = host.executeOptimizationStrategy();
    await entered.promise;
    await toggle(false);
    await toggle(true);
    reading.resolve(0);
    await old;
    expect(conn.write.mock.calls).toEqual([...charge, ...normal, ...charge]);
  });

  test('management disabled blocks OFF writes; enabling resumes the pending handback', async function() {
    const { boot, conn, settings } = fixture();
    const { toggle, host } = await boot();
    await toggle(true);
    settings.enable_inverter_management = false;
    await toggle(false);
    expect(conn.write.mock.calls).toEqual(charge);
    expect(host.releasePending).toBe(true);
    settings.enable_inverter_management = true;
    await host.updateDeviceData();
    expect(conn.write.mock.calls).toEqual([...charge, ...normal]);
    expect(host.releasePending).toBe(false);
  });

  test('100 alternating toggles leave OFF with a bounded journal and no pending write', async function() {
    const { boot, conn, battery, store, values } = fixture();
    const { toggle, host } = await boot();
    for (let i = 0; i < 100; i += 1) {
      // Model manual drift before each OFF, even when the slot attempt is spent.
      if (i % 2) values.set(power, -222);
      await toggle(i % 2 === 0);
    }
    expect(store.get('optimizer_enabled')).toBe(false);
    expect(store.has('controlled_battery')).toBe(false);
    expect(host.releasePending).toBe(false);
    expect(battery.getStoreValue('optimizer_mode_journal').length).toBeLessThanOrEqual(32);
    conn.write.mockClear();
    await host.updateDeviceData();
    expect(conn.write).not.toHaveBeenCalled();
  });


  test('fresh read of configured defaults avoids redundant release', async function() {
    const { boot, conn, values } = fixture();
    const { toggle } = await boot();
    await toggle(true);
    normal.forEach(([reg, value]) => {
      values.set(reg, value);
      conn.cache.entries.set(reg.id, 'stale');
    });
    await toggle(false);
    expect(conn.cache.entries.size).toBe(0);
    expect(conn.write.mock.calls).toEqual(charge);
  });

  test('NORMAL alone never causes a reset on stop', async function() {
    const { boot, conn } = fixture();
    optimizeStrategyWithLp.mockImplementationOnce(() => ({
      ...plan(), chargeIntervals: [], dischargeIntervals: plan().chargeIntervals,
    }));
    const { toggle } = await boot();
    await toggle(true);
    expect(conn.write).not.toHaveBeenCalled();
    await toggle(false);
    expect(conn.write).not.toHaveBeenCalled();
  });
});

test.each(['owner-store', 'optimizer-warning', 'override-store', 'battery-warning'])(
  'confirmed release survives %s without another release after polling or reboot', async (stage) => {
    const {
      boot, battery, values, conn,
    } = fixture();
    const { host } = await boot();
    for (const [reg, value] of charge) values.set(reg, value);
    await host.setStoreValue('controlled_battery', 'battery');
    host.controlledId = 'battery';
    host.releasePending = true;
    await battery.setStoreValue('optimizer_override', { uncertain: true });
    const target = stage.startsWith('owner') || stage.startsWith('optimizer') ? host : battery;
    target[stage.endsWith('store') ? 'unsetStoreValue' : 'unsetWarning'].mockRejectedValueOnce(new Error(stage));
    const spy = jest.spyOn(modes, 'release');
    try {
      await host.releaseOverride(true);
      expect(host.releasePending).toBe(false);
      expect(host.recoveryEvents.map((e) => e.stage)).toContain(stage);
      expect(conn.write.mock.calls).toEqual(normal);
      for (const [reg, value] of hold) values.set(reg, value);
      await host.updateDeviceData();
      await boot();
      expect(spy).toHaveBeenCalledTimes(1);
      expect(conn.write.mock.calls).toEqual(normal);
    } finally {
      spy.mockRestore();
    }
  },
);

test('slow startup stays single-flight and a cancelled start cannot regain control', async function() {
  jest.useFakeTimers();
  const { boot, conn } = fixture();
  const { host } = await boot();
  const prices = Promise.withResolvers();
  host.fetchPricesFromTibber.mockImplementationOnce(() => prices.promise);
  try {
    const start = host.startOptimizer();
    await jest.advanceTimersByTimeAsync(93000);
    await host.startOptimizer();
    expect(host.fetchPricesFromTibber).toHaveBeenCalledTimes(1);
    expect(host.recoveryEvents.some((e) => e.outcome === 'slow')).toBe(true);
    host.cancelControl();
    prices.resolve(true);
    await start;
    expect(conn.write).not.toHaveBeenCalled();
  } finally {
    host.cancelControl();
    jest.useRealTimers();
  }
});

test.each([8, 1024])('calibration %i pauses handback until a normal status', async (code) => {
  jest.useFakeTimers();
  try {
    const { boot, values, conn } = fixture();
    const { host, caps } = await boot();
    host.controlledId = 'battery';
    for (const [reg, value] of charge) values.set(reg, value);
    const write = jest.spyOn(conn, 'writeMode').mockRejectedValueOnce(Object.assign(
      new Error(`Current status: ${BatteryStatus.decode(code)}`),
      { code: 'BATTERY_NOT_NORMAL', modeResult: { outcome: 'blocked', verified: 0 } },
    ));
    await host.releaseOverride(true);
    expect(caps.optimizer_status).toBe(`status.battery_${code}`);
    await host.updateDeviceData();
    for (const value of [8, 1024, 2048, null]) {
      jest.advanceTimersByTime(60000);
      if (value === null) conn.query.mockRejectedValueOnce(new Error('offline'));
      else values.set(Identifier.BATTERY_STATUS, value);
      await host.updateDeviceData();
      expect(host.batteryPause.code).toBe(value);
      expect(host.releasePending).toBe(true);
      expect(write).toHaveBeenCalledTimes(1);
    }
    values.set(Identifier.BATTERY_STATUS, 0);
    jest.advanceTimersByTime(60000);
    await host.updateDeviceData();
    expect(host.batteryPause).toBeNull();
    expect(host.releasePending).toBe(false);
    expect(conn.write.mock.calls).toEqual(normal);
  } finally {
    jest.useRealTimers();
  }
});
