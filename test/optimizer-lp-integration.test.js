'use strict';

const lpSolver = require('../lib/javascript-lp-solver/src/main');
const { optimizeStrategyWithLp } = require('../drivers/energy-optimizer/optimizer-core');

function dispatch(prices, loadWatts, efficiencyLoss) {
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
    const plan = dispatch([0.10, 0.12, 0.40, 0.35, 0.30], [0, 0, 1000, 8000, 8000], 0);

    // From the 2 kWh reserve to 3.5 kWh, at most 4 kW × 15 min per slot.
    expect(plan.chargeIntervals).toMatchObject([
      { index: 0, plannedEnergyKWh: 1 },
      { index: 1, plannedEnergyKWh: 0.5 },
    ]);
    // Peak demand is only 0.25 kWh; the last slot can use only what remains above reserve.
    expect(plan.dischargeIntervals).toMatchObject([
      { index: 2, demandKWh: 0.25 },
      { index: 3, demandKWh: 1 },
      { index: 4, demandKWh: 0.25 },
    ]);
  });
});
