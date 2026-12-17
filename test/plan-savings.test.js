/* eslint-env jest */

'use strict';

const report = require('../drivers/energy-optimizer/services/plan-savings');

function plan(end, net = 0.8220312602569244) {
  return {
    savings: 0,
    economics: { initialEnergyKWh: 3.515133777623126, terminalEnergyKWh: end, netReductionEur: net },
    chargeIntervals: [],
    dischargeIntervals: [{ index: 1 }],
  };
}

test('drawdown without future charges: value opening stock, leave dispatch untouched', function() {
  const raw = plan(2.338262752857401);
  const result = report(raw, 0.21696856048114088, 0.04);
  expect(result.savings.toFixed(2)).toBe('0.57');
  expect(result.economics.savings).toBe(result.savings);
  expect(result.dischargeIntervals).toBe(raw.dischargeIntervals);
  expect(raw.savings).toBe(0);
});

test('value additional stock at planned cost per stored kWh', function() {
  const raw = plan(4.415133777623126, -0.1);
  raw.plannedCharging = { totalEnergyKWh: 2, totalCostEur: 0.6 };
  expect(report(raw, 0.4, 0.1).savings).toBeCloseTo(0.2);
});

test('equal inventory needs no price', function() {
  expect(report(plan(3.5151338, 0.5)).savings).toBe(0.5);
});

test('missing valuation never treats depleted energy as free', function() {
  expect(report(plan(2), null).savings).toBe(0);
  expect(report(plan(4), 0.1, 0.04).savings).toBe(0);
});

test('signed result retained but losses are not positive savings', function() {
  const result = report(plan(2, 0.1), 0.3);
  expect(result.savings).toBe(0);
  expect(result.economics.inventoryAdjustedSavingsEur).toBeLessThan(0);
});

test('zero and negative entry prices are valid', function() {
  expect(report(plan(2, 0.1), 0).savings).toBe(0.1);
  expect(report(plan(2, 0.1), -0.1).savings).toBeGreaterThan(0.1);
});
