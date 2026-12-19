/* eslint-env jest */

'use strict';

jest.mock('homey', () => ({ Device: class {} }), { virtual: true });
const Battery = require('../drivers/rct-power-storage-dc/device');
const { Identifier } = require('../lib/rctjavalib/datagram');

test('delivery pair evicts earlier telemetry inside a single FIFO job', async function() {
  const entries = new Map();
  const conn = {
    cache: { entries },
    _enqueueRequest: jest.fn(async (fn) => {
      entries.set(Identifier.BATTERY_POWER_W.id, 0);
      entries.set(Identifier.TOTAL_GRID_POWER_W.id, 0);
      return fn();
    }),
    _queryNow: async (reg) => entries.get(reg.id) ?? (reg === Identifier.BATTERY_POWER_W ? -6000 : 7241),
  };
  const pair = await Battery.prototype.readDelivery.call({ conn, ensureConnection: async () => true });
  expect(pair).toMatchObject({ batteryW: 6000, gridW: 7241 });
  expect(conn._enqueueRequest).toHaveBeenCalledTimes(1);
});

const monitor = require('../lib/delivery-monitor');

test('queue wait is not register skew and expired work never reads', async function() {
  const clock = jest.spyOn(Date, 'now').mockReturnValue(1000);
  try {
    const conn = {
      cache: { entries: new Map() },
      _enqueueRequest: async (run) => {
        expect(monitor.pending.has(conn)).toBe(true);
        clock.mockReturnValue(9000);
        return run();
      },
      _queryNow: jest.fn(async () => 10),
    };
    const host = { conn, ensureConnection: async () => true };
    const trace = {};
    expect((await Battery.prototype.readDelivery.call(host, trace)).span).toBe(0);
    expect(trace).toMatchObject({ queueMs: 8000, batteryMs: 0, gridMs: 0 });
    expect(monitor.pending.has(conn)).toBe(false);
    const valid = jest.fn().mockReturnValueOnce(true).mockReturnValue(false);
    await expect(Battery.prototype.readDelivery.call(host, {}, valid)).rejects.toThrow('Expired delivery read');
    expect(conn._queryNow).toHaveBeenCalledTimes(2);
    expect(monitor.pending.has(conn)).toBe(false);
  } finally {
    clock.mockRestore();
  }
});

test('weight by planned kWh including stopped attempts, not mean percentages', function() {
  expect(monitor.balance([]).percent).toBeNull();
  expect(monitor.balance([
    { plannedGridKWh: 1, estimatedGridKWh: 1 },
    {
      plannedGridKWh: 3, estimatedGridKWh: 0, reason: 'Meter unavailable', unobservedMs: 60000,
    },
  ])).toMatchObject({
    attempts: 2, percent: 25, gaps: 1, stops: 1,
  });
});
