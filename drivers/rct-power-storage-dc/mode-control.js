'use strict';

const { Command, Identifier, SOCStrategy } = require('../../lib/rctjavalib/datagram');

const KEY = 'optimizer_override';
const registers = [
  Identifier.POWER_MNG_SOC_STRATEGY,
  Identifier.POWER_MNG_BATTERY_POWER_EXTERN_W,
  Identifier.POWER_MNG_USE_GRID_POWER_ENABLE,
];

// One queue per battery, including Flow actions and different optimizer instances.
function enqueue(device, operation) {
  const result = (device.modeQueue || Promise.resolve()).then(operation);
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

// Pin 9d61233: send() consumes bytes() synchronously just before socket.write,
// after any reconnect. Keep queue, status queries and socket on the real pool
// entry. Only this write's receiver sees the guarded builder, never other jobs.
async function writeOverride(conn, register, value, current) {
  const request = Object.create(conn);
  const cancelled = new Error('Override no longer current');
  let guarded = false;
  request.query = (...args) => conn.query(...args);
  request._enqueueRequest = (job) => conn._enqueueRequest(job);
  request.send = (builder) => conn.send(builder);
  request.builder = {
    build(frame) {
      // Verification reads and the library's protective INTERNAL are unconditional.
      guarded = frame.cmd === Command.WRITE
        && !(frame.id === registers[0].id && frame.data[0] === SOCStrategy.INTERNAL);
      conn.builder.build(frame);
    },
    bytes() {
      const bytes = conn.builder.bytes();
      if (guarded && !current()) throw cancelled;
      return bytes;
    },
  };
  try {
    await request.write(register, value);
    return true;
  } catch (error) {
    if (error === cancelled) return false;
    throw error;
  }
}

function apply(device, operation, control) {
  return enqueue(device, async () => {
    if (!control) {
      // Manual intent revokes ownership even when it requests identical values.
      await clear(device);
      return operation();
    }
    const { owner, override } = control;
    let cancelled = false;
    const current = () => !cancelled && control.current();
    if (!current()) return false;
    let expected;
    let started = false;
    let wrote = false;
    const previous = device.getStoreValue(KEY);
    const before = async () => {
      if (!current()) return false;
      if (override) expected = await readMode(device);
      if (!current()) return false;
      // A crash or failed verification must never confer ownership.
      await device.setStoreValue(KEY, { owner, uncertain: true });
      started = true;
      return current();
    };
    const write = async (register, value) => {
      if (!current()) return;
      if (override) {
        if (!await writeOverride(device.conn, register, value, current)) {
          cancelled = true;
          return;
        }
      } else {
        await device.conn.write(register, value);
      }
      wrote = true;
      if (override) {
        const index = registers.indexOf(register);
        if (index === 0) expected[index] = SOCStrategy.toString(value);
        else expected[index] = Number(value);
      }
    };
    try {
      await operation({ before, write, current });
      if (!started) return false;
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
      if (started) return warn(device, error);
      throw error;
    }
  });
}

function release(device, owner, allowWrite) {
  return enqueue(device, async () => {
    const record = device.getStoreValue(KEY);
    if (!record || record.owner !== owner) return;
    try {
      const actual = await readMode(device);
      if (!same(actual, defaults(device))) {
        if (!record.uncertain && !same(actual, record.expected)) {
          await device.setStoreValue(KEY, { owner, uncertain: true });
          throw new Error('Inverter settings changed; check manually');
        }
        if (!allowWrite() || record.uncertain) {
          throw new Error('Inverter override not confirmed; check manually');
        }
        await device.setStoreValue(KEY, { owner, uncertain: true });
        if (!allowWrite()) throw new Error('Release cancelled');
        await device.writeDefaultMode();
      }
      await clear(device);
    } catch (error) {
      await warn(device, error);
    }
  });
}

module.exports = { apply, release };
