/* eslint-env jest */

'use strict';

const lpSolver = require('../lib/javascript-lp-solver/src/main');
const { optimizeStrategyWithLp } = require('../drivers/energy-optimizer/optimizer-core');
const { windowFor } = require('../drivers/energy-optimizer/services/slot-delivery');

test('LP caps remaining five minutes at 1.2 kW and excludes an attempted slot', function() {
  const intervals = [0.1, 0.4].map((total, index) => ({
    total, index, intervalOfDay: index, startsAt: new Date(index * 900000).toISOString(),
  }));
  function plan(gridBlockedUntil) {
    return optimizeStrategyWithLp(intervals, {
      batteryCapacity: 10,
      currentSoc: 0.2,
      targetSoc: 0.9,
      minEnergyKWh: 2,
      chargePowerKW: 6,
      intervalHours: 0.25,
      efficiencyLoss: 0,
      gridLimitW: 1200,
      planningTime: 600000,
      gridBlockedUntil,
    }, {
      consumptionHistory: [[600], [4000]], productionHistory: {}, batteryHistory: {},
    }, { lpSolver });
  }
  expect(plan(0).chargeIntervals[0].plannedGridEnergyKWh).toBeCloseTo(0.1, 8);
  expect(plan(0).economics.baselineCost).toBeCloseTo(0.405, 8);
  expect(plan(900000).chargeIntervals.some((slot) => slot.index === 0)).toBe(false);
});

test('reject invalid units, expired slots and sub-millisecond windows', function() {
  expect(windowFor(0, 0, 0.1, 6000)).toBe(60000);
  expect(windowFor(0, 880000, 0.1, 6000)).toBe(900000);
  [0, -1, 6001, Infinity, NaN].forEach((w) => expect(windowFor(0, 0, 0.1, w)).toBeNull());
  [0, -1, 1e-10, null, NaN].forEach((kWh) => expect(windowFor(0, 0, kWh, 500)).toBeNull());
  expect(windowFor(0, 900000, 1, 500)).toBeNull();
});
