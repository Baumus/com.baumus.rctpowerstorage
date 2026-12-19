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
