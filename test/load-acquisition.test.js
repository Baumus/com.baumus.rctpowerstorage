'use strict';

/* eslint-env jest */
jest.mock('homey', () => ({ Device: class {} }), { virtual: true });

const Grid = require('../drivers/grid-meter/device');
const Solar = require('../drivers/solar-panel/device');
const Battery = require('../drivers/rct-power-storage-dc/device');
const { Identifier } = require('../lib/rctjavalib/datagram');
const Cache = require('../lib/rctjavalib/cache');
const { collectCurrentData } = require('../drivers/energy-optimizer/services/data-collection');

jest.useFakeTimers();
const start = Date.UTC(2026, 0, 1, 12);

function source(Driver, register, watts, interval) {
  const values = {};
  const cache = new Cache(5000);
  return Object.assign(new Driver(), {
    homey: { flow: { getDeviceTriggerCard: () => ({ trigger: jest.fn() }) } },
    triggerSOCHasChanged: jest.fn(),
    log: jest.fn(),
    setAvailable: jest.fn(),
    setUnavailable: jest.fn(),
    ensureConnection: async () => true,
    powerInterval: interval * 1000,
    hasCapability: () => true,
    getCapabilityValue: (key) => values[key],
    setCapabilityValue: jest.fn(async (key, value) => {
      values[key] = value;
    }),
    conn: {
      cache,
      close: jest.fn(),
      query: async (reg) => (reg === Identifier.BATTERY_SYSTEM_TOWER_COUNT ? 1 : 0),
      queryFloat32: async ({ id }) => {
        if (id === Identifier.BATTERY_TOWER_1_CAPACITY_AH.id) return 50;
        if (id === Identifier.BATTERY_TOWER_1_VOLTAGE.id) return 200;
        if (id === Identifier.BATTERY_TOWER_1_SOC.id) return 0.5;
        if (!cache.get(id)[1]) cache.put({ id, float32: () => (id === register.id ? watts : 0) });
        return cache.entries.get(id).dg.float32();
      },
    },
  });
}

async function fixture(raw = 0, grid = 500, pv = 1000) {
  jest.setSystemTime(start);
  const devices = {
    'grid-meter': source(Grid, Identifier.TOTAL_GRID_POWER_W, grid, 60),
    'solar-panel': source(Solar, Identifier.SOLAR_GEN_A_POWER_W, pv, 60),
    'rct-power-storage-dc': source(Battery, Identifier.BATTERY_POWER_W, raw, 20),
  };
  const host = {
    productionHistory: {},
    consumptionHistory: {},
    batteryHistory: {},
    houseLoadHistory: {},
    getCapabilityValue: () => true,
    getSettingOrDefault: () => 3,
    getSetting: (id) => id,
    getDeviceById: (id) => devices[id],
    getCapabilitySafe: (device, key) => device.getCapabilityValue(key),
    trackBatteryCharging: jest.fn(),
    saveHistoricalData: jest.fn(),
  };
  const poll = () => Promise.all(Object.values(devices).map((device) => device.updateDeviceData()));
  await poll();
  return {
    devices, host, poll, solar: devices['solar-panel'], battery: devices['rct-power-storage-dc'],
  };
}

test.each([[-200, 700, 200, 'charge'], [200, 300, -200, 'discharge']])(
  'RCT %i W through battery driver and Homey to household load',
  async (raw, grid, power, mode) => {
    const { host, battery } = await fixture(raw, grid, 0);
    expect(battery.getCapabilityValue('battery_power')).toBe(raw);
    expect(battery.getCapabilityValue('measure_power')).toBe(power);
    expect(battery.getCapabilityValue('battery_modus')).toBe(mode);
    await collectCurrentData(host);
    expect(Object.values(host.houseLoadHistory)).toEqual([[500]]);
  },
);

// Synthetic register values exercise the driver, not the physical inverter's sign convention.
test.each([
  [-1000, 1000, 2.25, 3],
  [1000, -1000, 2, 3.25],
])(
  'RCT %i W maps to Homey %i W and increments only the matching energy meter',
  async (raw, power, charged, discharged) => {
    const { battery } = await fixture(raw);
    await battery.setCapabilityValue('meter_power.charged', 2);
    await battery.setCapabilityValue('meter_power.discharged', 3);

    // Two samples at a steady 1 kW, 15 minutes apart, represent 0.25 kWh.
    jest.setSystemTime(start + 15 * 60 * 1000);
    await battery.updateDeviceData();

    expect(battery.setAvailable).toHaveBeenCalledTimes(2);
    expect(battery.getCapabilityValue('battery_power')).toBe(raw);
    expect(battery.getCapabilityValue('measure_power')).toBe(power);
    expect(battery.getCapabilityValue('meter_power.charged')).toBe(charged);
    expect(battery.getCapabilityValue('meter_power.discharged')).toBe(discharged);
  },
);

test('lost PV connection leaves numeric 1000 W alongside fresh 500 W import and idle battery', async function lost() {
  const { host, solar, poll } = await fixture();
  solar.ensureConnection = async () => false;
  jest.setSystemTime(start + 10000);
  await poll();
  expect(solar.getCapabilityValue('measure_power')).toBe(1000);
  await collectCurrentData(host);
  expect(host.houseLoadHistory).toEqual({});
});

test.each(['grid-meter', 'solar-panel', 'rct-power-storage-dc'])('failed query: %s', async (name) => {
  const { devices, host } = await fixture();
  devices[name].conn.queryFloat32 = jest.fn().mockRejectedValue(new Error('offline'));
  await devices[name].updateDeviceData();
  await collectCurrentData(host);
  expect(host.houseLoadHistory).toEqual({});
});

test.each([undefined, NaN, start + 1, start - 60001, start - 20001])('bad or skewed PV acquisition %s', async (ts) => {
  const { solar, host } = await fixture();
  solar.conn.cache.entries.get(Identifier.SOLAR_GEN_A_POWER_W.id).ts = ts;
  solar.conn.cache.get = () => [null, true];
  await solar.updateDeviceData();
  await collectCurrentData(host);
  expect(host.houseLoadHistory).toEqual({});
});

test('expired battery invalidates even a perfectly aligned old set', async function expired() {
  const { host } = await fixture();
  jest.setSystemTime(start + 20001);
  await collectCurrentData(host);
  expect(host.houseLoadHistory).toEqual({});
});

test('cached repeats do not count, unchanged new acquisitions do', async function repeats() {
  const { host, solar, poll } = await fixture();
  await collectCurrentData(host);
  jest.setSystemTime(start + 3000);
  await poll();
  await collectCurrentData(host);
  jest.setSystemTime(start + 60000);
  await poll();
  await collectCurrentData(host);
  expect(solar.setCapabilityValue.mock.calls.filter(([key]) => key === 'measure_power')).toHaveLength(1);
  expect(Object.values(host.houseLoadHistory)).toEqual([[1500, 1500]]);
});

test('one battery cycle of skew is accepted', async function boundary() {
  const { host, battery } = await fixture();
  jest.setSystemTime(start + 20000);
  await battery.updateDeviceData();
  await collectCurrentData(host);
  expect(Object.values(host.houseLoadHistory)).toEqual([[1500]]);
});

test('missing provenance and mismatched capability cannot create a balance', async function provenance() {
  const { host, solar } = await fixture();
  solar.powerSample = null;
  await collectCurrentData(host);
  await solar.updateDeviceData();
  await solar.setCapabilityValue('measure_power', 999);
  await collectCurrentData(host);
  expect(host.houseLoadHistory).toEqual({});
});

test('only configured sources are required', async function optional() {
  const { host } = await fixture();
  host.getSetting = (key) => (key === 'grid_device_id' ? key : '');
  await collectCurrentData(host);
  expect(Object.values(host.houseLoadHistory)).toEqual([[500]]);
});

test('incomplete dual tower data clears stale SoC without a false reading, then recovers', async function() {
  const { battery, poll } = await fixture();
  expect(battery.getCapabilityValue('measure_battery')).toBe(50);
  battery.homey.__ = (key) => key;
  battery.setAvailable.mockClear();
  battery.triggerSOCHasChanged.mockClear();
  const read = battery.conn.queryFloat32;
  let missing = true;
  battery.conn.query = async (reg) => (reg === Identifier.BATTERY_SYSTEM_TOWER_COUNT ? 2 : 0);
  battery.conn.queryFloat32 = async (reg) => {
    if (reg === Identifier.BATTERY_TOWER_2_CAPACITY_AH) return 50;
    if (reg === Identifier.BATTERY_TOWER_2_VOLTAGE) return 200;
    if (reg === Identifier.BATTERY_TOWER_2_SOC) return missing ? null : 0;
    return read(reg);
  };
  await poll();
  expect(battery.setUnavailable).toHaveBeenCalledWith('status.tower_incomplete');
  expect(battery.setAvailable).not.toHaveBeenCalled();
  expect(battery.getCapabilityValue('measure_battery')).toBeNull();
  expect(battery.triggerSOCHasChanged).not.toHaveBeenCalled();
  missing = false;
  await poll();
  expect(battery.getCapabilityValue('measure_battery')).toBe(25);
  expect(battery.setAvailable).toHaveBeenCalledTimes(1);
  expect(battery.triggerSOCHasChanged).toHaveBeenCalledWith(25);
});
