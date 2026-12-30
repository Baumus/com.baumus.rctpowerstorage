/* eslint-env jest */

'use strict';

jest.mock('homey', () => ({ Device: class {} }), { virtual: true });
const Meter = require('../drivers/grid-meter/device');

function meter(delay) {
  const d = Object.assign(new Meter(), {
    driver: { id: 'grid-meter' },
    ensureConnection: async () => true,
    conn: { queryFloat32: jest.fn(() => new Promise((resolve) => setTimeout(() => resolve(123), delay))) },
    setCapabilityValue: jest.fn(),
    getCapabilityValue: () => 0,
    setAvailable: jest.fn(),
    log: jest.fn(),
    error: jest.fn(),
  });
  d.startPolling(10);
  return d;
}

describe('poll overlap', function() {
  beforeEach(function() {
    jest.useFakeTimers();
  });
  afterEach(function() {
    jest.useRealTimers();
  });

  test('slow meter makes progress under persistent FIFO delay', async function() {
    const d = meter(12000);
    await jest.advanceTimersByTimeAsync(1199000);
    d.teardown();
    expect(d.setAvailable).toHaveBeenCalledTimes(60);
    expect(d.conn).toBeNull();
  });

  test('healthy meter retains cadence', async function() {
    const d = meter(100);
    await jest.advanceTimersByTimeAsync(59900);
    expect(d.setAvailable).toHaveBeenCalledTimes(6);
    d.teardown();
  });

  test('hung poll can be superseded, late result ignored', async function() {
    const d = meter(25000);
    await jest.advanceTimersByTimeAsync(1);
    d.conn.queryFloat32.mockResolvedValue(321);
    await jest.advanceTimersByTimeAsync(26000);
    expect(d.conn.queryFloat32).toHaveBeenCalledTimes(2);
    expect(d.setCapabilityValue).toHaveBeenCalledWith('measure_power', 321);
    expect(d.setCapabilityValue).not.toHaveBeenCalledWith('measure_power', 123);
    d.teardown();
  });

  for (const id of ['solar-panel', 'grid-meter', 'rct-power-storage-dc', 'energy-optimizer']) {
    test(`bounded overlap for ${id}`, async function() {
      const d = new Meter();
      d.driver = { id };
      d.updateDeviceData = jest.fn(() => new Promise(() => {}));
      d.startPolling(10);
      await jest.advanceTimersByTimeAsync(40001);
      expect(d.updateDeviceData).toHaveBeenCalledTimes(id === 'energy-optimizer' ? 5 : 3);
      d.teardown();
      expect(jest.getTimerCount()).toBe(0);
    });
  }

  test('failed poll releases next tick', async function() {
    const d = new Meter();
    d.driver = { id: 'grid-meter' };
    d.error = jest.fn();
    d.updateDeviceData = jest.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined);
    d.startPolling(10);
    await jest.advanceTimersByTimeAsync(10001);
    expect(d.updateDeviceData).toHaveBeenCalledTimes(2);
    expect(d.error).toHaveBeenCalledTimes(1);
    d.teardown();
  });
});
