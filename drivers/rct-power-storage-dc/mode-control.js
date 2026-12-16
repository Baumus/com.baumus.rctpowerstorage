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
  return Promise.all(registers.map((register) => {
    // The pinned connection caches reads even across verified writes.
    conn.cache.entries.delete(register.id);
    return conn.query(register);
  }));
}

function defaults(device) {
  return [
    device.getSetting('default_soc_strategy'),
    device.getSetting('default_max_grid_charge_power'),
    Number(device.getSetting('default_use_grid_power_enabled')),
  ];
}

function same(actual, expected) {
  return Array.isArray(expected) && expected.length === 3
    && actual.every((value, i) => value === expected[i]);
}

async function clear(device) {
  if (device.getStoreValue(KEY)) {
    await device.unsetWarning();
    await device.unsetStoreValue(KEY);
  }
}

async function warn(device, error) {
  try {
    await device.setWarning(device.homey.__('status.release_pending'));
  } catch (warningError) {
    device.log('Could not display inverter warning', warningError);
  }
  throw error;
}

// writeMode polls signal.aborted immediately before dispatch. A scheduled
// timeout alone can run too late behind queued microtasks.
function ordinaryGuard(current) {
  return {
    current,
    before: current,
    signal: {
      get aborted() {
        return !current();
      },
    },
  };
}

async function writeMode(device, values, guard) {
  if (guard && !await guard.before()) return false;
  const steps = registers.map((identifier, i) => ({ identifier, value: values[i] }));
  const result = await device.conn.writeMode(steps, { signal: guard?.signal });
  const { outcome, verified, error } = result;
  if (outcome === 'verified' && verified === steps.length) {
    guard?.confirm?.(values);
    return !guard || guard.current();
  }
  // Only a clean stop before dispatch can confer ownership of a prefix.
  if (guard?.confirm && !error && ((outcome === 'cancelled' && verified === 0)
    || (outcome === 'partial' && verified > 0 && verified < steps.length))) {
    guard.confirm(values.slice(0, verified));
    return false;
  }
  // Only these v2 outcomes guarantee no dispatch. A blocked battery
  // may already have triggered a protective strategy change.
  if (verified === 0 && (outcome === 'failed' || outcome === 'cancelled')) {
    await guard?.onNoDispatch?.();
  }
  const failure = error || new Error(`Mode request ${outcome}`);
  failure.modeResult = { outcome, verified };
  throw failure;
}

function apply(device, operation, control) {
  return enqueue(device, async (active) => {
    if (!control) {
      // Manual intent revokes ownership even when it requests identical values.
      await clear(device);
      if (!active()) throw new Error('Flow cancelled');
      const result = await operation(ordinaryGuard(active));
      if (!active()) throw new Error('Flow result unknown');
      return result;
    }
    const { owner, override } = control;
    let cancelled = false;
    const current = () => {
      if (!active() || !control.current()) cancelled = true;
      return !cancelled;
    };
    const { signal } = ordinaryGuard(current);
    if (!current()) return false;
    let expected;
    let started = false;
    let wrote = false;
    let previous = device.getStoreValue(KEY);
    if (previous?.uncertain) {
      // An unverified write cannot establish ownership, even if the new
      // request matches it. Only confirmed defaults permit automatic re-entry.
      try {
        expected = await readMode(device);
        if (!same(expected, defaults(device))) {
          throw new Error('Inverter override not confirmed; check manually');
        }
        await clear(device);
        previous = null;
      } catch (error) {
        return warn(device, error);
      }
      if (!current()) return false;
    }
    const before = async () => {
      if (!current()) return false;
      if (override && !expected) expected = await readMode(device);
      if (!current()) return false;
      // A crash or failed verification must never confer ownership.
      await device.setStoreValue(KEY, { owner, uncertain: true });
      started = true;
      return current();
    };
    const confirm = (values) => {
      wrote = values.length > 0;
      if (override) {
        values.forEach((value, i) => {
          expected[i] = i === 0 ? SOCStrategy.toString(value) : Number(value);
        });
      }
      if (values.length < registers.length) cancelled = true;
      else if (current()) control.onVerified?.();
    };
    try {
      await operation({
        before, confirm, current, signal,
      });
      if (!started) return false;
      if (!active()) throw new Error('Mode result unknown');
      if (!wrote) {
        if (previous) await device.setStoreValue(KEY, previous);
        else await device.unsetStoreValue(KEY);
        return false;
      }
      if (override) {
        await device.setStoreValue(KEY, { owner, expected });
        await device.unsetWarning();
      } else if (current()) {
        await clear(device);
      } else {
        throw new Error('Default mode interrupted');
      }
      return current();
    } catch (error) {
      // A rejected first step dispatched no optimizer command. Do not
      // claim the library's protective action or erase pre-existing ownership.
      if (started && !previous && error.code === 'BATTERY_NOT_NORMAL'
        && error.modeResult?.outcome === 'blocked' && error.modeResult.verified === 0) {
        await device.unsetStoreValue(KEY);
        throw error;
      }
      if (started) return warn(device, error);
      throw error;
    }
  });
}

function release(device, owner, allowWrite, alive = () => true) {
  return enqueue(device, async (active) => {
    const current = () => active() && allowWrite();
    const record = device.getStoreValue(KEY);
    if (!record || record.owner !== owner) return;
    try {
      const actual = await readMode(device);
      if (!same(actual, defaults(device))) {
        if (!record.uncertain && !same(actual, record.expected)) {
          await device.setStoreValue(KEY, { owner, uncertain: true });
          throw new Error('Inverter settings changed; check manually');
        }
        if (!current() || record.uncertain) {
          throw new Error('Inverter override not confirmed; check manually');
        }
        await device.setStoreValue(KEY, { owner, uncertain: true });
        if (!current()) throw new Error('Release cancelled');
        // Once started, finish a handback across ON/OFF toggles, not teardown.
        const live = () => active() && alive();
        await device.writeDefaultMode({
          ...ordinaryGuard(live),
          onNoDispatch: async () => {
            // Preserve verified ownership only; release re-reads all registers on retry.
            if (!device.deleted && device.getStoreValue(KEY)?.owner === owner) {
              await device.setStoreValue(KEY, record);
            }
          },
        });
        if (!live()) throw new Error('Release interrupted');
      }
      if (!active()) throw new Error('Release cancelled');
      await clear(device);
    } catch (error) {
      await warn(device, error);
    }
  });
}

async function matchesGridCharge(device, watts) {
  return enqueue(device, async () => same(await readMode(device), [SOCStrategy.toString(SOCStrategy.EXTERNAL), -watts, 1]));
}

module.exports = {
  apply, release, writeMode, matchesGridCharge,
};
