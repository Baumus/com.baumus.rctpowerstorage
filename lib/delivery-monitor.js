'use strict';

// Admission only: never manipulate the library queue, sockets or retry policy.
const pending = new WeakMap();

async function priority(connection, work) {
  const prior = pending.get(connection);
  let done;
  const gate = new Promise((resolve) => {
    done = resolve;
  });
  pending.set(connection, gate);
  try {
    if (prior) await prior;
    return await work();
  } finally {
    done();
    if (pending.get(connection) === gate) pending.delete(connection);
  }
}

function balance(attempts) {
  const rows = attempts.filter((a) => a.plannedGridKWh > 0 && Number.isFinite(a.estimatedGridKWh));
  const sum = (key) => rows.reduce((total, a) => total + a[key], 0);
  const planned = sum('plannedGridKWh');
  const estimated = sum('estimatedGridKWh');
  return {
    attempts: rows.length,
    planned,
    estimated,
    percent: planned ? (100 * estimated) / planned : null,
    stops: rows.filter((a) => a.reason === 'Meter unavailable').length,
    gaps: rows.filter((a) => a.unobservedMs > 0 || a.missedSamples > 0).length,
  };
}

module.exports = { priority, pending, balance };
