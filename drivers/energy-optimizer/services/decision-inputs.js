'use strict';

const towerSoc = require('../../../lib/tower-soc');
const { Identifier } = require('../../../lib/rctjavalib/datagram');

// Bound the whole snapshot, including connection setup and the write queue.
const MAX_AGE = 10000;

async function readDecisionInputs(host) {
  let started = Date.now();
  const { lifecycle } = host;
  const sources = [];
  const current = () => lifecycle === host.lifecycle && !host.deleted && Date.now() >= started && Date.now() < started + MAX_AGE
    && sources.every(({
      device, conn, socket, life,
    }) => !device.deleted && life === device.lifecycle && device.conn === conn
      && conn.conn === socket && !socket?.destroyed);

  async function source(driver, setting) {
    const device = host.getDeviceById(driver, host.getSetting(setting));
    const life = device.lifecycle;
    await device.ensureConnection({ throwOnError: true });
    const { conn } = device;
    sources.push({
      device, life, conn, socket: conn.conn,
    });
    return async (register) => {
      // Pinned Connection: evict only after older FIFO jobs have cached their replies.
      // _queryNow decodes register.type without queuing again or using status mode.
      const value = await conn._enqueueRequest(() => {
        if (!current()) throw new Error('Decision source changed');
        conn.cache.entries.delete(register.id);
        return conn._queryNow(register);
      });
      if (!Number.isFinite(value) || !current()) throw new Error('Missing or expired telemetry');
      return value;
    };
  }

  async function sample() {
    const read = await source('rct-power-storage-dc', 'battery_device_id');
    const count = await read(Identifier.BATTERY_SYSTEM_TOWER_COUNT);
    if (count !== 1 && count !== 2) throw new Error('Unknown battery topology');
    let capacity = 0;
    let stored = 0;
    const towers = [];
    for (let i = 1; i <= count; i++) {
      const ah = await read(Identifier[`BATTERY_TOWER_${i}_CAPACITY_AH`]);
      const volts = await read(Identifier[`BATTERY_TOWER_${i}_VOLTAGE`]);
      const reading = await towerSoc(sources[0].device, Identifier[`BATTERY_TOWER_${i}_SOC`]);
      started = Math.min(started, reading.started);
      const soc = reading.value;
      const kWh = (ah * volts) / 1000;
      if (ah <= 0 || volts <= 0 || !(kWh > 0) || soc < 0 || soc > 1) throw new Error('Invalid battery data');
      towers.push(kWh);
      capacity += kWh;
      stored += soc * kWh;
    }
    if (!Number.isFinite(capacity)) throw new Error('Invalid capacity');
    let grid = null;
    let solar = null;
    if (host.getSetting('grid_device_id')?.trim()) {
      const meter = await source('grid-meter', 'grid_device_id');
      grid = await meter(Identifier.TOTAL_GRID_POWER_W);
    }
    if (host.getSetting('solar_device_id')?.trim()) {
      const pv = await source('solar-panel', 'solar_device_id');
      solar = await pv(Identifier.SOLAR_GEN_A_POWER_W) + await pv(Identifier.SOLAR_GEN_B_POWER_W);
    }
    // RCT positive = discharge. Use the same freshness guard as grid and PV.
    const chargeW = solar > 0 && Number.isFinite(grid) ? -await read(Identifier.BATTERY_POWER_W) : null;
    if (!current()) throw new Error('Expired decision inputs');
    const { device: battery } = sources[0];
    battery.setControlTowers(towers);
    return {
      battery, current, grid, solar, chargeW, capacity, soc: Number((100 * (stored / capacity)).toFixed(4)),
    };
  }

  let timer;
  try {
    return await Promise.race([sample(), new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), MAX_AGE);
    })]);
  } catch (error) {
    host.error('Incomplete decision inputs', error);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = readDecisionInputs;
