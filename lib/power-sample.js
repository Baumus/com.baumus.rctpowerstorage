'use strict';

// The pooled RCT connection may serve a 5 s cache hit. Only the matching
// datagram's receipt time is evidence; neither query nor capability time is.
function acquiredAt(connection, register, value) {
  try {
    const entry = connection?.cache?.entries?.get(register.id);
    if (!Number.isFinite(value) || entry?.dg?.id !== register.id
      || entry.dg.float32() !== value || entry.ts > Date.now()) return null;
    return entry.ts;
  } catch (error) {
    // Missing or unreadable provenance must not interrupt device updates.
    return null;
  }
}

function recordPower(device, poll, watts, ...times) {
  if (device.powerPoll !== poll || device.deleted) return;
  device.powerSample = { watts, times, interval: device.powerInterval };
}

module.exports = { acquiredAt, recordPower };
