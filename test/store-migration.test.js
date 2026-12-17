/* eslint-env jest */

'use strict';

jest.mock('homey', () => ({ Device: class {} }), { virtual: true });
const Battery = require('../drivers/rct-power-storage-dc/device');
const messages = require('../drivers/rct-power-storage-dc/migration-messages.json');
const Connection = require('../lib/rctjavalib/connection');
const manifest = require('../app.json');

function hub(language = 'de') {
  return {
    settings: new Map(),
    i18n: { getLanguage: () => language },
    notifications: { createNotification: jest.fn().mockResolvedValue(undefined) },
  };
}

function fixture(homey = hub(), store = {}, type = 'solarpanel') {
  const settings = { DeviceIP: 'rct.local', DevicePort: '9911' };
  const caps = { soc_strategy: 'original' };
  return Object.assign(new Battery(), {
    homey,
    store,
    settings,
    caps,
    type,
    log: jest.fn(),
    error: jest.fn(),
    setUnavailable: jest.fn(),
    getClass() {
      return this.type;
    },
    async setClass(next) {
      this.type = next;
    },
    getSetting: (k) => settings[k],
    getStoreValue: (k) => store[k],
    setStoreValue: jest.fn(async (k, v) => {
      store[k] = v;
    }),
    hasCapability: (k) => k in caps,
    addCapability: jest.fn(async (k) => {
      caps[k] = null;
    }),
    getCapabilityValue: (k) => caps[k],
    setCapabilityValue: async (k, v) => {
      if (!(k in caps)) throw new Error('Missing capability');
      caps[k] = v;
    },
    startPolling: jest.fn(),
  });
}

function preparePool() {
  jest.spyOn(Connection, 'getPooledConnection').mockReturnValue({
    connect: jest.fn().mockRejectedValue(new Error('offline')),
  });
}
function restorePool() {
  jest.restoreAllMocks();
}

describe('Store migration', function() {
  beforeEach(preparePool);
  afterEach(restorePool);

  test('2.1.9 settings migrate before offline connection; restart preserves energy', async function() {
    const d = fixture();
    d.caps.meter_power = 120;
    await d.onInit();
    expect(Connection.getPooledConnection).toHaveBeenCalledWith('rct.local', '9911', 5000);
    expect(d.type).toBe('battery');
    expect(d.caps).toEqual({
      soc_strategy: 'original', meter_power: 120, 'meter_power.charged': 0, 'meter_power.discharged': 0,
    });
    d.caps['meter_power.charged'] = 35;
    await d.onInit();
    await d.onInit();
    expect(d.caps['meter_power.charged']).toBe(35);
    expect(d.addCapability).toHaveBeenCalledTimes(2);
    expect(d.homey.notifications.createNotification).toHaveBeenCalledTimes(1);
  });

  test('new or upgraded device keeps its store and receives no notice', async function() {
    const d = fixture(hub(), { address: 'new.local', port: 8899 }, 'battery');
    await d.onInit();
    expect(d.setStoreValue).not.toHaveBeenCalled();
    expect(d.homey.notifications.createNotification).not.toHaveBeenCalled();
    expect(Connection.getPooledConnection).toHaveBeenCalledWith('new.local', 8899, 5000);
  });

  test('migration resumes after class change and interrupted capability addition', async function() {
    const d = fixture();
    d.addCapability.mockRejectedValueOnce(new Error('interrupted'));
    await expect(d.onInit()).rejects.toThrow('interrupted');
    expect(d.startPolling).not.toHaveBeenCalled();
    await d.onInit();
    expect(d.homey.notifications.createNotification).toHaveBeenCalledTimes(1);
  });

  test('concurrent migrations share one notice, including subsequent devices', async function() {
    const h = hub();
    await Promise.all([fixture(h).onInit(), fixture(h).onInit()]);
    await fixture(h).onInit();
    expect(h.notifications.createNotification).toHaveBeenCalledTimes(1);
  });

  test('failed delivery retries on restart without blocking polling', async function() {
    const d = fixture();
    const send = d.homey.notifications.createNotification;
    send.mockRejectedValueOnce(new Error('unavailable'));
    await d.onInit();
    expect(d.startPolling).toHaveBeenCalled();
    await d.onInit();
    await d.onInit();
    expect(send).toHaveBeenCalledTimes(2);
  });

  test('interruption between endpoint writes is recoverable', async function() {
    const d = fixture();
    d.setStoreValue.mockImplementationOnce(async (k, v) => {
      d.store[k] = v;
    }).mockImplementationOnce(async (k, v) => {
      d.store[k] = v;
      await d.onUninit();
    });
    await d.onInit();
    expect(d.store.address).toBe('rct.local');
    expect(d.store.port).toBeUndefined();
    expect(Connection.getPooledConnection).not.toHaveBeenCalled();
    await d.onInit();
    expect(d.store.port).toBe('9911');
    expect(d.homey.notifications.createNotification).toHaveBeenCalledTimes(1);
  });

  test('do not mix a different stored address with a legacy port', async function() {
    const d = fixture(hub(), { address: 'other.local' });
    await expect(d.onInit()).rejects.toThrow('port');
    expect(Connection.getPooledConnection).not.toHaveBeenCalled();
  });
});

test.each(['', 'abc', '0', '65536'])('invalid legacy port %s cannot reach pool', async (port) => {
  preparePool();
  try {
    const d = fixture();
    d.settings.DevicePort = port;
    await expect(d.onInit()).rejects.toThrow('port');
    expect(Connection.getPooledConnection).not.toHaveBeenCalled();
  } finally {
    restorePool();
  }
});

const titles = manifest.drivers.find((d) => d.id === 'rct-power-storage-dc').capabilitiesOptions;
test.each([...Object.keys(titles.measure_power.title), 'unknown'])('Timeline language %s', async (lang) => {
  preparePool();
  try {
    const d = fixture(hub(lang));
    await d.onInit();
    const key = lang === 'unknown' ? 'en' : lang;
    expect(messages[key]).toContain(titles.battery_power.title[key]);
    expect(messages[key]).toContain(titles.measure_power.title[key]);
    expect(d.homey.notifications.createNotification).toHaveBeenCalledWith({ excerpt: messages[key] });
  } finally {
    restorePool();
  }
});
