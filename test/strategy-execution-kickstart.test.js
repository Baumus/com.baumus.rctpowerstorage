/* eslint-env jest */

'use strict';

jest.mock('homey', () => ({ Device: class {} }), { virtual: true });
const Optimizer = require('../drivers/energy-optimizer/device');

const { executeOptimizationStrategy } = require('../drivers/energy-optimizer/services/strategy-execution');
const { BATTERY_MODE } = require('../drivers/energy-optimizer/strategy-execution-core');

function createPriceCache(startHour = 0, count = 96) {
  const cache = [];
  const baseDate = new Date(Date.UTC(2024, 0, 15, startHour, 0, 0, 0));

  for (let i = 0; i < count; i++) {
    const startsAt = new Date(baseDate.getTime() + i * 15 * 60 * 1000);
    cache.push({
      startsAt: startsAt.toISOString(),
      total: 0.20,
    });
  }

  return cache;
}

describe('strategy-execution PV kickstart', function() {
  beforeEach(function() {
    jest.useFakeTimers();
  });

  afterEach(function() {
    jest.useRealTimers();
  });

  function createHost({ berlinNowIso, solarW = 0, lastMode = BATTERY_MODE.CONSTANT } = {}) {
    if (berlinNowIso) {
      jest.setSystemTime(new Date(berlinNowIso));
    }

    const solarDevice = {
      hasCapability: (cap) => cap === 'measure_power',
      getCapabilityValue: () => solarW,
    };

    const batteryDevice = { readControlSoc: async () => 50 };

    const host = {
      homey: {
        setTimeout,
        clearTimeout,
        i18n: { getLanguage: () => 'de' },
        __: (key) => key,
      },
      clearRecheck: Optimizer.prototype.clearRecheck, scheduleRecheck: Optimizer.prototype.scheduleRecheck,
      executeOptimizationStrategy: Optimizer.prototype.executeOptimizationStrategy,
      decisionInputs: jest.fn(async () => ({
        battery: batteryDevice, solar: solarW, grid: 0, current: () => true,
      })),
      releaseOverride: jest.fn(),
      invalidPlan: jest.fn(),
      log: jest.fn(),
      error: jest.fn(),
      logThrottled: jest.fn(),
      setCapabilityValueIfChanged: jest.fn().mockResolvedValue(undefined),

      getCapabilityValue: jest.fn().mockImplementation((cap) => (cap === 'onoff' ? true : null)),
      getSetting: jest.fn().mockImplementation((key) => {
        if (key === 'solar_device_id') return 'solar1';
        if (key === 'grid_device_id') return '';
        return '';
      }),
      getSettingOrDefault: jest.fn().mockImplementation((key, fallback) => {
        if (key === 'battery_device_id') return 'bat1';
        if (key === 'min_soc_threshold') return fallback;
        return fallback;
      }),

      getDeviceById: jest.fn().mockImplementation((driverId) => {
        if (driverId === 'solar-panel') return solarDevice;
        if (driverId === 'rct-power-storage-dc') return batteryDevice;
        return null;
      }),
      getCapabilitySafe: jest.fn().mockImplementation(() => 50),
      collectGridPower: jest.fn().mockResolvedValue(0),
      applyBatteryMode: jest.fn(async (_battery, decision) => decision.onKickstartConfirmed?.()),
      updateBatteryStatus: jest.fn().mockResolvedValue(undefined),

      priceCache: createPriceCache(),
      currentStrategy: { chargeIntervals: [], dischargeIntervals: [] },
      lastBatteryMode: lastMode,
    };

    return host;
  }

  function summer() {
    const host = createHost({ berlinNowIso: '2024-06-15T08:00:00+02:00' });
    host.priceCache.forEach((price) => {
      price.startsAt = price.startsAt.replace('2024-01', '2024-06');
    });
    return host;
  }

  function realDispatch() {
    const host = summer();
    const battery = host.getDeviceById('rct-power-storage-dc');
    battery.getData = () => ({ id: 'bat1' });
    battery.enableDefaultOperatingMode = jest.fn().mockResolvedValue(true);
    battery.disableBatteryDischarge = jest.fn().mockResolvedValue(true);
    host.getData = () => ({ id: 'optimizer' });
    host.setStoreValue = jest.fn();
    host.logBatteryModeChange = jest.fn();
    host.applyBatteryMode = Optimizer.prototype.applyBatteryMode;
    return { host, battery };
  }

  function slotDispatch() {
    const { host, battery } = realDispatch();
    host.controlEpoch = 1;
    host.homey.clock = { getTimezone: () => 'Europe/Berlin' };
    const setting = host.getSettingOrDefault;
    host.getSettingOrDefault = (key, fallback) => (key === 'daily_fetch_hour' ? 13 : setting(key, fallback));
    host.priceSession = {
      home: '', hour: 13, zone: 'Europe/Berlin', epoch: 1, recovery: { inspect: () => ({ complete: true }) },
    };
    const plan = host.currentStrategy;
    host.calculateOptimalStrategy = jest.fn(async () => {
      host.currentStrategy = plan;
    });
    host.lastDataSlot = Date.now();
    host.clearOverride = jest.fn();
    ['decideSlot', 'decisionInputs', 'invalidPlan', 'releaseOverride', 'clearRecheck', 'scheduleRecheck', 'reconcileSlot', 'updateDeviceData'].forEach((method) => {
      host[method] = jest.fn(Optimizer.prototype[method]);
    });
    const solar = host.getDeviceById('solar-panel');
    [battery, solar].forEach((device) => {
      device.ensureConnection = jest.fn();
      device.conn = {
        conn: {}, cache: { entries: new Map() }, _enqueueRequest: (read) => read(), _queryNow: jest.fn(),
      };
    });
    battery.setControlTowers = jest.fn();
    const readings = [1, 100, 100, 0.5, 1, 100, 100, 0.6];
    battery.conn._queryNow.mockImplementation(() => readings.shift());
    solar.conn._queryNow.mockReturnValue(0);
    return {
      host, battery, solar, plan,
    };
  }

  it('releases a reserve lock within the slot and protects again when PV fades', async function() {
    const { host, battery } = slotDispatch();
    const slot = Math.floor(Date.now() / 900000) * 900000;
    host.lastOptimizationSlot = slot;
    host.lastBatteryMode = 'CONSTANT';
    battery.readControlSoc = async () => 10;
    const inputs = {
      battery, current: () => true, grid: -386, solar: 813, chargeW: -5,
    };
    host.decisionInputs.mockResolvedValue(inputs);
    await host.reconcileSlot(1, slot);
    expect(battery.enableDefaultOperatingMode).toHaveBeenCalledTimes(1);
    expect(host.lastBatteryMode).toBe('NORMAL');
    Object.assign(inputs, { grid: 0, chargeW: 380 });
    await host.reconcileSlot(1, slot);
    expect(battery.disableBatteryDischarge).not.toHaveBeenCalled();
    Object.assign(inputs, { grid: 220, chargeW: 0, solar: 100 });
    await host.reconcileSlot(1, slot);
    expect(battery.disableBatteryDischarge).toHaveBeenCalledTimes(1);
    expect(host.lastBatteryMode).toBe('CONSTANT');
  });

  async function heartbeat(solarW, mode) {
    const {
      host, battery, solar, plan,
    } = slotDispatch();
    const failure = new Error('status unavailable');
    host.setCapabilityValueIfChanged.mockImplementation(async (key, value) => {
      if (key === 'optimizer_status' && value === 'status.battery_use_enabled' && Date.now() === host.lastDataSlot) throw failure;
    });
    await host.updateDeviceData();
    expect(host.decideSlot).toHaveBeenCalledTimes(1);
    expect(battery.enableDefaultOperatingMode).toHaveBeenCalledTimes(1);
    expect(host.pvKickstartAttemptsToday).toBe(1);
    expect(jest.getTimerCount()).toBe(1);
    await jest.advanceTimersByTimeAsync(60000);
    await host.updateDeviceData();
    solar.conn._queryNow.mockReturnValue(solarW / 2);
    await jest.advanceTimersByTimeAsync(239999);
    expect(host.decisionInputs).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(host.error.mock.calls).toEqual([[expect.stringContaining('kickstart'), failure]]);
    expect({
      invalid: host.invalidPlan.mock.calls.length,
      releases: host.releaseOverride.mock.calls.length,
      samples: host.decisionInputs.mock.calls.length,
      decisions: battery.disableBatteryDischarge.mock.calls.length + battery.enableDefaultOperatingMode.mock.calls.length,
    }).toEqual({
      invalid: 0, releases: 0, samples: 2, decisions: 2,
    });
    expect(host.currentStrategy).toBe(plan);
    expect(await host.decisionInputs.mock.results[1].value).toMatchObject({ solar: solarW, soc: 60 });
    expect(host.lastBatteryMode).toBe(mode);
    expect(host.pvKickstartAttemptsToday).toBe(1);
    expect(jest.getTimerCount()).toBe(0);
  }

  it('survives the 08:01 heartbeat and selects CONSTANT at 08:05 with 40 W', heartbeat.bind(null, 40, BATTERY_MODE.CONSTANT));
  it('survives the 08:01 heartbeat and selects NORMAL at 08:05 with 400 W', heartbeat.bind(null, 400, BATTERY_MODE.NORMAL));

  it('propagates a rejected NORMAL write through decideSlot', async function rejectedWrite() {
    const { host, battery } = slotDispatch();
    battery.enableDefaultOperatingMode.mockRejectedValue(new Error('write failed'));
    await expect(host.decideSlot(1, Date.now())).rejects.toThrow('write failed');
    expect(host.currentStrategy).toBeNull();
    expect(host.pvKickstartAttemptsToday || 0).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('does not mask invalidation after a failed kickstart timeline report', async function invalidation() {
    const { host, plan } = slotDispatch();
    const failure = new Error('timeline unavailable');
    host.logBatteryModeChange.mockRejectedValue(failure);
    await expect(host.decideSlot(1, Date.now())).resolves.toBe(true);
    expect(host.error).toHaveBeenCalledWith(expect.stringContaining('kickstart'), failure);
    plan.invalid = true;
    await jest.advanceTimersByTimeAsync(60000);
    await host.updateDeviceData();
    expect(host.releaseOverride).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('preserves ordinary NORMAL reporting errors outside kickstart', async function ordinaryNormal() {
    const { host, plan } = slotDispatch();
    plan.dischargeIntervals = [{ index: 24 }];
    host.logBatteryModeChange.mockRejectedValue(new Error('ordinary report'));
    await expect(host.decideSlot(1, Date.now())).rejects.toThrow('ordinary report');
    expect(host.currentStrategy).toBeNull();
    expect(jest.getTimerCount()).toBe(0);
  });

  async function checkReporting(action) {
    const { host, battery } = realDispatch();
    let finish;
    const pending = new Promise((resolve) => {
      finish = resolve;
    });
    host.setCapabilityValueIfChanged.mockImplementation(async (key, value) => {
      if (key !== 'optimizer_status' || value !== 'status.battery_use_enabled') return;
      if (action === 'reject') throw new Error('status unavailable');
      await pending;
    });
    const start = Date.now();
    const run = executeOptimizationStrategy(host);
    if (action === 'reject') await expect(run).resolves.toBe(true);
    await jest.advanceTimersByTimeAsync(0);
    expect(battery.enableDefaultOperatingMode).toHaveBeenCalledTimes(1);
    expect(host.pvKickstartAttemptsToday).toBe(1);
    expect(host.pvKickstartLastTriggerMs).toBe(start);
    expect(host.lastBatteryMode).toBe(BATTERY_MODE.NORMAL);
    expect(jest.getTimerCount()).toBe(1);
    if (action === 'stop') Optimizer.prototype.cancelControl.call(host);
    await jest.advanceTimersByTimeAsync(299999);
    expect(host.decisionInputs).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    const expected = action === 'stop' ? 0 : 1;
    expect(host.decisionInputs).toHaveBeenCalledTimes(expected);
    expect(battery.disableBatteryDischarge).toHaveBeenCalledTimes(expected);
    finish();
    if (action !== 'reject') await run;
    expect(host.logBatteryModeChange).not.toHaveBeenCalledWith(BATTERY_MODE.NORMAL, expect.anything());
    if (expected) expect(host.lastBatteryMode).toBe(BATTERY_MODE.CONSTANT);
    expect(host.pvKickstartAttemptsToday).toBe(1);
    expect(jest.getTimerCount()).toBe(0);
  }

  it('reassesses at 08:05 after rejected status', checkReporting.bind(null, 'reject'));
  it('reassesses at 08:05 before delayed status resolves', checkReporting.bind(null, 'delay'));
  it('does not rearm after stop during reporting', checkReporting.bind(null, 'stop'));

  it('ignores a NORMAL confirmation arriving after stop', async function lateWrite() {
    const { host, battery } = realDispatch();
    let finish;
    battery.enableDefaultOperatingMode.mockImplementationOnce(() => new Promise((resolve) => {
      finish = resolve;
    }));
    const run = executeOptimizationStrategy(host);
    await jest.advanceTimersByTimeAsync(0);
    Optimizer.prototype.cancelControl.call(host);
    finish(true);
    expect(await run).toBe(false);
    expect(host.pvKickstartAttemptsToday || 0).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('does not count or schedule an unsuccessful NORMAL write', async function failedWrite() {
    const { host, battery } = realDispatch();
    battery.enableDefaultOperatingMode.mockResolvedValue(false);
    expect(await executeOptimizationStrategy(host)).toBe(false);
    expect(host.pvKickstartAttemptsToday || 0).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('does not kickstart at 04:00 before winter sunrise', async function winter() {
    const host = createHost({ berlinNowIso: '2024-01-15T04:00:00+01:00' });
    await executeOptimizationStrategy(host);
    expect(host.lastBatteryMode).toBe(BATTERY_MODE.CONSTANT);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('reassesses at 08:05 and respects the 20 minute cooldown', async function deadline() {
    const host = summer();
    await executeOptimizationStrategy(host);
    expect(host.applyBatteryMode.mock.calls[0][1].reason).toContain('PV kickstart');
    await jest.advanceTimersByTimeAsync(299999);
    expect(host.decisionInputs).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(host.decisionInputs).toHaveBeenCalledTimes(1);
    expect(host.lastBatteryMode).toBe(BATTERY_MODE.CONSTANT);
    expect(jest.getTimerCount()).toBe(0);
    await jest.advanceTimersByTimeAsync(899999);
    await executeOptimizationStrategy(host);
    expect(host.lastBatteryMode).toBe(BATTERY_MODE.CONSTANT);
    await jest.advanceTimersByTimeAsync(1);
    await executeOptimizationStrategy(host);
    expect(host.pvKickstartAttemptsToday).toBe(2);
  });

  it('uses the changed discharge plan instead of restoring CONSTANT', async function changedPlan() {
    const host = summer();
    await executeOptimizationStrategy(host);
    host.currentStrategy = { dischargeIntervals: [{ index: 24 }] };
    await jest.advanceTimersByTimeAsync(300000);
    expect(host.applyBatteryMode.mock.calls[1][1].reason).toContain('Planned discharge');
    expect(host.lastBatteryMode).toBe(BATTERY_MODE.NORMAL);
  });

  async function checkCleanup(method) {
    const host = Object.assign(new Optimizer(), summer());
    await executeOptimizationStrategy(host);
    await host[method]();
    expect(jest.getTimerCount()).toBe(0);
    await jest.advanceTimersByTimeAsync(300000);
    expect(host.decisionInputs).not.toHaveBeenCalled();
  }

  it('clears the deadline on stop', checkCleanup.bind(null, 'cancelControl'));
  it('clears the deadline on destruction', checkCleanup.bind(null, 'onUninit'));

  async function checkLateInputs(action) {
    const host = summer();
    let finish;
    host.decisionInputs.mockImplementationOnce(() => new Promise((resolve) => {
      finish = resolve;
    }));
    await executeOptimizationStrategy(host);
    await jest.advanceTimersByTimeAsync(300000);
    if (action === 'stop') Optimizer.prototype.cancelControl.call(host);
    else host.currentStrategy = { chargeIntervals: [] };
    finish(await host.decisionInputs());
    await jest.advanceTimersByTimeAsync(0);
    expect(host.applyBatteryMode).toHaveBeenCalledTimes(1);
    expect(host.pvKickstart).toBeNull();
  }

  it('discards late inputs after stop', checkLateInputs.bind(null, 'stop'));
  it('discards late inputs after replacement', checkLateInputs.bind(null, 'replace'));

  it('rejects invalid plans at expiry', async function invalid() {
    const host = summer();
    await executeOptimizationStrategy(host);
    host.currentStrategy = { invalid: true };
    await jest.advanceTimersByTimeAsync(300000);
    expect(host.invalidPlan).toHaveBeenCalledTimes(1);
    expect(host.applyBatteryMode).toHaveBeenCalledTimes(1);
  });

  it('does not count missing PV as zero', async function missing() {
    const host = summer();
    host.getSetting.mockReturnValue('');
    await executeOptimizationStrategy(host);
    expect(host.pvKickstart).toBeFalsy();
  });

  it('limits attempts to four per Berlin day', async function limit() {
    const host = summer();
    host.pvKickstartAttemptsToday = 4;
    host.pvKickstartAttemptDateKey = '2024-06-15';
    await executeOptimizationStrategy(host);
    expect(host.lastBatteryMode).toBe(BATTERY_MODE.CONSTANT);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('hands back to RCT for unknown control SoC at expiry', async function unknownSoc() {
    const host = summer();
    await executeOptimizationStrategy(host);
    host.getDeviceById('rct-power-storage-dc').readControlSoc = async () => null;
    await jest.advanceTimersByTimeAsync(300000);
    expect(host.releaseOverride).toHaveBeenCalledWith(true);
    expect(host.applyBatteryMode).toHaveBeenCalledTimes(1);
  });

  it('forces NORMAL in the morning window when PV is still <= 50W and last mode was CONSTANT', async function() {
    // 06:30Z = 07:30 Europe/Berlin (CET) on Jan 15
    const host = createHost({ berlinNowIso: '2024-01-15T06:30:00.000Z', solarW: 0, lastMode: BATTERY_MODE.CONSTANT });

    await executeOptimizationStrategy(host);

    expect(host.applyBatteryMode).toHaveBeenCalledTimes(1);
    const [, decision] = host.applyBatteryMode.mock.calls[0];
    expect(decision.mode).toBe(BATTERY_MODE.NORMAL);
    expect(
      decision.reason.includes('PV kickstart') || decision.reason.includes('Sunrise priority window active'),
    ).toBe(true);
  });

  it('does not force NORMAL outside the morning window', async function() {
    // 13:00Z = 14:00 Europe/Berlin (CET)
    const host = createHost({ berlinNowIso: '2024-01-15T13:00:00.000Z', solarW: 0, lastMode: BATTERY_MODE.CONSTANT });

    await executeOptimizationStrategy(host);

    expect(host.applyBatteryMode).toHaveBeenCalledTimes(1);
    const [, decision] = host.applyBatteryMode.mock.calls[0];
    expect(decision.mode).toBe(BATTERY_MODE.CONSTANT);
  });

  it('allows a recovery-window re-kickstart after morning when PV dropped to zero again', async function() {
    // 11:45Z = 12:45 Europe/Berlin (CET), inside recovery window (until 14:00)
    const host = createHost({ berlinNowIso: '2024-01-15T11:45:00.000Z', solarW: 0, lastMode: BATTERY_MODE.CONSTANT });
    host.pvKickstartAttemptDateKey = '2024-01-15';
    host.pvKickstartAttemptsToday = 1;
    host.pvKickstartLastTriggerMs = new Date('2024-01-15T07:00:00.000Z').getTime();
    host.pvKickstartPeakDateKey = '2024-01-15';
    host.pvKickstartPeakWToday = 1800;

    await executeOptimizationStrategy(host);

    expect(host.applyBatteryMode).toHaveBeenCalledTimes(1);
    const [, decision] = host.applyBatteryMode.mock.calls[0];
    expect(decision.mode).toBe(BATTERY_MODE.NORMAL);
    expect(decision.reason).toContain('recovery window');
    expect(decision.reason).toContain('attempt 2/4');
  });

  it('does not re-kickstart in recovery window during cooldown', async function() {
    // 11:45Z = 12:45 Europe/Berlin (CET)
    const host = createHost({ berlinNowIso: '2024-01-15T11:45:00.000Z', solarW: 0, lastMode: BATTERY_MODE.CONSTANT });
    host.pvKickstartAttemptDateKey = '2024-01-15';
    host.pvKickstartAttemptsToday = 1;
    host.pvKickstartLastTriggerMs = new Date('2024-01-15T11:35:00.000Z').getTime();
    host.pvKickstartPeakDateKey = '2024-01-15';
    host.pvKickstartPeakWToday = 1800;

    await executeOptimizationStrategy(host);

    expect(host.applyBatteryMode).toHaveBeenCalledTimes(1);
    const [, decision] = host.applyBatteryMode.mock.calls[0];
    expect(decision.mode).toBe(BATTERY_MODE.CONSTANT);
  });

  it('does not re-kickstart in recovery window without prior daylight peak', async function() {
    // 11:45Z = 12:45 Europe/Berlin (CET)
    const host = createHost({ berlinNowIso: '2024-01-15T11:45:00.000Z', solarW: 0, lastMode: BATTERY_MODE.CONSTANT });
    host.pvKickstartAttemptDateKey = '2024-01-15';
    host.pvKickstartAttemptsToday = 1;
    host.pvKickstartLastTriggerMs = new Date('2024-01-15T07:00:00.000Z').getTime();
    host.pvKickstartPeakDateKey = '2024-01-15';
    host.pvKickstartPeakWToday = 120;

    await executeOptimizationStrategy(host);

    expect(host.applyBatteryMode).toHaveBeenCalledTimes(1);
    const [, decision] = host.applyBatteryMode.mock.calls[0];
    expect(decision.mode).toBe(BATTERY_MODE.CONSTANT);
  });
});
