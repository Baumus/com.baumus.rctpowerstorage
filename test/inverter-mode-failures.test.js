/* eslint-env jest */

'use strict';

jest.mock('homey', () => ({ Device: jest.fn(), Driver: jest.fn() }), { virtual: true });
jest.mock('../lib/rctjavalib/connection', () => ({ getPooledConnection: jest.fn() }));
jest.mock('../lib/rctjavalib/datagram', () => ({
  Identifier: {
    POWER_MNG_SOC_STRATEGY: 'strategy',
    POWER_MNG_BATTERY_POWER_EXTERN_W: 'power',
    POWER_MNG_USE_GRID_POWER_ENABLE: 'grid',
  },
  SOCStrategy: { INTERNAL: 0, EXTERNAL: 1, toString: (value) => ['Internal', 'External'][value] },
}));
jest.mock('../drivers/energy-optimizer/strategy-execution-core', () => ({
  ...jest.requireActual('../drivers/energy-optimizer/strategy-execution-core'),
  decideBatteryMode: jest.fn(),
}));

const Connection = require('../lib/rctjavalib/connection');
const Battery = require('../drivers/rct-power-storage-dc/device');
const Driver = require('../drivers/rct-power-storage-dc/driver');
const Optimizer = require('../drivers/energy-optimizer/device');
const { decideBatteryMode } = require('../drivers/energy-optimizer/strategy-execution-core');

function fixture(mode, failedStep, error) {
  const settings = {
    enable_inverter_management: true,
    default_soc_strategy: 'Internal',
    default_max_grid_charge_power: 100,
    default_use_grid_power_enabled: false,
    max_grid_charge_power: 500,
  };
  const values = { strategy: 'External', power: -123, grid: 1 };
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
    connect: jest.fn(),
    write: jest.fn(async (id, value) => {
      values[id] = id === 'strategy' ? ['Internal', 'External'][value] : Number(value);
    }),
    close: jest.fn(),
    cache: { entries: new Map() },
    query: jest.fn(async (id) => values[id]),
  };
  if (failedStep === 0) conn.connect.mockRejectedValue(error);
  if (failedStep > 0) {
    for (let i = 1; i < failedStep; i++) conn.write.mockResolvedValueOnce();
    conn.write.mockRejectedValueOnce(error);
  }
  Connection.getPooledConnection.mockReturnValue(conn);
  const device = Object.assign(new Battery(), {
    log: jest.fn(),
    getStoreValue: jest.fn(),
    setStoreValue: jest.fn(),
    unsetWarning: jest.fn(),
    setWarning: jest.fn(),
    homey: { __: (key) => key, setTimeout: jest.fn(), clearTimeout: jest.fn() },
    getData: () => ({ id: 'battery' }),
    getSetting: (key) => settings[key],
    readControlSoc: async () => 50,
    setCapSOCStrategy: jest.fn(),
    setUnavailable: jest.fn(),
  });
  decideBatteryMode.mockReturnValue({ mode, intervalIndex: -1 });
  const host = Object.assign(new Optimizer(), {
    homey: { __: (key) => key, setTimeout: jest.fn(), clearTimeout: jest.fn() },
    log: jest.fn(),
    error: jest.fn(),
    getCapabilityValue: () => true,
    getData: () => ({ id: 'optimizer' }),
    setStoreValue: jest.fn(),
    getSetting: () => '',
    getSettingOrDefault: (key, fallback) => fallback,
    getDeviceById: () => device,
    getCapabilitySafe: () => 50,
    collectGridPower: () => 0,
    currentStrategy: {},
    lastBatteryMode: 'IDLE',
    setCapabilityValueIfChanged: jest.fn(),
    logBatteryModeChange: jest.fn(),
    updateBatteryStatus: jest.fn(),
    validateConfiguration: () => ({ valid: true }),
    fetchPricesFromTibber: jest.fn(),
    decisionInputs: async () => ({ current: () => true, soc: 50, capacity: 10 }),
    calculateOptimalStrategy: jest.fn(async () => {
      host.currentStrategy = {};
    }),
    collectCurrentData: jest.fn(),
    setAvailable: jest.fn(),
    setUnavailable: jest.fn(),
  });
  return { conn, device, host };
}

describe.each([
  ['CHARGE', 'enable_grid_charging', 1, -500, true],
  ['NORMAL', 'enable_default_operating_mode', 0, 100, false],
  ['CONSTANT', 'disable_battery_discharge', 1, 0, true],
])('%s', (mode, card, strategy, power, grid) => {
  async function setupActions() {
    const actions = {};
    const driver = new Driver();
    driver.log = jest.fn();
    driver.homey = {
      flow: {
        getDeviceTriggerCard: jest.fn(),
        getConditionCard: () => ({ registerRunListener: jest.fn() }),
        getActionCard: (id) => ({
          registerRunListener: (fn) => {
            actions[id] = fn;
          },
        }),
      },
    };
    await driver.onInit();
    return actions;
  }

  const writes = [['strategy', strategy], ['power', power], ['grid', grid]];
  const cases = [0, 1, 2, 3].flatMap((step) => [
    [step, 'EHOSTUNREACH'], [step, 'ETIMEDOUT'], [step, 'VERIFY_MISMATCH'], [step, 'BATTERY_NOT_NORMAL'],
  ]);

  test.each(cases)('step %i: %s stops Flow and optimizer', async (step, code) => {
    const error = Object.assign(new Error(code), { code });
    for (const route of ['flow', 'optimizer']) {
      const { conn, device, host } = fixture(mode, step, error);
      const action = route === 'flow' ? (await setupActions())[card]({ device }) : host.executeOptimizationStrategy();
      if (code === 'BATTERY_NOT_NORMAL') {
        await expect(action).rejects.toBe(error);
        expect(device.setUnavailable).not.toHaveBeenCalled();
        expect(conn.close).not.toHaveBeenCalled();
      } else {
        await expect(action).rejects.toMatchObject({
          code, cause: error, message: expect.stringContaining(step < 2 ? 'unknown' : 'partial'),
        });
        expect(device.setUnavailable).toHaveBeenCalledTimes(1);
      }
      expect(conn.connect).toHaveBeenCalledTimes(1);
      expect(conn.write.mock.calls).toEqual(writes.slice(0, step));
      expect(device.setCapSOCStrategy).not.toHaveBeenCalled();
      expect(host.lastBatteryMode).toBe('IDLE');
      expect(host.liveEnergyState?.decisionMode).toBeFalsy();
      expect(host.logBatteryModeChange).not.toHaveBeenCalled();
      expect(host.updateBatteryStatus).not.toHaveBeenCalled();
    }
  });

  test.each(['ETIMEDOUT', 'BATTERY_NOT_NORMAL'])('startup retains %s failure', async (code) => {
    const { host, conn } = fixture(mode, 2, Object.assign(new Error(code), { code }));
    await host.startOptimizer();
    expect(conn.write.mock.calls).toEqual(writes.slice(0, 2));
    expect(host.setAvailable).not.toHaveBeenCalled();
    expect(host.setUnavailable).toHaveBeenCalledWith(expect.stringContaining(code));
    expect(host.setCapabilityValueIfChanged).not.toHaveBeenCalledWith('optimizer_status', 'status.active');
    expect(host.setCapabilityValueIfChanged).toHaveBeenLastCalledWith('optimizer_status', expect.stringContaining('status.error'));
  });

  test('reporting failures do not replace the inverter cause', async function() {
    const error = new Error('timeout');
    const { host, device } = fixture(mode, 3, error);
    device.setUnavailable.mockRejectedValue(new Error('unavailable failed'));
    host.setCapabilityValueIfChanged.mockRejectedValue(new Error('status failed'));
    await expect(host.executeOptimizationStrategy()).rejects.toMatchObject({ cause: error });
  });

  test('successful Flow completes in order', async function() {
    const { device, conn } = fixture(mode);
    await expect((await setupActions())[card]({ device })).resolves.toBeUndefined();
    expect(conn.write.mock.calls).toEqual(writes);
    expect(device.setCapSOCStrategy.mock.invocationCallOrder[0]).toBeGreaterThan(conn.write.mock.invocationCallOrder[2]);
  });

  test('successful startup publishes mode after all writes', async function() {
    const { device, host, conn } = fixture(mode);
    await host.startOptimizer();
    expect(conn.write.mock.calls).toEqual(writes);
    expect(device.setCapSOCStrategy).toHaveBeenCalledWith(strategy ? 'External' : 'Internal');
    expect(host.lastBatteryMode).toBe(mode);
    expect(host.liveEnergyState.decisionMode).toBe(mode);
    expect(host.logBatteryModeChange).toHaveBeenCalledTimes(1);
    expect(host.setCapabilityValueIfChanged).toHaveBeenLastCalledWith('optimizer_status', 'status.active');
  });
});
