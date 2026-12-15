'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { compileFunction } = require('node:vm');
const lpSolver = require('../lib/javascript-lp-solver/src/main');
const { optimizeStrategyWithLp } = require('../drivers/energy-optimizer/optimizer-core');
const { decideBatteryMode } = require('../drivers/energy-optimizer/strategy-execution-core');

const { windowFor } = require('../drivers/energy-optimizer/services/slot-delivery');

const current = { optimizeStrategyWithLp, decideBatteryMode };
const audit = 'd983a7f6f6ee222b4e9da9ace3a2ac877961bbf8';
const replacement = 'e0c0e73f00ab795d6f55af2773b1fc0282c04068';

function loadReconstruction() {
  const git = (...args) => execFileSync('git', ['--no-replace-objects', '-C', __dirname, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_ALLOW_PROTOCOL: '', GIT_OPTIONAL_LOCKS: '0' },
  });
  const solver = '../lib/javascript-lp-solver';
  assert.equal(git('-C', solver, 'rev-parse', 'HEAD').trim(), replacement, 'Wrong reconstruction solver');
  assert.equal(git('-C', solver, 'status', '--porcelain', '--', 'src'), '', 'Modified solver sources');

  // Load the pinned CommonJS graph separately, never resolving into candidate modules.
  const modules = new Map();
  function resolve(name) {
    assert(modules.has(name), 'Unexpected audit dependency');
    return modules.get(name);
  }
  ['constants', 'sunrise-core', 'optimizer-core', 'strategy-execution-core'].forEach((name) => {
    const filename = `${audit}:drivers/energy-optimizer/${name}.js`;
    const source = git('cat-file', 'blob', filename);
    const target = { exports: {} };
    // Share Date with the caller for the execution core's instanceof check under Jest.
    compileFunction(source, ['module', 'require', 'Date'], { filename })(target, resolve, Date);
    modules.set(`./${name}`, target.exports);
  });
  return {
    optimizeStrategyWithLp: resolve('./optimizer-core').optimizeStrategyWithLp,
    decideBatteryMode: resolve('./strategy-execution-core').decideBatteryMode,
  };
}

const eta = 0.9;
const tariff = 0.07;
const reserve = 2;
const capacity = 10;
const power = 4;
const profiles = ['flat', 'peak', 'sunny', 'cloud', 'unexpectedPV', 'partial', 'costlyNight'];

function day(number) {
  const name = profiles[number % profiles.length];
  const variation = Math.floor(number / profiles.length) * 0.1;
  return Array.from({ length: 24 }, (_, index) => {
    const noon = index >= 10 && index < 15;
    const peak = index >= 17 && index < 21;
    const forecastLoad = peak ? 2 : 0.6;
    const forecastPV = noon && ['sunny', 'cloud'].includes(name) ? 4 : 0;
    let pv = forecastPV;
    if (noon && name === 'cloud') pv = 0.4;
    if (noon && ['unexpectedPV', 'costlyNight'].includes(name)) pv = 5;
    let total = 0.24;
    if (peak) total = 0.48;
    if (index < 4) total = 0.09 + index * 0.01;
    if (name === 'costlyNight' && index < 4) total += 0.1;
    if (name === 'flat') total = 0.25;
    return {
      index,
      intervalOfDay: index,
      startsAt: new Date(Date.UTC(2026, 0, number + 1, index)).toISOString(),
      total,
      forecastLoad,
      forecastPV,
      load: index >= 22 ? 4 : forecastLoad + variation,
      pv,
      delay: name === 'partial' && index === 0 ? 0.25 : 0,
    };
  });
}

function execute(slot, energy, mode, hours) {
  assert(Number.isFinite(slot.total), 'Missing price');
  assert(['NORMAL', 'CHARGE', 'CONSTANT'].includes(mode), 'Unexpected mode');
  assert(hours > 0 && hours <= 1);
  const net = (slot.load - slot.pv) * hours;
  const limit = power * hours;
  const charge = Math.min(limit, (capacity - energy) / eta,
    mode === 'CHARGE' ? limit : Math.max(0, -net));
  const discharge = mode === 'NORMAL'
    ? Math.min(limit, (energy - reserve) * eta, Math.max(0, net)) : 0;
  const next = energy + charge * eta - discharge / eta;
  const imported = Math.max(0, net + charge - discharge);
  const exported = Math.max(0, discharge - net - charge);
  const loss = charge * (1 - eta) + discharge * (1 / eta - 1);
  assert(next >= reserve - 1e-8 && next <= capacity + 1e-8);
  assert(Math.abs(imported - exported - net - loss - (next - energy)) < 1e-8);
  return {
    next,
    imported,
    exported,
    charge,
    discharge,
    loss,
    gridCharge: Math.max(0, charge - Math.max(0, -net)),
    cost: imported * slot.total,
    revenue: exported * tariff,
  };
}

function plan(slots, dispatch) {
  const horizon = slots.slice(0, 22);
  const prices = horizon.map(({
    index, intervalOfDay, startsAt, total,
  }) => ({
    index, intervalOfDay, startsAt, total,
  }));
  const strategy = dispatch.optimizeStrategyWithLp(prices, {
    batteryCapacity: capacity,
    currentSoc: reserve / capacity,
    targetSoc: 1,
    minEnergyKWh: reserve,
    chargePowerKW: power,
    intervalHours: 1,
    efficiencyLoss: 1 - eta,
  }, {
    consumptionHistory: horizon.map((s) => [(s.forecastLoad - s.forecastPV) * 1000]),
    productionHistory: horizon.map((s) => [s.forecastPV * 1000]),
    batteryHistory: {},
  }, { lpSolver });
  assert(strategy, 'No LP strategy');
  return { strategy, prices };
}

const modes = { N: 'NORMAL', C: 'CHARGE', H: 'CONSTANT' };

function replay(slots, trace, dispatch = current, bounded = false) {
  assert(slots.every((s) => Number.isFinite(s.total)), 'Missing price');
  const { prices, strategy } = trace ? {} : plan(slots, dispatch);
  let energy = reserve;
  let lastMode = 'NORMAL';
  let actions = '';
  let cost = 0;
  let revenue = 0;
  let deviation = 0;
  function apply(slot, mode, hours) {
    const flow = execute(slot, energy, mode, hours);
    energy = flow.next;
    cost += flow.cost;
    revenue += flow.revenue;
    lastMode = mode;
    return flow;
  }
  slots.forEach((slot) => {
    const { index, delay } = slot;
    if (delay) apply(slot, 'NORMAL', delay);
    if (index >= 22) {
      apply(slot, 'NORMAL', 1);
      return;
    }
    const mode = trace ? modes[trace[index]] : dispatch.decideBatteryMode({
      now: new Date(Date.parse(slot.startsAt) + delay * 3600000),
      intervalMinutes: 60,
      priceCache: prices,
      strategy,
      gridPower: (slot.load - slot.pv) * 1000,
      solarProductionW: slot.pv * 1000,
      lastMode,
      targetSocPercent: 100,
      currentSocPercent: (100 * energy) / capacity,
      minSocThresholdPercent: (100 * reserve) / capacity,
    }).mode;
    const hours = 1 - delay;
    let active = hours;
    if (bounded && mode === 'CHARGE') {
      const start = Date.parse(slot.startsAt);
      const now = start + delay * 3600000;
      const budget = strategy.chargeIntervals.find((i) => i.index === index)?.plannedGridEnergyKWh;
      const deadline = windowFor(start, now, budget, power * 1000, 60);
      active = deadline ? (deadline - now) / 3600000 : 0;
    }
    const flow = apply(slot, mode, active);
    if (active < hours) {
      const tail = apply(slot, 'NORMAL', hours - active);
      flow.charge += tail.charge;
      flow.discharge += tail.discharge;
      flow.gridCharge += tail.gridCharge;
    }
    actions += Object.keys(modes).find((key) => modes[key] === mode);
    if (active < hours) actions += 'n';
    if (strategy) {
      const c = strategy.chargeIntervals.find((i) => i.index === index);
      const d = strategy.dischargeIntervals.find((i) => i.index === index);
      deviation += Math.abs(flow.gridCharge - (c?.plannedGridEnergyKWh ?? 0))
        + Math.abs(flow.charge - flow.gridCharge - (c?.plannedSolarEnergyKWh ?? 0))
        + Math.abs(flow.discharge - (d?.demandKWh ?? 0));
    }
  });
  assert(Math.abs(energy - reserve) < 1e-8);
  return {
    actions, cost, revenue, bill: cost - revenue, soc: energy / capacity, deviation: trace ? null : deviation,
  };
}

// 52a1db3, solver e0c0e73. Fixed mode inputs, never regenerated by the candidate.
function frozenTrace(number) {
  const traces = {
    flat: 'HHHHHHHHHHHHHHHHHHHHHH',
    peak: 'CCCHHHHHHHHHHHHHHNNNNH',
    sunny: 'CCHHNNNNNNNNNNNHHNNNNH',
    cloud: number < 14 ? 'CCHHNNNNNNNNNNNHHNNNNH' : 'CCHHNNNNNNHHNNNHHNNNNH',
    unexpectedPV: 'CCCHHHHHHHNNNNNHHNNNNH',
    partial: 'CCCHHHHHHHHHHHHHHNNNNH',
    costlyNight: 'CCCHHHHHHHNNNNNHHNNNNH',
  };
  return traces[profiles[number % profiles.length]];
}

// Minimize change from the no-storage bill with realized demand and PV.
// Inventory above reserve starts and ends at zero. Relax the mode restrictions.
function perfectBound(slots) {
  const constraints = {};
  const variables = {};
  let base = 0;
  slots.forEach(({ load, pv, total }, i) => {
    assert(Number.isFinite(total), 'Missing price');
    const demand = Math.max(0, load - pv);
    const surplus = Math.max(0, pv - load);
    base += demand * total - surplus * tariff;
    const balance = `balance${i}`;
    const input = `input${i}`;
    const solar = `solar${i}`;
    const output = `output${i}`;
    const stored = `stored${i}`;
    constraints[balance] = { equal: 0 };
    constraints[input] = { max: power };
    constraints[solar] = { max: surplus };
    constraints[output] = { max: Math.min(power, demand) };
    constraints[stored] = { max: i === slots.length - 1 ? 0 : capacity - reserve };
    variables[`g${i}`] = { euros: total, [input]: 1, [balance]: -eta };
    variables[`p${i}`] = {
      euros: tariff, [input]: 1, [solar]: 1, [balance]: -eta,
    };
    variables[`d${i}`] = { euros: -total, [output]: 1, [balance]: 1 / eta };
    variables[`s${i}`] = { [stored]: 1, [balance]: 1 };
    if (i) variables[`s${i - 1}`][balance] = -1;
  });
  const result = lpSolver.Solve({
    optimize: 'euros', opType: 'min', constraints, variables,
  });
  assert(result.feasible && result.bounded && Number.isFinite(result.result));
  return base + result.result;
}

function compare(number, reconstructed) {
  const slots = day(number);
  const normal = replay(slots, 'N'.repeat(22));
  const frozen = replay(slots, frozenTrace(number));
  const auditReconstruction = replay(slots, null, reconstructed);
  const candidate = replay(slots);
  const bound = perfectBound(slots);
  return {
    day: number + 1,
    profile: profiles[number % profiles.length],
    normal,
    frozen,
    auditReconstruction,
    candidate,
    bounded: replay(slots, null, current, true),
    bound,
    vsAuditReconstruction: candidate.bill - auditReconstruction.bill,
    vsNormal: candidate.bill - normal.bill,
    vsFrozen: candidate.bill - frozen.bill,
    gap: candidate.bill - bound,
    changedModes: [...candidate.actions].filter((m, i) => m !== frozen.actions[i]).length,
  };
}

function report() {
  const reconstructed = loadReconstruction();
  return Array.from({ length: 35 }, (_, i) => compare(i, reconstructed));
}

if (require.main === module) {
  process.stdout.write(JSON.stringify({
    auditReconstruction: `Reconstruction only: ${audit} with replacement solver ${replacement}`,
    historicalOriginal: 'unavailable: solver 683debb',
    frozen: '52a1db3 with e0c0e73',
    bound: 'perfect foresight lower bound in EUR (relaxed)',
    days: report(),
  }, null, 2));
}

module.exports = {
  day, execute, replay, perfectBound, report, loadReconstruction,
};
