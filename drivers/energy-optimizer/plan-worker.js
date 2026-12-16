'use strict';

const { Worker, parentPort, workerData } = require('worker_threads');
const { performance } = require('perf_hooks');
// Includes cold startup and serialization. The solver retains its own 500 ms cap.
const WORKER_TIMEOUT_MS = 3000;

// Only structured-cloneable inputs cross this boundary, never the Homey
// device or a command callback. The synchronous solver cannot interrupt itself.
function optimizeStrategyWithLp(slots, params, history, diagnose = () => {}) {
  const started = performance.now();
  const deadline = started + WORKER_TIMEOUT_MS;
  return new Promise((resolve) => {
    let worker;
    let timer;
    function report(reason, code) {
      resolve(null);
      diagnose({ reason, code, elapsedMs: Math.round(performance.now() - started) });
    }
    function finish(plan, reason, code) {
      if (!worker) return;
      clearTimeout(timer);
      worker.terminate().catch(() => {});
      worker = null;
      if (performance.now() >= deadline) report('timeout');
      else if (!plan) report(reason, code);
      else resolve(plan);
    }

    try {
      const inputs = {
        slots, params, history, deadline,
      };
      worker = new Worker(__filename, { workerData: inputs, env: {} });
    } catch (error) {
      report('startup', error.code || error.name);
      return;
    }
    timer = setTimeout(() => finish(null, 'timeout'), Math.max(0, deadline - performance.now()));
    worker.once('message', ({ plan, reason }) => finish(plan, reason));
    worker.once('error', (error) => finish(null, 'worker-error', error.code || error.name));
    worker.once('exit', (code) => finish(null, 'early-exit', code));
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
  let reason = 'invalid-input';
  const logger = {
    log(message) {
      if (message.startsWith('LP solver error:')) reason = 'solver-error';
      if (message === 'LP solver returned no valid solution') reason = 'no-valid-solution';
    },
  };
  const plan = core.optimizeStrategyWithLp(slots, params, history, { lpSolver, deadline, logger });
  parentPort.postMessage({ plan, reason });
}

module.exports = { optimizeStrategyWithLp };
