/* eslint-env jest */

'use strict';

const solver = require('../lib/javascript-lp-solver/src/main');
const { optimizeStrategyWithLp } = require('../drivers/energy-optimizer/optimizer-core');

function plan(prices, load, inventory, pv = [], margin = 0, targetSoc = 0.9, options = { matchInitialEnergy: true }) {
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
  return optimizeStrategyWithLp(prices.map((total, index) => ({
    total, index, intervalOfDay: index,
  })), params, {
    houseLoadHistory: load.map((watts) => [watts]),
    productionHistory: pv.map((watts) => [watts]),
    batteryHistory: {},
  }, { lpSolver: solver, ...options });
}

test('replace existing stock at 15 ct after avoiding 28 ct regardless of ledger price', function() {
  const cheap = plan([0.28, 0.15], [4000, 0], 0.10);
  const expensive = plan([0.28, 0.15], [4000, 0], 0.30);
  expect(expensive).toEqual(cheap);
  expect(cheap.economics.terminalEnergyKWh).toBeCloseTo(2.96, 6);
  expect(cheap.economics.equalInventory).toBe(true);
  expect(cheap.economics.equalInventorySavings).toBeCloseTo(0.108048, 6);
  expect(cheap.dischargeIntervals).toMatchObject([{ index: 0, demandKWh: expect.closeTo(0.9216, 6) }]);
  expect(cheap.chargeIntervals).toMatchObject([{ index: 1, plannedGridEnergyKWh: 1 }]);
  expect(cheap.economics.optimizedCost).toBeCloseTo(0.0784 * 0.28 + 0.15, 6);
});

test('normal horizon avoids import without buying back depleted inventory', function() {
  const cheap = plan([0.28, 0.15], [4000, 0], 0.10, [], 0, 0.9, {});
  const expensive = plan([0.28, 0.15], [4000, 0], 0.30, [], 0, 0.9, {});
  expect(expensive).toEqual(cheap);
  expect(cheap.chargeIntervals).toEqual([]);
  expect(cheap.economics.optimizedCost).toBeCloseTo(0.0784 * 0.28, 6);
  expect(cheap.economics.terminalEnergyKWh).toBeCloseTo(2, 6);
  expect(cheap.economics.equalInventory).toBe(false);
  expect(cheap.economics.importReductionEur).toBeCloseTo(0.258048, 6);
  expect(cheap.savings).toBe(0);
  expect(cheap.economics.equalInventorySavings).toBeNull();
});

test('reserve limited inventory for 40 ct instead of 28 ct before replacement', function() {
  const result = plan([0.28, 0.40, 0.15], [4000, 4000, 0], 0.30, [], 0, 0.296);
  expect(result.economics.terminalEnergyKWh).toBeCloseTo(2.96, 6);
  expect(result.dischargeIntervals).toMatchObject([{ index: 1, demandKWh: expect.closeTo(0.9216, 6) }]);
  expect(result.chargeIntervals).toMatchObject([{ index: 2, plannedGridEnergyKWh: 1 }]);
  expect(result.economics.optimizedCost).toBeCloseTo(0.28 + 0.0784 * 0.40 + 0.15, 6);
});

test('no legacy margin; mandatory PV displaces cheap imports', function() {
  const grid = plan([0.20, 0.218], [0, 4000], 0.30, [], 0.06);
  expect(grid.economics.optimizedCost).toBeCloseTo(0.20 + 0.0784 * 0.218, 6);
  const solar = plan([0.20, 0.05], [0, 4000], 0.30, [4000, 0]);
  expect(solar.economics.baselineCost).toBeCloseTo(-0.02, 6);
  expect(solar.economics.optimizedCost).toBeCloseTo(0.0784 * 0.05, 6);
});

test('mandatory PV respects power, remaining room, losses and terminal feasibility', function() {
  const prices = [0.1, 0.1];
  const pv = [6000, 4000];
  expect(plan(prices, [0, 0], 0, pv)).toBeNull();
  const result = plan(prices, [0, 0], 0, pv, 0, 0.44, {});
  expect(result.chargeIntervals.map((slot) => slot.plannedSolarEnergyKWh)).toEqual([
    expect.closeTo(1, 6), expect.closeTo(0.5, 6),
  ]);
  expect(result.economics.terminalEnergyKWh).toBeCloseTo(4.4, 6);
  expect(result.economics.exportRevenueEur).toBeCloseTo(0.07, 6);
});
