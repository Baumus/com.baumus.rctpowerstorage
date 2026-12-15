/* eslint-env jest */

'use strict';

const solver = require('../lib/javascript-lp-solver/src/main');
const { optimizeStrategyWithLp } = require('../drivers/energy-optimizer/optimizer-core');
const { decideBatteryMode, BATTERY_MODE } = require('../drivers/energy-optimizer/strategy-execution-core');

const worker = require('../drivers/energy-optimizer/plan-worker');

const startsAt = '2026-01-01T00:00:00Z';
const loadKWh = 1;
const capacity = 10;

function plan(prices, params = {}, options = {}, solar = []) {
  const slots = prices.map((total, index) => ({
    total,
    index,
    intervalOfDay: index,
    startsAt: new Date(Date.parse(startsAt) + 900000 * index).toISOString(),
  }));
  return optimizeStrategyWithLp(slots, {
    batteryCapacity: capacity,
    currentSoc: 1,
    targetSoc: 1,
    minEnergyKWh: 2,
    chargePowerKW: 4,
    intervalHours: 0.25,
    efficiencyLoss: 0.04,
    ...params,
  }, {
    houseLoadHistory: prices.map(() => [4000]),
    productionHistory: solar.map((watts) => [watts]),
  }, { lpSolver: solver, ...options });
}

test.each([
  [-0.20, 0.04, 0],
  [-0.20, 0.04, 0.06],
  [-0.20, 0.04, 0.50],
  [-0.05, 0.10, 0.06],
])('full battery: no loss cycling at %p EUR/kWh, loss %p, legacy margin %p', function(total, loss, margin) {
  const priceCache = [{
    total, startsAt, index: 0, intervalOfDay: 0,
  }];
  const strategy = plan([total], { efficiencyLoss: loss, minProfitEurPerKWh: margin });
  expect(strategy.chargeIntervals).toEqual([]);
  expect(strategy.dischargeIntervals).toEqual([]);
  expect(strategy.economics.terminalEnergyKWh).toBeCloseTo(capacity, 6);
  expect(strategy.economics.optimizedCost).toBeCloseTo(loadKWh * total, 6);
  expect(strategy.economics.equalInventorySavings).toBe(0);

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
  expect(decision).toMatchObject({ intervalIndex: 0, mode: BATTERY_MODE.CONSTANT });
  expect(decision.plannedGridEnergyKWh).toBeUndefined();
});

test('partial battery: retain profitable import only up to the ceiling', function() {
  const strategy = plan([-0.2], { currentSoc: 0.96 });
  expect(strategy.totalGridChargeKWh).toBeCloseTo(0.4 / 0.96, 6);
  expect(strategy.totalDischargeKWh).toBe(0);
  expect(strategy.economics.optimizedCost).toBeCloseTo(-0.2 * (1 + 0.4 / 0.96), 6);
  expect(strategy.economics.equalInventorySavings).toBeNull();
});

test('mixed prices and PV: respect terminal equality and price only grid flows', function() {
  const strategy = plan([0.3, -0.2, 0.1, 0.5], { currentSoc: 0.2 }, {
    matchInitialEnergy: true,
  }, [8000, 0, 0, 0]);
  expect(strategy.totalSolarChargeKWh).toBeGreaterThan(0);
  expect(strategy.totalGridChargeKWh).toBeCloseTo(1, 6);
  expect(strategy.economics.terminalEnergyKWh).toBeCloseTo(2, 6);
  expect(strategy.economics.optimizedCost).toBeCloseTo(-0.4 + (2 - 2 * 0.96 * 0.96) * 0.1, 6);
});

test('several conflicts: choose exclusive slots, never an overlapping incumbent', function() {
  const Solve = jest.fn((model) => solver.Solve(model));
  const strategy = plan([-0.05, -0.3, -0.2, 0.4], {}, { lpSolver: { Solve } });
  expect(Solve.mock.calls.length).toBeGreaterThan(1);
  expect(Solve.mock.calls.length).toBeLessThanOrEqual(8);
  expect(strategy.chargeIntervals.map((slot) => slot.index)).toContain(1);
  strategy.chargeIntervals.forEach(({ index }) => {
    expect(strategy.dischargeIntervals.map((slot) => slot.index)).not.toContain(index);
  });
});

test('cutoff after the conflicting root returns no plan', function() {
  const Solve = jest.fn((model) => solver.Solve(model));
  expect(plan([-0.2], {}, { lpSolver: { Solve }, maxSolves: 1 })).toBeNull();
  expect(Solve).toHaveBeenCalledTimes(1);
});

test('real worker sends only an exclusive result from the bundled solver', async function() {
  const strategy = await worker.optimizeStrategyWithLp([{ startsAt, total: -0.2, intervalOfDay: 0 }], {
    batteryCapacity: capacity, currentSoc: 1, targetSoc: 1, chargePowerKW: 4, efficiencyLoss: 0.04,
  }, { houseLoadHistory: [[4000]] });
  expect(strategy.economics.optimizedCost).toBeCloseTo(-0.2, 6);
  expect(strategy.totalDischargeKWh + strategy.totalChargeKWh).toBe(0);
});

test('accept only a validated incumbent on solve cutoff', function() {
  const strategy = plan([-0.2], {}, { maxSolves: 2 });
  expect(strategy.economics.optimizedCost).toBeCloseTo(-0.2, 6);
  expect(strategy.totalChargeKWh + strategy.totalDischargeKWh).toBe(0);
  expect(plan([-0.2], {}, { deadline: 0 })).toBeNull();
});

test.each([
  { c_0: NaN }, { sc_0: 0.1 }, { c_0: 0.1 }, { d1_0: 0.1 }, { d0_0: -1 }, { d0_0: 2 },
])('reject invalid flows despite feasible flag: %p', function(flows) {
  const lpSolver = { Solve: () => ({ feasible: true, result: 0, ...flows }) };
  expect(plan([-0.2], {}, { lpSolver })).toBeNull();
});
