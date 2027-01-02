'use strict';

const { Command } = require('./rctjavalib/datagram');

const samples = new WeakMap();
const SHARE_MS = 1000;

// Share raw measurements, never rounded capabilities or display fallbacks.
async function towerSoc(device, register, { fresh = false, sample } = {}) {
  const { conn, lifecycle } = device;
  const socket = conn.conn;
  const now = Date.now();
  let entries = samples.get(device);
  if (!entries) {
    entries = new Map();
    samples.set(device, entries);
  }
  const valid = () => !device.deleted && device.lifecycle === lifecycle && device.conn === conn
    && conn.conn === socket && !socket?.destroyed;
  const previous = entries.get(register.id);
  if (!fresh && previous?.valid() && now >= previous.started && now - previous.started < SHARE_MS) {
    return previous.promise;
  }
  const read = async () => {
    if (!valid()) {
      const error = new Error('Battery source changed');
      if (!device.deleted && device.lifecycle === lifecycle && device.conn === conn
        && socket?.destroyed && conn.conn && conn.conn !== socket && !conn.conn.destroyed) {
        error.code = 'RCT_SOC_ROTATED_BEFORE_READ';
      }
      throw error;
    }
    conn.cache?.entries.delete(register.id);
    // Within the FIFO, use a single matched read, not the transport's
    // automatic retries (one default receive already consumes 10 seconds).
    if (Number.isFinite(sample?.until) && conn._enqueueRequest && conn._queryNow && conn._sendRead) {
      const remaining = sample.until - Date.now();
      if (remaining <= 0) throw new Error('Expired control SoC');
      const timeout = sample.retry ? remaining : Math.min(4000, remaining);
      conn.builder.build({ cmd: Command.READ, id: register.id, data: null });
      try {
        const dg = await conn._sendRead({ cmd: Command.RESPONSE, id: register.id }, timeout);
        if (dg.cmd !== Command.RESPONSE || dg.id !== register.id) throw new Error('Unexpected SoC register');
        return dg.float32();
      } catch (error) {
        if (error.code !== 'RCT_RX_TIMEOUT' || sample.retry || !socket?.destroyed || conn.conn
          || device.deleted || device.lifecycle !== lifecycle || device.conn !== conn
          || Date.now() >= sample.until) throw error;
        await conn.connect();
        const rotated = new Error('SoC receive timeout on retired stream');
        rotated.code = 'RCT_SOC_RX_RECONNECTED';
        throw rotated;
      }
    }
    return conn._queryNow ? conn._queryNow(register) : conn.queryFloat32(register);
  };
  const entry = { started: now, valid };
  entries.set(register.id, entry);
  entry.promise = (async () => {
    const value = await (conn._enqueueRequest && conn._queryNow ? conn._enqueueRequest(read) : read());
    if (!valid() || !Number.isFinite(value) || value < 0 || value > 1) throw new Error('Invalid tower SoC');
    return { value, started: now };
  })();
  try {
    return await entry.promise;
  } catch (error) {
    if (entries.get(register.id) === entry) entries.delete(register.id);
    throw error;
  }
}

module.exports = towerSoc;
