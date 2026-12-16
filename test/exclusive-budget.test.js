/* eslint-env jest */

'use strict';

jest.mock('perf_hooks', () => ({ performance: { now: jest.fn() } }));

const { performance } = require('perf_hooks');
const { solveExclusive } = require('../drivers/energy-optimizer/exclusive-plan');

function run(elapsed, flows = {}, deadline = 3000) {
  performance.now.mockReturnValueOnce(100).mockReturnValue(elapsed);
  const model = {
    variables: { sc_0: { totalCost: 0 } },
    constraints: {
      soc0_eqMax: { max: 1 },
      cCap_0: { max: 1 },
      dCap_0: { max: 1 },
      demandLimit_0: { max: 1 },
      scCap_0: { max: 0 },
      sCap_0: { max: 2 },
    },
  };
  const Solve = jest.fn(() => ({
    feasible: true, result: 0, c_0: 1, ...flows,
  }));
  const plan = solveExclusive(model, [{ total: 0.1 }], 1, { lpSolver: { Solve }, deadline }, 0);
  expect(Solve).toHaveBeenCalledTimes(1);
  return plan;
}

test('a slow first solve yields the same checked plan as a fast solve', function() {
  const fast = run(250);
  expect(fast.stored).toBe(2);
  expect(run(1072)).toEqual(fast);
  expect(run(500)).toEqual(fast);
});

test('the worker deadline still rejects a late result', function() {
  expect(run(3000)).toBeNull();
});

test('a slow invalid or conflicting solution cannot bypass checks or start more solves', function() {
  expect(run(981, { c_0: 3 })).toBeNull();
  expect(run(981, { d0_0: 1 })).toBeNull();
});

test('late candidate must still pass replay with unavoidable PV', function() {
  performance.now.mockReturnValueOnce(100).mockReturnValue(981);
  const model = {
    variables: { sc_0: { totalCost: 0 } },
    constraints: {
      soc0_eqMax: { max: 1 },
      cCap_0: { max: 1 },
      dCap_0: { max: 1 },
      demandLimit_0: { max: 1 },
      scCap_0: { max: 1 },
      sCap_0: { max: 2 },
    },
  };
  const Solve = jest.fn(() => ({ feasible: true, result: 0, c_0: 1 }));
  expect(solveExclusive(model, [{ total: 0.1 }], 1, { lpSolver: { Solve }, deadline: 3000 }, 0)).toBeNull();
  expect(Solve).toHaveBeenCalledTimes(1);
});
