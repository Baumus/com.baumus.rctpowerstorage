'use strict';

const { performance } = require('perf_hooks');

const TOLERANCE = 1e-6;
const MAX_SOLVES = 8;
const BUDGET_MS = 500;

// The solver omits zeros and rounds its output. Rebuild both inventories
// from the actual AC flows instead of trusting reported states or objective.
function inspect(result, constraints, slots, efficiency, tariff) {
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
    cost += (grid - discharge) * slots[t].total + solar * tariff;
  }

  if (!Number.isFinite(cost)
    || (constraints.terminal && Math.abs(stored - constraints.terminal.equal) > TOLERANCE)) return null;
  return {
    result, conflicts, cost, stored,
  };
}

// Both NORMAL and CONSTANT may absorb PV as soon as it arrives.
// Within a surplus run there is no grid charge or discharge. At fixed
// tariff, filling earliest first preserves cost and the run's final SoC.
function preferEarlySolar(result, constraints, count) {
  const flows = { ...result };
  let start = 0;
  while (start < count) {
    let end = start;
    let available = 0;
    while (end < count && constraints[`scCap_${end}`].max > 0) {
      available += result[`sc_${end}`] || 0;
      end += 1;
    }
    for (let t = start; t < end; t += 1) {
      const amount = Math.min(available, constraints[`scCap_${t}`].max, constraints[`cCap_${t}`].max);
      flows[`sc_${t}`] = amount;
      available -= amount;
    }
    start = end + 1;
  }
  return flows;
}

function solveExclusive(model, slots, efficiency, options, start) {
  const tariff = model.variables.sc_0.totalCost;
  const { lpSolver, maxSolves = MAX_SOLVES } = options;
  const pending = [model.constraints];
  let best = null;
  const deadline = Math.min(start + BUDGET_MS, options.deadline ?? Infinity);
  let longest = 0;
  for (let n = 0; pending.length && n < Math.min(MAX_SOLVES, maxSolves); n += 1) {
    const before = performance.now();
    // Allow time to return a feasible incumbent before the worker is killed.
    if (before >= deadline || (best && before + longest + 10 >= deadline)) break;
    const constraints = pending.pop();
    const result = lpSolver.Solve({ ...model, constraints });
    const candidate = inspect(result, constraints, slots, efficiency, tariff);
    longest = Math.max(longest, performance.now() - before);
    if (!candidate || performance.now() >= deadline) continue;

    const { conflicts, cost } = candidate;
    if (!conflicts.length) {
      if (!best || cost < best.cost) {
        const early = preferEarlySolar(result, constraints, slots.length);
        const checked = inspect(early, constraints, slots, efficiency, tariff);
        best = checked && !checked.conflicts.length ? checked : candidate;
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
