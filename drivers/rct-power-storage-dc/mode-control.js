'use strict';

const { Identifier, SOCStrategy } = require('../../lib/rctjavalib/datagram');

const KEY = 'optimizer_override';
const registers = [
  Identifier.POWER_MNG_SOC_STRATEGY,
  Identifier.POWER_MNG_BATTERY_POWER_EXTERN_W,
  Identifier.POWER_MNG_USE_GRID_POWER_ENABLE,
];

// One queue per battery, including Flow actions and different optimizer instances.
function enqueue(device, operation) {
  const { lifecycle, conn } = device;
  const socket = conn?.conn;
  const active = () => !device.deleted && lifecycle === device.lifecycle
    && (!conn || (device.conn === conn && (!socket || (conn.conn === socket && !socket.destroyed))));
  const result = (device.modeQueue || Promise.resolve()).then(() => {
    if (!active()) throw new Error('Mode request cancelled');
    return operation(active);
  });
  device.modeQueue = result.catch(() => {});
  return result;
}

async function readMode(device) {
  await device.ensureConnection({ throwOnError: true });
  const { conn } = device;
  const values = await Promise.all(registers.map((register) => {
    // Evict inside the FIFO: an earlier queued read could repopulate the cache.
    if (conn._enqueueRequest && conn._queryNow) {
      return conn._enqueueRequest(() => {
        conn.cache.entries.delete(register.id);
        return conn._queryNow(register);
      });
    }
    conn.cache.entries.delete(register.id);
    return conn.query(register);
  }));
  if (typeof values[0] !== 'string' || !Number.isFinite(values[1]) || ![0, 1].includes(values[2])) {
    throw new Error('Invalid inverter mode readback');
  }
  return values;
}

function same(actual, expected) {
  return actual.every((value, i) => value === expected[i]);
}

async function journal(device, guard, result) {
  const key = 'optimizer_mode_journal';
  const entries = device.getStoreValue(key) || [];
  const { before, target } = guard;
  // Do not write flash for every unchanged poll.
  const last = entries[entries.length - 1];
  if (result === 'matched' && last?.result === result && same(target, last.target)) return;
  await device.setStoreValue(key, [...entries.slice(-31), {
    timestamp: Date.now(), before, target, result,
  }]);
}

function ordinaryGuard(current) {
  return {
    current,
    signal: {
      get aborted() {
        return !current();
      },
    },
  };
}

async function writeMode(device, values, guard) {
  if (guard && !guard.current()) return false;
  const automatic = guard?.control;
  if (automatic) {
    guard.target = [SOCStrategy.toString(values[0]), Number(values[1]), Number(values[2])];
    guard.before = await readMode(device);
    if (!guard.current()) return false;
    // A matching external mode must not bypass the transport's protective
    // INTERNAL switch during calibration or another non-normal state.
    if (same(guard.before, guard.target) && (!device.conn._queryNow
      || await device.conn._enqueueRequest(() => device.conn._queryNow(Identifier.BATTERY_STATUS, true)) === 0)) {
      if (!guard.current()) return false;
      guard.result = 'matched';
      automatic.onVerified?.();
      return true;
    }
    await device.setStoreValue(KEY, { owner: automatic.owner, uncertain: true });
    await journal(device, guard, 'dispatch');
    if (!guard.current()) return false;
  }
  const steps = registers.map((identifier, i) => ({ identifier, value: values[i] }));
  const { outcome, verified, error } = await device.conn.writeMode(steps, { signal: guard?.signal });
  if (outcome === 'verified' && verified === steps.length) {
    if (automatic) {
      if (!guard.current()) return false;
      if (!same(await readMode(device), guard.target)) {
        const failure = new Error('Inverter mode verification mismatch');
        failure.modeResult = { outcome: 'unknown', verified };
        throw failure;
      }
      if (!guard.current()) return false;
      guard.result = 'verified';
      automatic.onVerified?.();
    }
    return !guard || guard.current();
  }
  if (automatic && !error && !guard.current()) {
    if (outcome === 'cancelled' && !verified && !guard.control.current()) return false;
    device.modeWarning = true;
    await device.setWarning(device.homey.__('status.reconcile_pending'));
    return false;
  }
  const failure = error || new Error(`Mode request ${outcome}`);
  failure.modeResult = { outcome, verified };
  throw failure;
}

function apply(device, operation, control) {
  return enqueue(device, async (active) => {
    if (!control) {
      const result = await operation(ordinaryGuard(active));
      if (!active()) throw new Error('Flow result unknown');
      return result;
    }
    // Authority comes from current optimizer intent, not historical ownership.
    const { owner, override } = control;
    const previous = device.getStoreValue(KEY);
    const current = () => active() && control.current()
      && Boolean(device.getSetting('enable_inverter_management'));
    if (!active() || !control.current()) return false;
    const guard = { ...ordinaryGuard(current), control, before: null, target: null };
    try {
      await operation(guard);
      if (!guard.result || !current()) {
        if (guard.target) await journal(device, guard, 'interrupted');
        return false;
      }
      if (override) {
        if (previous?.owner !== owner || !previous?.expected || !same(guard.target, previous.expected)
          || guard.result !== 'matched') {
          await device.setStoreValue(KEY, { owner, expected: guard.target });
        }
      } else if (control.release) {
        // The register result is final. Local housekeeping must not authorize another write.
        const clean = async (stage, action) => {
          try {
            await action();
          } catch (error) {
            device.error('Confirmed release: ' + stage, error);
            control.localFailure?.(stage);
          }
        };
        if (previous || device.getStoreValue(KEY)) {
          await clean('override-store', () => device.unsetStoreValue(KEY));
        }
        await clean('journal', () => journal(device, guard, guard.result));
        if (previous?.uncertain || guard.result === 'verified' || device.modeWarning) {
          device.modeWarning = true;
          await clean('battery-warning', async () => {
            await device.unsetWarning();
            device.modeWarning = false;
          });
        }
        return true;
      } else if (device.getStoreValue(KEY)) {
        await device.unsetStoreValue(KEY);
      }
      await journal(device, guard, guard.result);
      if (previous?.uncertain || guard.result === 'verified' || device.modeWarning) {
        await device.unsetWarning();
        device.modeWarning = false;
      }
      return current();
    } catch (error) {
      const mode = error.modeResult || error.cause?.modeResult;
      try {
        if (mode?.verified === 0 && ['blocked', 'failed', 'cancelled'].includes(mode.outcome)) {
          if (previous) await device.setStoreValue(KEY, previous);
          else await device.unsetStoreValue(KEY);
        }
        await journal(device, guard, mode?.outcome || 'unconfirmed');
        device.modeWarning = true;
        await device.setWarning(device.homey.__(device.getSetting('enable_inverter_management')
          ? 'status.reconcile_pending' : 'status.management_disabled'));
      } catch (warningError) {
        device.log('Could not record inverter warning', warningError);
      }
      throw error;
    }
  });
}

async function release(device, owner, allowWrite, alive = () => true, localFailure) {
  const confirmed = await apply(device, (guard) => device.writeDefaultMode(guard), {
    owner, override: false, release: true, localFailure, current: () => allowWrite() && alive(),
  });
  if (!confirmed) throw new Error('Release interrupted');
}

async function matchesGridCharge(device, watts) {
  return enqueue(device, async () => same(await readMode(device), [SOCStrategy.toString(SOCStrategy.EXTERNAL), -watts, 1]));
}

module.exports = {
  apply, release, writeMode, matchesGridCharge,
};
