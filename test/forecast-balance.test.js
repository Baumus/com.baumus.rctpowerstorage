'use strict';

/* eslint-env jest */
const { forecastHouseSignalsPerInterval } = require('../drivers/energy-optimizer/optimizer-core');
const { collectCurrentData } = require('../drivers/energy-optimizer/services/data-collection');

const berlin = { latitude: 52.52, longitude: 13.405 };

function forecast(history, startsAt = '2025-12-21T11:00:00Z', geolocation = berlin) {
  return forecastHouseSignalsPerInterval([{ intervalOfDay: 48, startsAt }], history, 0.25, {
    enableSunriseBias: true,
    geolocation,
  });
}

function measured(grid, pv, battery) {
  return {
    consumptionHistory: { 48: grid },
    productionHistory: { 48: pv },
    batteryHistory: { 48: battery },
  };
}

test.each([
  ['idle', 500, 0, 0],
  ['charging', 700, 0, 200],
  ['discharging', 300, 0, -200],
  ['export', -50, 550, 0],
])('%s: measured 500 W load, forecast 600 W PV', (label, grid, pv, battery) => {
  const result = forecast(measured([grid], [pv], [battery]));
  expect(result.houseLoadKWh[0]).toBeCloseTo(0.125);
  expect(result.solarKWh[0]).toBeCloseTo(0.15);
  expect(result.importDemandKWh[0]).toBe(0);
  expect(result.solarSurplusKWh[0]).toBeCloseTo(0.025, 8);
});

test('missing history retains the 3 kW default independently of PV bias', function missingHistory() {
  expect(forecast({}).houseLoadKWh).toEqual([0.75]);
});

test('winter sunset blocks the floor but preserves measured PV', function sunset() {
  const history = measured([400], [100], [0]);
  expect(forecast(history, '2025-12-21T14:30:00Z').solarKWh).toEqual([0.15]);
  expect(forecast(history, '2025-12-21T14:55:00Z').solarKWh).toEqual([0.025]);
});

test('missing readings cannot be paired across samples', function missing() {
  const history = measured([800, null, 300], [null, 900, 0], [0, 0, -200]);
  expect(forecast(history).houseLoadKWh).toEqual([0.125]);
});

test.each(['03:00', '07:00', '15:00', '22:00'])('no synthetic winter PV at %s UTC', (time) => {
  const date = `2025-12-21T${time}:00Z`;
  expect(forecast({}, date).solarKWh).toEqual([0]);
  expect(forecast({}, date, null).solarKWh).toEqual([0]);
});

test('rejects mismatched sample counts rather than combining independent means', function sampleCounts() {
  expect(forecast(measured([100, 500], [200], [0])).houseLoadKWh).toEqual([0.75]);
});

test('only simultaneous readings form load; missing values are not measured zeros', async function samePoll() {
  const readings = {};
  const host = {
    productionHistory: {},
    consumptionHistory: {},
    batteryHistory: {},
    houseLoadHistory: {},
    getCapabilityValue: () => true,
    getSettingOrDefault: () => 3,
    getSetting: (id) => id,
    getDeviceById: (id) => ({
      powerSample: {
        watts: readings[id],
        interval: 20000,
        times: Array(id === 'solar-panel' ? 2 : 1).fill(Date.now() - 10),
      },
      hasCapability: () => true,
      getCapabilityValue: () => readings[id],
    }),
    getCapabilitySafe: (device) => device.getCapabilityValue(),
    trackBatteryCharging: jest.fn(),
    saveHistoricalData: jest.fn(),
  };
  for (const [grid, solar, battery] of [[900, null, 0], [null, 800, 0], [800, 0, null], [300, 0, -200], [700, 0, 200]]) {
    readings['grid-meter'] = grid;
    readings['solar-panel'] = solar;
    readings['rct-power-storage-dc'] = battery;
    await collectCurrentData(host);
  }
  expect(Object.values(host.houseLoadHistory)).toEqual([[500, 500]]);
  const intervalOfDay = Number(Object.keys(host.houseLoadHistory)[0]);
  const result = forecastHouseSignalsPerInterval([{ intervalOfDay }], host);
  expect(result.houseLoadKWh).toEqual([0.125]);
});
