/* eslint-env jest */

'use strict';

const solver = require('../lib/javascript-lp-solver/src/main');
const { optimizeStrategyWithLp } = require('../drivers/energy-optimizer/optimizer-core');
const { decideBatteryMode, BATTERY_MODE } = require('../drivers/energy-optimizer/strategy-execution-core');

const startsAt = '2026-01-01T00:00:00Z';
const loadKWh = 1;
const capacity = 10;

// Characterize #18, not a contract to retain after enforcing exclusive actions.
test.each([
  [-0.20, 0.04, 0],
  [-0.20, 0.04, 0.06],
  [-0.20, 0.04, 0.50],
  [-0.05, 0.10, 0.06],
])('full battery: conflicting LP actions at %p EUR/kWh, loss %p, legacy margin %p', function(total, loss, margin) {
  const priceCache = [{
    total, startsAt, index: 0, intervalOfDay: 0,
  }];
  const strategy = optimizeStrategyWithLp(priceCache, {
    batteryCapacity: capacity,
    currentSoc: 1,
    targetSoc: 1,
    minEnergyKWh: 2,
    chargePowerKW: 4,
    intervalHours: 0.25,
    efficiencyLoss: loss,
    minProfitEurPerKWh: margin,
  }, {
    houseLoadHistory: [[4000]],
    productionHistory: [[0]],
    batteryHistory: {},
  }, { lpSolver: solver });

  expect(strategy.chargeIntervals).toMatchObject([{ startsAt, plannedSolarEnergyKWh: 0 }]);
  expect(strategy.dischargeIntervals).toMatchObject([{ startsAt }]);
  const charge = strategy.chargeIntervals[0].plannedGridEnergyKWh;
  const discharge = strategy.dischargeIntervals[0].demandKWh;
  const eta = 1 - loss;
  expect(charge).toBeCloseTo(1, 6);
  expect(discharge).toBeCloseTo(eta * eta, 6);
  const terminal = capacity + eta * charge - discharge / eta;
  expect(terminal).toBeCloseTo(capacity, 6);
  expect(strategy.economics.terminalEnergyKWh).toBeCloseTo(terminal, 6);

  const imported = loadKWh + charge - discharge;
  expect(strategy.economics.baselineCost).toBeCloseTo(loadKWh * total, 6);
  expect(strategy.economics.optimizedCost).toBeCloseTo(imported * total, 6);
  expect(strategy.economics.equalInventorySavings).toBeCloseTo((loadKWh - imported) * total, 6);

  const decision = decideBatteryMode({
    now: new Date(startsAt),
    priceCache,
    strategy,
    gridPower: 4000,
    solarProductionW: 0,
    currentSocPercent: 100,
    targetSocPercent: 100,
    minSocThresholdPercent: 20,
  });
  expect(decision).toMatchObject({ intervalIndex: 0, mode: BATTERY_MODE.NORMAL, handback: true });
  expect(decision.plannedGridEnergyKWh).toBeUndefined();
  // Without grid charging or PV, even zero discharge cannot import more than the load.
  expect(imported).toBeGreaterThan(loadKWh);
  expect(strategy.economics.optimizedCost).toBeLessThan(loadKWh * total);
});
