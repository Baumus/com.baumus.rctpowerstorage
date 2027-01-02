'use strict';

const { Identifier } = require('./rctjavalib/datagram');
const towerSoc = require('./tower-soc');

module.exports = async function readTowers(device) {
  const { conn, lifecycle } = device;
  const socket = conn.conn;
  const start = Date.now();
  function check() {
    if (device.deleted || device.conn !== conn || device.lifecycle !== lifecycle || socket !== conn.conn
      || socket?.destroyed || Date.now() - start >= 10000) throw new Error('Expired battery readings');
  }
  async function read(register) {
    const run = () => {
      check();
      conn.cache?.entries.delete(register.id);
      if (conn._queryNow) return conn._queryNow(register);
      return register === Identifier.BATTERY_SYSTEM_TOWER_COUNT ? conn.query(register) : conn.queryFloat32(register);
    };
    return conn._enqueueRequest && conn._queryNow ? conn._enqueueRequest(run) : run();
  }
  const count = await read(Identifier.BATTERY_SYSTEM_TOWER_COUNT);
  if (count !== 1 && count !== 2) throw new Error('Unknown battery topology');
  const capacities = [];
  let total = 0;
  let stored = 0;
  for (let i = 1; i <= count; i++) {
    const ah = await read(Identifier[`BATTERY_TOWER_${i}_CAPACITY_AH`]);
    const v = await read(Identifier[`BATTERY_TOWER_${i}_VOLTAGE`]);
    const capacity = (ah * v) / 1000;
    if (![ah, v, capacity].every((n) => Number.isFinite(n) && n > 0)) throw new Error('Invalid battery capacity');
    const { value } = await towerSoc(device, Identifier[`BATTERY_TOWER_${i}_SOC`], { fresh: true });
    check();
    capacities.push(capacity);
    total += capacity;
    stored += capacity * value;
  }
  if (!Number.isFinite(total)) throw new Error('Invalid tower total');
  return {
    count, capacities, total, stored, measuredAt: start, percent: Math.round(100 * (stored / total)),
  };
};
