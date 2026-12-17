/* eslint-env jest */

'use strict';

jest.mock('homey', () => ({ Driver: class {} }), { virtual: true });
const Driver = require('../drivers/rct-power-storage-dc/driver');

test('only available valid battery levels allow either Flow branch', async function() {
  const conditions = {};
  const driver = new Driver();
  driver.log = jest.fn();
  driver.homey = {
    __: (key) => key,
    flow: {
      getDeviceTriggerCard: jest.fn(),
      getActionCard: () => ({ registerRunListener: jest.fn() }),
      getConditionCard: (id) => ({
        registerRunListener: (fn) => {
          conditions[id] = fn;
        },
      }),
    },
  };
  await driver.onInit();
  const run = (level, available = true) => conditions['battery-level-greater-than']({
    device: { getAvailable: () => available, getCapabilityValue: () => level },
    SOC: 50,
  });
  [null, undefined, NaN, -1, 101].forEach((value) => {
    expect(() => run(value)).toThrow('status.soc_unavailable');
  });
  expect(() => run(80, false)).toThrow('status.soc_unavailable');
  expect(run(0)).toBe(false);
  expect(run(50)).toBe(false);
  expect(run(51)).toBe(true);
});
