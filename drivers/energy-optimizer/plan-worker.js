'use strict';

const { Worker, parentPort, workerData } = require('worker_threads');
const { performance } = require('perf_hooks');
const { BUDGET_MS } = require('./exclusive-plan');

// Only structured-cloneable inputs cross this boundary, never the Homey
// device or a command callback. The synchronous solver cannot interrupt itself.
function optimizeStrategyWithLp(slots, params, history) {
  const deadline = performance.now() + BUDGET_MS;
  return new Promise((resolve) => {
    let worker;
    let timer;
    function finish(plan) {
      if (!worker) return;
      clearTimeout(timer);
      worker.terminate().catch(() => {});
      worker = null;
      resolve(performance.now() < deadline ? plan : null);
    }

    try {
      const inputs = {
        slots, params, history, deadline,
      };
      worker = new Worker(__filename, { workerData: inputs, env: {} });
    } catch (error) {
      resolve(null);
      return;
    }
    timer = setTimeout(() => finish(null), Math.max(0, deadline - performance.now()));
    worker.once('message', finish);
    worker.once('error', () => finish(null));
    worker.once('exit', () => finish(null));
  });
}

if (parentPort && require.main === module) {
  // eslint-disable-next-line global-require
  const core = require('./optimizer-core');
  // eslint-disable-next-line global-require
  const lpSolver = require('../../lib/javascript-lp-solver/src/main');
  const {
    slots, params, history, deadline,
  } = workerData;
  parentPort.postMessage(core.optimizeStrategyWithLp(slots, params, history, { lpSolver, deadline }));
}

module.exports = { optimizeStrategyWithLp };
