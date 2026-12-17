'use strict';

const lpSolver = require('../lib/javascript-lp-solver/src/main');
const { optimizeStrategyWithLp } = require('../drivers/energy-optimizer/optimizer-core');

function dispatch(prices, loadWatts, efficiencyLoss, wearEur = 0) {
  const intervals = prices.map((total, index) => ({ index, intervalOfDay: index, total }));
  const history = {
    consumptionHistory: loadWatts.map(watts => [watts]),
    productionHistory: {},
    batteryHistory: {},
  };
  return optimizeStrategyWithLp(intervals, {
    batteryCapacity: 10,
    currentSoc: 0.2,
    targetSoc: 0.35,
    minEnergyKWh: 2,
    chargePowerKW: 4,
    intervalHours: 0.25,
    efficiencyLoss,
    wearEur,
  }, history, { lpSolver });
}

describe('Optimizer with the bundled LP solver', () => {
  test('buys in the cheapest slot and offsets peak imports after round-trip losses', () => {
    const plan = dispatch([0.35, 0.10, 0.40], [0, 0, 4000], 0.1);

    // One kWh bought at €0.10 delivers 0.9 × 0.9 kWh against €0.40/kWh.
    expect(plan.chargeIntervals).toMatchObject([{ index: 1, plannedGridEnergyKWh: 1 }]);
    expect(plan.dischargeIntervals).toMatchObject([{ index: 2, demandKWh: expect.closeTo(0.81, 6) }]);
    expect(plan.economics.baselineCost).toBeCloseTo(0.40, 6);
    expect(plan.economics.optimizedCost).toBeCloseTo(0.176, 6);
    expect(plan.savings).toBeCloseTo(0.224, 6);
  });

  test('respects the storage window, power limits and local demand', () => {
    const plan = dispatch([0.10, 0.12, 0.40, 0.35, 0.30], [0, 0, 1000, 8000, 8000], 0.1);

    // From the 2 kWh reserve to 3.5 kWh, at most 4 kW × 15 min per slot.
    expect(plan.chargeIntervals).toMatchObject([
      { index: 0, plannedGridEnergyKWh: 1 },
      { index: 1, plannedGridEnergyKWh: expect.closeTo(2 / 3, 6) },
    ]);
    // 1.5 kWh stored delivers 1.35 kWh: demand caps the first slot, power caps the next.
    expect(plan.dischargeIntervals).toMatchObject([
      { index: 2, demandKWh: 0.25 },
      { index: 3, demandKWh: 1 },
      { index: 4, demandKWh: expect.closeTo(0.10, 6) },
    ]);
  });

  test('matches the minimum import cost with zero losses even for tied dispatches', () => {
    const plan = dispatch([0.10, 0.12, 0.40, 0.35, 0.30], [0, 0, 1000, 8000, 8000], 0);
    // Buy 1.5 kWh early, then import 1 kWh at 0.35 and 1.75 kWh at 0.30.
    expect(plan.economics.optimizedCost).toBeCloseTo(0.10 + 0.06 + 0.35 + 1.75 * 0.30, 6);
  });
});

test('wear suppresses marginal cycles without changing the import bill of a profitable cycle', () => {
  const plan = dispatch([0.10, 0.30], [0, 4000], 0, 0.05);
  expect(plan.economics.wearCostEur).toBeCloseTo(0.05);
  expect(plan.economics.importCostEur).toBeCloseTo(0.10);
  expect(plan.savings).toBeCloseTo(0.15);
  expect(dispatch([0.10, 0.14], [0, 4000], 0, 0.05).totalDischargeKWh).toBe(0);
});
