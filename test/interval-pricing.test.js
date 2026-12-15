/* eslint-env jest */

'use strict';

const { trackBatteryCharging } = require('../drivers/energy-optimizer/services/battery-tracking');
const { calculateBatteryEnergyCost, createChargeEntry } = require('../drivers/energy-optimizer/battery-cost-core');

const { summarizeSavingsHistory, rebuildSavingsHistoryFromChargeLog } = require('../drivers/energy-optimizer/services/savings-history');

const start = '2026-01-15T18:00:00+01:00';

function makeHost(time = start, prices = [0.12, 0.40], inventory = []) {
  const values = { measure_battery: 60 };
  const host = {
    priceCache: prices.map((total, index) => ({
      startsAt: new Date(Date.parse(time) + index * 900000).toISOString(),
      total,
    })),
    batteryChargeLog: inventory,
    savingsHistory: {},
    lastMeterReading: { timestamp: new Date(time), battery: 0, batteryDischarged: 0 },
    getSetting: (key) => (key === 'battery_device_id' ? 'battery' : ''),
    getDeviceById: () => ({}),
    getCapabilitySafe: (_, key) => values[key],
    queueStoreValue: jest.fn(),
    error: (_, error) => {
      throw error;
    },
  };
  host.read = async (minutes, charged, discharged) => {
    jest.setSystemTime(Date.parse(time) + minutes * 60000);
    values['meter_power.charged'] = charged;
    values['meter_power.discharged'] = discharged;
    await trackBatteryCharging(host, 0);
  };
  return host;
}

describe('interval pricing', function() {
  beforeEach(function() {
    jest.useFakeTimers();
  });
  afterEach(function() {
    jest.useRealTimers();
  });

  test('PV meter deltas use the opening tariff across changes', async function() {
    const host = makeHost(start, [0.2, 0.2, 0.2]);
    let solar = 0;
    host.getSetting = (key) => (['battery_device_id', 'solar_device_id'].includes(key) ? key : '');
    host.getDeviceById = () => ({ hasCapability: () => true, getCapabilityValue: () => solar });
    host.solarTariffEurPerKWh = 0;
    await host.read(0, 0, 0);
    solar = 1;
    host.solarTariffEurPerKWh = 0.12;
    await host.read(15, 1, 0);
    solar = 2;
    await host.read(30, 2, 0);
    expect(host.batteryChargeLog.map((entry) => entry.solarPrice)).toEqual([0, 0.12]);
    expect(calculateBatteryEnergyCost(host.batteryChargeLog).totalCost).toBeCloseTo(0.12);
  });

  test('18:00–18:15 charge costs €0.18 and feeds the next discharge', async function() {
    const host = makeHost();
    await host.read(15, 1.5, 0);
    expect(calculateBatteryEnergyCost(host.batteryChargeLog).totalCost).toBeCloseTo(0.18);
    await host.read(30, 1.5, 1);
    expect(host.savingsHistory['2026-01-15'].realizedSavingsEur).toBeCloseTo(0.28);
    expect(calculateBatteryEnergyCost(host.batteryChargeLog).totalCost).toBeCloseTo(0.06);
  });

  test('18:00–18:15 discharge avoids €0.18, not €0.60', async function() {
    const host = makeHost(start, [0.12, 0.40], [createChargeEntry({ chargedKWh: 2, gridPrice: 0 })]);
    await host.read(15, 0, 1.5);
    expect(host.savingsHistory['2026-01-15'].realizedSavingsEur).toBeCloseTo(0.18);
  });

  test('two slots retain 0.03 kWh and €0.012 before display rounding', async function() {
    const host = makeHost(start, [0.4, 0.4], [createChargeEntry({ chargedKWh: 2, gridPrice: 0 })]);
    await host.read(30, 0, 0.03);
    const day = host.savingsHistory['2026-01-15'];
    expect(day).toMatchObject({
      dischargedKWh: expect.closeTo(0.03, 10),
      realizedSavingsEur: expect.closeTo(0.012, 10),
    });
    expect(summarizeSavingsHistory(host.savingsHistory).lifetimeEur).toBe(0.01);
    expect(rebuildSavingsHistoryFromChargeLog(host.batteryChargeLog)).toEqual(host.savingsHistory);
  });

  test('legacy totals retain small increments across repeated store reloads', async function() {
    const host = makeHost(start, [0.4], [createChargeEntry({ chargedKWh: 2, gridPrice: 0 })]);
    const dayKey = '2026-01-15';
    host.savingsHistory[dayKey] = {
      dayKey, dischargedKWh: 1, realizedSavingsEur: 0.12, eventCount: 1,
    };
    for (let i = 1; i <= 10; i++) {
      await host.read(i, 0, i * 0.003);
      const store = JSON.parse(JSON.stringify(Object.fromEntries(host.queueStoreValue.mock.calls)));
      host.queueStoreValue.mockClear();
      host.savingsHistory = store.savings_history;
      host.batteryChargeLog = store.battery_charge_log;
    }
    expect(host.savingsHistory[dayKey]).toMatchObject({
      dischargedKWh: expect.closeTo(1.03, 10),
      realizedSavingsEur: expect.closeTo(0.132, 10),
      eventCount: 11,
    });
    expect(summarizeSavingsHistory(host.savingsHistory).lifetimeEur).toBe(0.13);
  });

  test('Berlin midnight separates fractional totals without netting losses', async function() {
    const host = makeHost('2026-01-15T23:45:00+01:00', [0.4, 0.4, -0.4], [createChargeEntry({ chargedKWh: 2, gridPrice: 0 })]);
    await host.read(45, 0, 0.045);
    const first = host.savingsHistory['2026-01-15'];
    const second = host.savingsHistory['2026-01-16'];
    expect(first.dischargedKWh).toBeCloseTo(0.015, 10);
    expect(second.dischargedKWh).toBeCloseTo(0.03, 10);
    expect(first.realizedSavingsEur).toBeCloseTo(0.006, 10);
    expect(second.realizedSavingsEur).toBeCloseTo(0.006, 10);
    expect(summarizeSavingsHistory(host.savingsHistory).currentMonthEur).toBe(0.01);
  });

  test('delayed discharge splits Berlin days by elapsed time', async function() {
    const host = makeHost('2026-01-15T23:45:00+01:00', [0.12, 0.40], [createChargeEntry({ chargedKWh: 4, gridPrice: 0.02 })]);
    await host.read(20, 0, 2);
    expect(host.savingsHistory['2026-01-15']).toMatchObject({ dischargedKWh: 1.5, realizedSavingsEur: 0.15 });
    expect(host.savingsHistory['2026-01-16']).toMatchObject({ dischargedKWh: 0.5, realizedSavingsEur: 0.19 });
  });

  test('DST 2026-03-29T01:45:00+01:00 retains zero and negative prices', async function() {
    const time = '2026-03-29T01:45:00+01:00';
    const host = makeHost(time, [0, -0.2, 0.3]);
    await host.read(30, 2, 0);
    expect(host.batteryChargeLog.map((entry) => entry.gridPrice)).toEqual([0, -0.2]);
    await host.read(45, 2, 1);
    expect(calculateBatteryEnergyCost(host.batteryChargeLog).totalCost).toBeCloseTo(-0.1);
    expect(host.savingsHistory[time.slice(0, 10)].realizedSavingsEur).toBeCloseTo(0.4);
  });

  test('DST 2026-10-25T02:45:00+02:00 retains zero and negative prices', async function() {
    const time = '2026-10-25T02:45:00+02:00';
    const host = makeHost(time, [0, -0.2, 0.3]);
    await host.read(30, 2, 0);
    expect(host.batteryChargeLog.map((entry) => entry.gridPrice)).toEqual([0, -0.2]);
    await host.read(45, 2, 1);
    expect(calculateBatteryEnergyCost(host.batteryChargeLog).totalCost).toBeCloseTo(-0.1);
    expect(host.savingsHistory[time.slice(0, 10)].realizedSavingsEur).toBeCloseTo(0.4);
  });

  test('a tariff gap cannot make grid inventory free or create savings', async function() {
    const host = makeHost(start, [0.12, null, 0.4]);
    await host.read(30, 2, 0);
    expect(host.batteryChargeLog.map((entry) => entry.gridPrice)).toEqual([0.12, null]);
    expect(calculateBatteryEnergyCost(host.batteryChargeLog)).toBeNull();
    await host.read(45, 2, 1);
    expect(host.batteryChargeLog[2].avgBatteryPrice).toBeNull();
    expect(host.savingsHistory['2026-01-15'].realizedSavingsEur).toBe(0);
  });

  test('retain elapsed tariff after the current projection advances', async function() {
    const host = makeHost();
    host.lastMeterReading = null;
    await host.read(0, 0, 0);
    host.priceCache = host.priceCache.slice(1);
    await host.read(15, 1.5, 0);
    expect(calculateBatteryEnergyCost(host.batteryChargeLog).totalCost).toBeCloseTo(0.18);
  });

  test('missing discharge tariff is distinct from a zero tariff', async function() {
    const host = makeHost(start, [], [createChargeEntry({ chargedKWh: 2, gridPrice: -0.1 })]);
    await host.read(15, 0, 1);
    expect(host.batteryChargeLog[1].gridPrice).toBeNull();
    expect(host.savingsHistory['2026-01-15'].realizedSavingsEur).toBe(0);
  });
});
