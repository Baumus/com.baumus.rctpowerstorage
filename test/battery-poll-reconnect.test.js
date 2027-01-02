/* eslint-env jest */

'use strict';

jest.mock('homey', () => ({ Device: class {} }), { virtual: true });
const Battery = require('../drivers/rct-power-storage-dc/device');
const Connection = require('../lib/rctjavalib/connection');

test('failed power poll does not retire the replacement stream used by a queued peer', async function() {
  jest.useFakeTimers();
  try {
    const conn = new Connection('offline.invalid', 1, 0);
    conn.connect = async () => {
      conn.conn = { destroy: jest.fn(), end: jest.fn() };
    };
    await conn.connect();
    conn.send = jest.fn(async () => {});
    const device = Object.assign(new Battery(), {
      conn,
      log: jest.fn(),
      ensureConnection: async () => true,
      setUnavailable: jest.fn(),
    });
    const polling = device.updateDeviceData();
    await jest.advanceTimersByTimeAsync(4665);
    const queued = conn._enqueueRequest(async () => {
      await conn.connect();
      return conn.conn;
    });
    await jest.advanceTimersByTimeAsync(20000);
    await polling;
    const replacement = await queued;
    expect(device.setUnavailable).toHaveBeenCalledTimes(1);
    expect(device.powerSample).toBeNull();
    expect(replacement.destroy).not.toHaveBeenCalled();
    expect(conn.conn).toBe(replacement);
  } finally {
    jest.useRealTimers();
  }
});

jest.mock('../lib/tower-display', () => async () => ({ count: 1, capacities: [10], percent: 60 }));

function makeBattery(queryFloat32) {
  return Object.assign(new Battery(), {
    conn: {
      queryFloat32, query: jest.fn(), cache: { entries: new Map() }, conn: {},
    },
    homey: { flow: { getDeviceTriggerCard: () => ({ trigger: jest.fn() }) } },
    ensureConnection: async () => true,
    powerSample: { watts: 99 },
    log: jest.fn(),
    setCapabilityValue: jest.fn(),
    setCapMeasureBattery: jest.fn(),
    setCapSOCStrategy: jest.fn(),
    setCapSolarPower: jest.fn(),
    setAvailable: jest.fn(),
    setUnavailable: jest.fn(),
    handleConnectionError: jest.fn(),
  });
}

test('repeated receive timeouts invalidate power until a fresh complete poll', async function() {
  const timeout = Object.assign(new Error('timeout'), { code: 'RCT_RX_TIMEOUT' });
  const read = jest.fn().mockRejectedValueOnce(timeout).mockRejectedValueOnce(timeout);
  const device = makeBattery(read);
  for (let i = 1; i <= 2; i++) {
    await device.updateDeviceData();
    expect(device.powerSample).toBeNull();
    expect(device.setUnavailable).toHaveBeenCalledTimes(i);
    expect(device.setAvailable).not.toHaveBeenCalled();
    expect(device.handleConnectionError).not.toHaveBeenCalled();
  }
  const ts = Date.now() - 10;
  read.mockImplementationOnce(async ({ id }) => {
    device.conn.cache.entries.set(id, { ts, dg: { id, float32: () => -400 } });
    return -400;
  }).mockResolvedValue(0);
  await device.updateDeviceData();
  expect(device.powerSample).toMatchObject({ watts: 400, times: [ts] });
  expect(device.setAvailable).toHaveBeenCalledTimes(1);
});

test('other failures still go through normal connection cleanup', async function() {
  const error = Object.assign(new Error('reset'), { code: 'ECONNRESET' });
  const device = makeBattery(jest.fn().mockRejectedValue(error));
  await device.updateDeviceData();
  expect(device.powerSample).toBeNull();
  expect(device.handleConnectionError).toHaveBeenCalledWith(error);
  expect(device.setAvailable).not.toHaveBeenCalled();
});
