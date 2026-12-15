/* eslint-env jest */

'use strict';

const lpSolver = require('../lib/javascript-lp-solver/src/main');
const { optimizeStrategyWithLp } = require('../drivers/energy-optimizer/optimizer-core');

test('4% loss each way shifts imports only above 20 / 0.9216 ct/kWh without a margin', function() {
  function plan(laterPrice) {
    return optimizeStrategyWithLp([
      { index: 0, intervalOfDay: 0, total: 0.20 },
      { index: 1, intervalOfDay: 1, total: laterPrice },
    ], {
      batteryCapacity: 10,
      currentSoc: 0.2,
      minEnergyKWh: 2,
      targetSoc: 0.9,
      chargePowerKW: 4,
      intervalHours: 0.25,
      efficiencyLoss: 0.04,
      minProfitEurPerKWh: 0,
    }, {
      consumptionHistory: [[0], [4000]],
      productionHistory: {},
      batteryHistory: {},
    }, { lpSolver });
  }

  const below = plan(0.216);
  expect(below.chargeIntervals).toHaveLength(0);
  expect(below.economics.optimizedCost).toBeCloseTo(0.216, 6);

  const above = plan(0.218);
  expect(above.chargeIntervals).toMatchObject([{ index: 0, plannedGridEnergyKWh: 1 }]);
  expect(above.dischargeIntervals).toMatchObject([{ index: 1, demandKWh: expect.closeTo(0.9216, 6) }]);
  expect(above.economics.optimizedCost).toBeCloseTo(0.20 + 0.0784 * 0.218, 6);
});
