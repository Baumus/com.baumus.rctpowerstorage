/* eslint-env jest */

'use strict';

const towers = require('../lib/tower-display');
const { Identifier } = require('../lib/rctjavalib/datagram');

function fixture(count, missing) {
  const values = new Map([
    [Identifier.BATTERY_SYSTEM_TOWER_COUNT, count],
    [Identifier.BATTERY_TOWER_1_CAPACITY_AH, 100],
    [Identifier.BATTERY_TOWER_2_CAPACITY_AH, 200],
    [Identifier.BATTERY_TOWER_1_VOLTAGE, 100],
    [Identifier.BATTERY_TOWER_2_VOLTAGE, 100],
    [Identifier.BATTERY_TOWER_1_SOC, 0],
    [Identifier.BATTERY_TOWER_2_SOC, 0.6],
  ]);
  return {
    conn: {
      _queryNow: async (r) => {
        if (r === missing) throw new Error('missing');
        return values.get(r);
      },
    },
  };
}

test.each(['SYSTEM_TOWER_COUNT', 'TOWER_2_CAPACITY_AH', 'TOWER_2_VOLTAGE', 'TOWER_2_SOC'])('reject missing %s then recover', async (name) => {
  const device = fixture(2, Identifier[`BATTERY_${name}`]);
  await expect(towers(device)).rejects.toThrow('missing');
  device.conn = fixture(2).conn;
  await expect(towers(device)).resolves.toMatchObject({ count: 2, percent: 40, total: 30 });
});

test('confirmed single zero and unknown topology are distinct', async function() {
  await expect(towers(fixture(1))).resolves.toMatchObject({ count: 1, percent: 0 });
  await expect(towers(fixture(0))).rejects.toThrow('Unknown');
});

test('preserves timestamp and weighted stored energy before display rounding', async function() {
  const before = Date.now();
  const reading = await towers(fixture(2));
  expect(reading.measuredAt).toBeGreaterThanOrEqual(before);
  expect(reading.stored / reading.total).toBeCloseTo(0.4);
});
