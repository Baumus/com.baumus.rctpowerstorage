'use strict';

const assert = require('node:assert/strict');
const solver = require('../lib/javascript-lp-solver/src/main');
const { optimizeStrategyWithLp } = require('../drivers/energy-optimizer/optimizer-core');
const { settle } = require('./dispatch-replay');

const short = [0.10, 0.13, 0.19, 0.21];
const published = [...short, 0.40, 0.45];

function slots(tariffs) {
  return tariffs.map((total, index) => ({
    total, index, intervalOfDay: index + 10, startsAt: new Date(Date.UTC(2025, 5, 5, 10 + index)).toISOString(),
  }));
}

// Only information available at issue time. Power inputs in W, credit per stored kWh.
function plan(tariffs, {
  samples = [950, 1050, 900, 1100, 950, 1050], prior, sun = 0, credit = 0,
} = {}) {
  const prices = slots(tariffs);
  const houseLoadHistory = {};
  const productionHistory = {};
  prices.forEach(({ index, intervalOfDay }) => {
    const watts = samples[index] ?? prior;
    if (watts !== undefined) houseLoadHistory[intervalOfDay] = [watts];
    productionHistory[intervalOfDay] = [index === 2 || index === 3 ? sun : 0];
  });
  const history = { houseLoadHistory, productionHistory };
  const lpSolver = credit === 0 ? solver : {
    Solve(model) {
      const terminal = model.variables[`s_${prices.length - 1}`];
      assert.equal(terminal.totalCost, 0);
      const variables = { ...model.variables, [`s_${prices.length - 1}`]: { ...terminal, totalCost: -credit } };
      return solver.Solve({ ...model, variables });
    },
  };
  const strategy = optimizeStrategyWithLp(prices, {
    batteryCapacity: 10,
    currentSoc: 0.2,
    targetSoc: 1,
    minEnergyKWh: 2,
    chargePowerKW: 4,
    intervalHours: 1,
    efficiencyLoss: 0.1,
    solarTariffEurPerKWh: 0.07,
  }, history, { lpSolver });
  assert(strategy, 'No feasible dispatch');
  return { prices, strategy, history };
}

function actual(load, noon, tail = [0.40, 0.45]) {
  return slots([...short, ...tail]).map((slot) => ({
    ...slot, load, pv: noon[slot.index - 2] ?? 0, delay: 0,
  }));
}

function report() {
  const rows = [];
  function compare(name, variants, observations) {
    let baseline;
    Object.entries(variants).forEach(([variant, dispatch]) => {
      const result = settle(observations, dispatch);
      if (baseline === undefined) baseline = result.bill;
      rows.push({
        name, variant, ...result, delta: result.bill - baseline,
      });
    });
  }

  [[], [850, 1200]].forEach((samples) => {
    const variants = {
      current: plan(published, { samples }),
      prior: plan(published, { samples, prior: 1000 }),
    };
    const label = samples.length ? 'sparse' : 'cold';
    compare(label, variants, actual(1, []));
    compare(`${label}-heavy`, variants, actual(3, []));
  });

  const weather = {
    history: plan(published, { sun: 2200 }),
    bright: plan(published, { sun: 5500 }),
    overcast: plan(published, { sun: 300 }),
  };
  compare('sunny', weather, actual(1, [6, 5.5]));
  compare('cloudy', weather, actual(1, [0.2, 0.5]));

  const limited = plan(short);
  const valued = plan(short, { credit: 0.18 });
  compare('high-tail', { limited, full: plan(published), valued }, actual(1, []));
  const cheap = [0.04, 0.05];
  compare('low-tail', {
    limited, full: plan([...short, ...cheap]), valued,
  }, actual(1, [], cheap));
  return rows;
}

if (require.main === module) process.stdout.write(JSON.stringify(report(), null, 2));

module.exports = { plan, actual, report };
