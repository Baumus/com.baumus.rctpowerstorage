/* eslint-env jest */

'use strict';

const solver = require('../lib/javascript-lp-solver/src/main');
const { optimizeStrategyWithLp } = require('../drivers/energy-optimizer/optimizer-core');

function plan(prices, load, inventory, pv = [], margin = 0, targetSoc = 0.9) {
  const params = {
    batteryCapacity: 10,
    currentSoc: 0.296,
    targetSoc,
    minEnergyKWh: 2,
    chargePowerKW: 4,
    intervalHours: 0.25,
    efficiencyLoss: 0.04,
    batteryCostEurPerKWh: inventory,
    minProfitEurPerKWh: margin,
  };
  const lpSolver = {
    Solve(model) {
      // Only this fixture requires replacing all withdrawals by horizon end.
      const last = `s_${prices.length - 1}`;
      model.constraints.terminal = { equal: 2.96 };
      model.variables[last].terminal = 1;
      const result = solver.Solve(model);
      expect(result.feasible).toBe(true);
      expect(result[last]).toBeCloseTo(2.96, 6);
      return result;
    },
  };
  return optimizeStrategyWithLp(prices.map((total, index) => ({
    total, index, intervalOfDay: index,
  })), params, {
    houseLoadHistory: load.map((watts) => [watts]),
    productionHistory: pv.map((watts) => [watts]),
    batteryHistory: {},
  }, { lpSolver });
}

test('replace existing stock at 15 ct after avoiding 28 ct regardless of ledger price', function() {
  const cheap = plan([0.28, 0.15], [4000, 0], 0.10);
  const expensive = plan([0.28, 0.15], [4000, 0], 0.30);
  expect(expensive).toEqual(cheap);
  expect(cheap.dischargeIntervals).toMatchObject([{ index: 0, demandKWh: expect.closeTo(0.9216, 6) }]);
  expect(cheap.chargeIntervals).toMatchObject([{ index: 1, plannedGridEnergyKWh: 1 }]);
  expect(cheap.economics.optimizedCost).toBeCloseTo(0.0784 * 0.28 + 0.15, 6);
});

test('reserve limited inventory for 40 ct instead of 28 ct before replacement', function() {
  const result = plan([0.28, 0.40, 0.15], [4000, 4000, 0], 0.30, [], 0, 0.296);
  expect(result.dischargeIntervals).toMatchObject([{ index: 1, demandKWh: expect.closeTo(0.9216, 6) }]);
  expect(result.chargeIntervals).toMatchObject([{ index: 2, plannedGridEnergyKWh: 1 }]);
  expect(result.economics.optimizedCost).toBeCloseTo(0.28 + 0.0784 * 0.40 + 0.15, 6);
});

test('no legacy margin on new charge and no separate credit for exporting surplus', function() {
  const grid = plan([0.20, 0.218], [0, 4000], 0.30, [], 0.06);
  expect(grid.economics.optimizedCost).toBeCloseTo(0.20 + 0.0784 * 0.218, 6);
  const solar = plan([0.20, 0.05], [0, 4000], 0.30, [4000, 0]);
  expect(solar.economics.baselineCost).toBeCloseTo(0.05, 6);
  expect(solar.economics.optimizedCost).toBeCloseTo(0.0784 * 0.05, 6);
});
