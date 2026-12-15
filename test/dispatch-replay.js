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

const mainSha = '2db6f01b34e81b648a94969f228377872f750282';

function loadPinned(sha) {
  const git = (...args) => execFileSync('git', ['--no-replace-objects', '-C', __dirname, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_ALLOW_PROTOCOL: '', GIT_OPTIONAL_LOCKS: '0' },
  });
  const solver = '../lib/javascript-lp-solver';
  assert.equal(git('-C', solver, 'rev-parse', 'HEAD').trim(), replacement, 'Wrong reconstruction solver');
  assert.equal(git('-C', solver, 'status', '--porcelain', '--', 'src'), '', 'Modified solver sources');

  if (sha === mainSha) {
    assert.equal(git('rev-parse', `${sha}:lib/javascript-lp-solver`).trim(), replacement);
  }

  // Load the pinned CommonJS graph separately, never resolving into candidate modules.
  const modules = new Map();
  function resolve(name) {
    assert(modules.has(name), 'Unexpected audit dependency');
    return modules.get(name);
  }
  ['constants', 'sunrise-core', 'optimizer-core', 'strategy-execution-core'].forEach((name) => {
    const filename = `${sha}:drivers/energy-optimizer/${name}.js`;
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

function loadReconstruction() {
  return loadPinned(audit);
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

function execute(slot, energy, mode, hours, gridKW = power) {
  assert(Number.isFinite(slot.total), 'Missing price');
  assert(['NORMAL', 'CHARGE', 'CONSTANT'].includes(mode), 'Unexpected mode');
  assert(hours > 0 && hours <= 1);
  const net = (slot.load - slot.pv) * hours;
  const limit = power * hours;
  const charge = Math.min(limit, (capacity - energy) / eta,
    mode === 'CHARGE' ? gridKW * hours : Math.max(0, -net));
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

function settle(slots, { prices, strategy }, trace = null, dispatch = current, bounded = true, tailMode = 'NORMAL') {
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
    if (index >= (prices?.length ?? 22)) {
      apply(slot, 'NORMAL', 1);
      return;
    }
    let mode = trace ? modes[trace[index]] : dispatch.decideBatteryMode({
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
      if (deadline === null) mode = 'NORMAL';
      else active = (deadline - now) / 3600000;
    }
    const flow = apply(slot, mode, active);
    if (active < hours) {
      const tail = apply(slot, tailMode, hours - active);
      flow.charge += tail.charge;
      flow.discharge += tail.discharge;
      flow.gridCharge += tail.gridCharge;
    }
    actions += Object.keys(modes).find((key) => modes[key] === mode);
    if (active < hours) actions += tailMode === 'NORMAL' ? 'n' : 'h';
    if (strategy) {
      const c = strategy.chargeIntervals.find((i) => i.index === index);
      const d = strategy.dischargeIntervals.find((i) => i.index === index);
      deviation += Math.abs(flow.gridCharge - (c?.plannedGridEnergyKWh ?? 0))
        + Math.abs(flow.charge - flow.gridCharge - (c?.plannedSolarEnergyKWh ?? 0))
        + Math.abs(flow.discharge - (d?.demandKWh ?? 0));
    }
  });
  return {
    actions, cost, revenue, bill: cost - revenue, soc: energy / capacity, deviation: trace ? null : deviation,
  };
}

function replay(slots, trace, dispatch = current, bounded = false, tailMode = 'NORMAL') {
  assert(slots.every((s) => Number.isFinite(s.total)), 'Missing price');
  const { prices, strategy } = trace ? {} : plan(slots, dispatch);
  const result = settle(slots, { prices, strategy }, trace, dispatch, bounded, tailMode);
  assert(Math.abs(result.soc * capacity - reserve) < 1e-8);
  return result;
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
function perfectBound(slots, exportPrice = tariff) {
  const constraints = {};
  const variables = {};
  let base = 0;
  slots.forEach(({ load, pv, total }, i) => {
    assert(Number.isFinite(total), 'Missing price');
    const demand = Math.max(0, load - pv);
    const surplus = Math.max(0, pv - load);
    base += demand * total - surplus * exportPrice;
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
      euros: exportPrice, [input]: 1, [solar]: 1, [balance]: -eta,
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
  const importBound = perfectBound(slots, 0);
  return {
    day: number + 1,
    profile: profiles[number % profiles.length],
    normal,
    frozen,
    auditReconstruction,
    candidate,
    budgetOnly: replay(slots, null, current, true, 'CONSTANT'),
    bounded: replay(slots, null, current, true),
    importComparison: {
      bound: importBound,
      gap: candidate.cost - importBound,
      vsNormal: candidate.cost - normal.cost,
      vsFrozen: candidate.cost - frozen.cost,
      vsAuditReconstruction: candidate.cost - auditReconstruction.cost,
    },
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

// Focused synthetic AC replay. Both paths use the same physical grid limit,
// delay, load and shortfall. No simulated mode is sent to a device.
function rolling(dispatch, bounded) {
  const base = Date.UTC(2026, 0, 15, 17);
  const gridLimitW = 1800;
  const slots = [0.09, 0.12, 0.48, 0.44, 0.3].map((total, index) => ({
    index,
    intervalOfDay: index,
    startsAt: new Date(base + index * 900000).toISOString(),
    total,
    load: [0.6, 0.6, 0.8, 0.4, 4][index],
    pv: 0,
  }));
  const history = {
    consumptionHistory: [[600], [600], [800], [400]], productionHistory: {}, batteryHistory: {},
  };
  let energy = reserve;
  let lastMode = 'NORMAL';
  let blockedUntil = 0;
  const trace = [];
  let cost = 0;
  let revenue = 0;
  let gridCost = 0;
  function apply(slot, mode, ms, watts = power * 1000) {
    const flow = execute(slot, energy, mode, ms / 3600000, watts / 1000);
    energy = flow.next;
    lastMode = mode;
    cost += flow.cost;
    revenue += flow.revenue;
    gridCost += flow.gridCharge * slot.total;
    return flow;
  }
  slots.slice(0, 4).forEach((slot, index) => {
    const start = Date.parse(slot.startsAt);
    const end = start + 900000;
    const delay = index === 0 ? 300000 : 0;
    if (delay) apply(slot, 'NORMAL', delay);
    const planningTime = start + delay;
    const prices = slots.slice(index, 4);
    const solve = (at, block) => dispatch.optimizeStrategyWithLp(prices, {
      batteryCapacity: capacity,
      currentSoc: energy / capacity,
      targetSoc: 1,
      minEnergyKWh: reserve,
      chargePowerKW: power,
      intervalHours: 0.25,
      efficiencyLoss: 1 - eta,
      ...(bounded ? { planningTime: at, gridLimitW, gridBlockedUntil: block } : {}),
    }, history, { lpSolver });
    const strategy = solve(planningTime, blockedUntil);
    const soc = energy / capacity;
    const { mode } = dispatch.decideBatteryMode({
      now: new Date(planningTime),
      intervalMinutes: 15,
      priceCache: prices,
      strategy,
      gridPower: slot.load * 1000,
      solarProductionW: 0,
      lastMode,
      targetSocPercent: 100,
      currentSocPercent: soc * 100,
      minSocThresholdPercent: 20,
    });
    const budget = (plan) => plan.chargeIntervals.find((c) => c.startsAt === slot.startsAt)?.plannedGridEnergyKWh ?? 0;
    const planned = budget(strategy);
    const demand = strategy.dischargeIntervals.find((d) => d.startsAt === slot.startsAt)?.demandKWh ?? 0;
    const charging = mode === 'CHARGE';
    const deadline = bounded && charging ? windowFor(start, planningTime, planned, gridLimitW) : end;
    const until = deadline ?? end;
    const actualMode = deadline === null ? 'NORMAL' : mode;
    const watts = gridLimitW * 0.75;
    const flow = apply(slot, actualMode, until - planningTime, watts);
    let probe = null;
    if (bounded && charging && deadline !== null) {
      blockedUntil = end;
      if (until < end) {
        // Compare re-solves from the same delivered SoC; neither is dispatched.
        probe = { blocked: budget(solve(until, end)), unblocked: budget(solve(until, 0)) };
      }
    }
    const tail = until < end ? apply(slot, 'NORMAL', end - until) : null;
    trace.push({
      planningTime,
      soc,
      mode: actualMode,
      activeMs: until - planningTime,
      normalTailMs: end - until,
      planned,
      delivered: flow.gridCharge,
      gridDelta: flow.gridCharge - planned,
      dischargeDelta: flow.discharge + (tail?.discharge ?? 0) - demand,
      endSoc: energy / capacity,
      probe,
    });
  });
  // Identical, priced terminal load, outside the forecast. Never reset energy.
  apply(slots[4], 'NORMAL', 900000);
  return {
    gridLimitW, trace, gridCost, otherImportCost: cost - gridCost, revenue, bill: cost - revenue, soc: energy / capacity,
  };
}

function quarterReport() {
  const main = rolling(loadPinned(mainSha), false);
  const candidate = rolling(current, true);
  return {
    mainSha, main, candidate, delta: candidate.bill - main.bill,
  };
}

function decomposition(rows) {
  return rows.reduce((sum, { candidate, budgetOnly, bounded }) => ({
    budget: sum.budget + (budgetOnly.bill - candidate.bill),
    immediateNormal: sum.immediateNormal + (bounded.bill - budgetOnly.bill),
    total: sum.total + (bounded.bill - candidate.bill),
  }), { budget: 0, immediateNormal: 0, total: 0 });
}

if (require.main === module) {
  const days = report();
  process.stdout.write(JSON.stringify({
    auditReconstruction: `Reconstruction only: ${audit} with replacement solver ${replacement}`,
    historicalOriginal: 'unavailable: solver 683debb',
    frozen: '52a1db3 with e0c0e73',
    bound: 'Net bill lower bound including export revenue (EUR, relaxed)',
    importComparison: 'Import only: cost and relaxed lower bound exclude export revenue (EUR)',
    candidate: 'Unbounded candidate cores, not main',
    budgetOnly: 'Diagnostic only: no discharge during the remaining hour (h)',
    bounded: 'Budget followed by immediate NORMAL (n)',
    decomposition: decomposition(days),
    quarter: quarterReport(),
    days,
  }, null, 2));
}

module.exports = {
  day, execute, replay, settle, perfectBound, report, loadReconstruction, quarterReport, decomposition,
};
