'use strict';

const { performance } = require('perf_hooks');

const TOLERANCE = 1e-6;
const MAX_SOLVES = 8;
const BUDGET_MS = 500;

// The solver omits zeros and rounds its output. Rebuild both inventories
// from the actual AC flows instead of trusting reported states or objective.
function inspect(result, constraints, slots, efficiency, tariff, wearEur) {
  if (!result?.feasible || result.bounded === false
    || !Number.isFinite(result.result ?? result.totalCost)) return null;

  let stored = constraints.soc0_eqMax.max;
  let existing = stored;
  let cost = 0;
  const conflicts = [];
  for (let t = 0; t < slots.length; t += 1) {
    const flows = ['c', 'sc', 'd0', 'd1'].map((key) => {
      const value = result[`${key}_${t}`];
      return value === undefined ? 0 : value;
    });
    if (!flows.every((value) => Number.isFinite(value) && value >= 0)) return null;

    const [grid, solar, old, fresh] = flows;
    const charge = grid + solar;
    const discharge = old + fresh;
    if (charge > 0 && discharge > 0) conflicts.push(t);
    if (charge > constraints[`cCap_${t}`].max + TOLERANCE
      || grid > (constraints[`gridCap_${t}`]?.max ?? Infinity) + TOLERANCE
      || solar > constraints[`scCap_${t}`].max + TOLERANCE
      || discharge > constraints[`dCap_${t}`].max + TOLERANCE
      || discharge > constraints[`demandLimit_${t}`].max + TOLERANCE) return null;

    existing -= old / efficiency;
    stored += charge * efficiency - discharge / efficiency;
    if (!Number.isFinite(stored) || existing < -TOLERANCE || existing > stored + TOLERANCE
      || stored > constraints[`sCap_${t}`].max + TOLERANCE
      || stored < (constraints[`sMin_${t}`]?.min ?? 0) - TOLERANCE) return null;
    cost += (grid - discharge) * slots[t].total + solar * tariff + discharge * wearEur;
  }

  if (!Number.isFinite(cost)
    || (constraints.terminal && Math.abs(stored - constraints.terminal.equal) > TOLERANCE)) return null;
  return {
    result, conflicts, cost, stored,
  };
}

// Both NORMAL and CONSTANT absorb PV. Replay from the initial energy,
// not the relaxed states. Locate the first run needing re-optimization.
function absorbSolar(result, constraints, count, efficiency) {
  const flows = { ...result };
  let stored = constraints.soc0_eqMax.max;
  let start = 0;
  let extra = 0;
  let conflict;
  for (let t = 0; t < count; t += 1) {
    const surplus = constraints[`scCap_${t}`].max;
    const room = Math.max(0, constraints[`sCap_${t}`].max - stored);
    const solar = Math.min(surplus, constraints[`cCap_${t}`].max, room / efficiency);
    flows[`sc_${t}`] = solar;
    stored += (solar + (result[`c_${t}`] || 0)) * efficiency
      - ((result[`d0_${t}`] || 0) + (result[`d1_${t}`] || 0)) / efficiency;
    extra += solar - (result[`sc_${t}`] || 0);
    if (!surplus || !constraints[`scCap_${t + 1}`]?.max) {
      if (!conflict && extra > TOLERANCE) conflict = { start, end: t };
      start = t + 1;
      extra = 0;
    }
  }
  return { flows, conflict };
}

// No grid or discharge during a surplus run. Either every AC limit
// binds or the run ends full. Both branches retain prior restrictions.
function branchSolar(pending, constraints, { start, end }) {
  const key = `sCap_${end}`;
  pending.push({ ...constraints, [key]: { ...constraints[key], min: constraints[key].max } });
  const absorb = { ...constraints };
  for (let t = start; t <= end; t += 1) {
    const cap = `scCap_${t}`;
    const min = Math.min(constraints[cap].max, constraints[`cCap_${t}`].max);
    absorb[cap] = { ...constraints[cap], min };
  }
  pending.push(absorb);
}

function solveExclusive(model, slots, efficiency, options, start, wearEur = 0) {
  const tariff = model.variables.sc_0.totalCost;
  const { lpSolver, maxSolves = MAX_SOLVES } = options;
  const pending = [model.constraints];
  let best = null;
  const hardDeadline = options.deadline ?? Infinity;
  const deadline = Math.min(start + BUDGET_MS, hardDeadline);
  let longest = 0;
  for (let n = 0; pending.length && n < Math.min(MAX_SOLVES, maxSolves); n += 1) {
    const before = performance.now();
    // Allow time to return a feasible incumbent before the worker is killed.
    if (before >= deadline || (best && before + longest + 10 >= deadline)) break;
    const constraints = pending.pop();
    const result = lpSolver.Solve({ ...model, constraints });
    const candidate = inspect(result, constraints, slots, efficiency, tariff, wearEur);
    longest = Math.max(longest, performance.now() - before);
    // A synchronous solve can overrun the search budget. Still validate its
    // result, but never start another solve past the budget or outlive the worker.
    if (!candidate || performance.now() >= hardDeadline) continue;

    const { conflicts, cost } = candidate;
    if (!conflicts.length) {
      const { flows, conflict } = absorbSolar(result, constraints, slots.length, efficiency);
      const checked = inspect(flows, constraints, slots, efficiency, tariff, wearEur);
      if (checked && !checked.conflicts.length && (!best || checked.cost < best.cost)) {
        best = checked;
      }
      // Relaxed cost is only a lower bound, never a fallback plan.
      if (conflict && (!best || cost < best.cost - TOLERANCE)) {
        branchSolar(pending, constraints, conflict);
      }
    } else {
      // Branch on the first conflict, keeping earlier restrictions in
      // both children. Each cap covers BOTH sources for that direction.
      const [t] = conflicts;
      pending.push({ ...constraints, [`dCap_${t}`]: { max: 0 } });
      pending.push({ ...constraints, [`cCap_${t}`]: { max: 0 } });
      // With many conflicts, try to secure an early feasible incumbent
      // without consuming the entire budget descending the tree.
      if (n === 0 && conflicts.length > 1) {
        const batch = { ...constraints };
        conflicts.forEach((index) => {
          batch[`dCap_${index}`] = { max: 0 };
        });
        pending.push(batch);
      }
    }
  }
  return best;
}

module.exports = { solveExclusive, BUDGET_MS };
