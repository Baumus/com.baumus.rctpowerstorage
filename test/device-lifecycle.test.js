/* eslint-env jest */

'use strict';

jest.mock('homey', () => ({ Device: class {} }), { virtual: true });
const Device = require('../lib/rct-device');
const Connection = require('../lib/rctjavalib/connection');

function device() {
  return Object.assign(new Device(), {
    getStoreValue: () => 'fixture',
    getSetting: () => 1,
    log: jest.fn(),
    setAvailable: jest.fn(),
    setUnavailable: jest.fn(),
    updateDeviceData: jest.fn(async () => {}),
  });
}

describe('pooled device lifecycle', function() {
  let conn;
  beforeEach(function() {
    jest.useFakeTimers();
    conn = { connect: jest.fn(), close: jest.fn(), cancelModeRequests: jest.fn() };
    jest.spyOn(Connection, 'getPooledConnection').mockReturnValue(conn);
  });

  afterEach(function() {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  test('uninit without deletion; double teardown leaves the sibling polling', async function() {
    const a = device();
    const b = device();
    await a.onInit();
    await b.onInit();
    await a.onUninit();
    await a.onDeleted();
    await a.onUninit();
    jest.advanceTimersByTime(10000);
    expect(a.updateDeviceData).toHaveBeenCalledTimes(1);
    expect(b.updateDeviceData).toHaveBeenCalledTimes(2);
    expect(b.conn).toBe(conn);
    expect(conn.close).not.toHaveBeenCalled();
    expect(conn.cancelModeRequests).not.toHaveBeenCalled();
    await a.onInit();
    expect(jest.getTimerCount()).toBe(2);
    await b.onDeleted();
    await a.onUninit();
    expect(jest.getTimerCount()).toBe(0);
  });

  test('late failure cannot detach a reused pool entry or restart a poller', async function() {
    const a = device();
    const first = Promise.withResolvers();
    conn.connect.mockReturnValueOnce(first.promise);
    const old = a.onInit();
    await a.onUninit();
    await a.onInit();
    first.reject(new Error('old socket'));
    await old;
    expect(a.conn).toBe(conn);
    expect(a.setUnavailable).not.toHaveBeenCalled();
    expect(a.updateDeviceData).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(1);
  });
});
