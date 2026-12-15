/* eslint-env jest */

'use strict';

const lpSolver = require('../lib/javascript-lp-solver/src/main');
const { optimizeStrategyWithLp } = require('../drivers/energy-optimizer/optimizer-core');
const { decideBatteryMode } = require('../drivers/energy-optimizer/strategy-execution-core');
const { calculateBatteryEnergyCost } = require('../drivers/energy-optimizer/battery-cost-core');

function solve(tariff, prices, pv, load) {
  const slots = prices.map((total, index) => ({
    total, index, intervalOfDay: index, startsAt: new Date(Date.UTC(2026, 0, 1, 0, index * 15)).toISOString(),
  }));
  const strategy = optimizeStrategyWithLp(slots, {
    batteryCapacity: 2.96,
    currentSoc: 2 / 2.96,
    targetSoc: 1,
    minEnergyKWh: 2,
    chargePowerKW: 4,
    intervalHours: 0.25,
    efficiencyLoss: 0.04,
    solarTariffEurPerKWh: tariff,
  }, {
    houseLoadHistory: load.map((w) => [w]),
    productionHistory: pv.map((w) => [w]),
  }, { lpSolver, matchInitialEnergy: true });
  const decision = decideBatteryMode({
    strategy,
    priceCache: slots,
    now: new Date(slots[0].startsAt),
    currentSocPercent: 200 / 2.96,
    targetSocPercent: 100,
    gridPower: load[0] - pv[0],
    solarProductionW: pv[0],
  });
  expect(strategy.economics.terminalEnergyKWh).toBeCloseTo(2, 6);
  return { ...strategy, decision };
}

test.each([0, 0.07, 0.12])('PV opportunity cost %p once per AC kWh, not per delivered kWh', function(tariff) {
  const {
    economics, totalSolarChargeKWh, totalGridChargeKWh, plannedCharging,
  } = solve(
    tariff, [-0.20, 0.125], [4000, 0], [0, 4000],
  );
  const stored = 1; // Neither NORMAL nor CONSTANT can decline PV.
  expect(economics.exportEnergyKWh).toBeCloseTo(0, 7);
  expect(economics.optimizedCost).toBeCloseTo(0.0784 * 0.125, 7);
  expect(totalGridChargeKWh).toBe(0);
  expect(totalSolarChargeKWh).toBeCloseTo(stored, 7);
  expect(plannedCharging.solarTariffEurPerKWh).toBe(tariff);
  expect(economics.foregoneExportRevenueEur).toBeCloseTo(stored * tariff, 7);
  expect(economics.exportRevenueEur).toBeCloseTo((1 - stored) * tariff, 7);
  expect(economics.importReductionEur).toBeCloseTo(stored * 0.1152, 7);
  expect(economics.equalInventorySavings).toBeCloseTo(stored * (0.1152 - tariff), 7);
  expect(economics.optimizedCost).toBeCloseTo(economics.importCostEur - economics.exportRevenueEur, 7);
});

test.each([0, 0.07, 0.12])('fill before PV only if grid beats tariff %p', function(tariff) {
  const plan = solve(tariff, [0.08, -0.2, 0.3], [0, 4000, 0], [0, 0, 4000]);
  const grid = tariff > 0.08;
  expect(plan.totalSolarChargeKWh).toBeCloseTo(grid ? 0 : 1, 7);
  expect(plan.totalGridChargeKWh).toBeCloseTo(grid ? 1 : 0, 7);
  expect(plan.decision.mode).toBe(grid ? 'CHARGE' : 'CONSTANT');
  expect(plan.chargeIntervals).toMatchObject([{ index: grid ? 0 : 1 }]);
  expect(plan.economics.exportRevenueEur).toBeCloseTo(grid ? tariff : 0, 7);
  expect(plan.economics.importCostEur).toBeCloseTo((grid ? 0.08 : 0) + 0.0784 * 0.3, 7);
});

test('re-optimize the preceding grid slot when relaxed rejection beats both sources', function() {
  // Avoiding 4.608 ct is worth less than either input, but PV cannot be declined.
  const plan = solve(0.12, [0.08, 0.2, 0.05], [0, 4000, 0], [0, 0, 4000]);
  expect(plan.decision.mode).toBe('CHARGE');
  expect(plan.totalGridChargeKWh).toBeCloseTo(1, 7);
  expect(plan.economics.exportRevenueEur).toBeCloseTo(0.12, 7);
  expect(plan.economics.optimizedCost).toBeCloseTo(0.08 + 0.0784 * 0.05 - 0.12, 7);
});

test('negative import prices do not create an export credit without PV', function() {
  const plan = solve(0.12, [-0.20, 0.30], [0, 0], [0, 4000]);
  expect(plan.totalGridChargeKWh).toBeCloseTo(1, 7);
  expect(plan.economics.exportRevenueEur).toBe(0);
  expect(plan.economics.optimizedCost).toBeCloseTo(-0.2 + 0.0784 * 0.3, 7);
});

test('mixed ledger retains event prices, including zero and the legacy fallback', function() {
  const ledger = calculateBatteryEnergyCost([
    {
      type: 'charge', solarKWh: 1, gridKWh: 1, gridPrice: -0.1,
    },
    { type: 'charge', solarKWh: 1, solarPrice: 0 },
    { type: 'discharge', totalKWh: 1.5 },
    { type: 'charge', solarKWh: 1, solarPrice: 0.12 },
  ]);
  expect(ledger.gridOnlyAvgPrice).toBeCloseTo(-0.1, 7);
  expect(ledger.solarOnlyAvgPrice).toBeCloseTo((0.035 + 0.12) / 2, 7);
});
