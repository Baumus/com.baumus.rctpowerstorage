'use strict';

// Reporting only. Never change deadlines, release ordering or issue a retry.
function state(slot, now = Date.now()) {
  if (!slot?.charge || !slot.running || now >= slot.deadline) return null;
  const age = now - slot.observedAt;
  if (age >= 0 && age <= 10000 && slot.confirmations >= 2) return 'measured';
  return now - slot.unconfirmedSince >= 30000 ? 'unconfirmed' : 'requested';
}

function key(slot, phase) {
  return `status.${slot?.reserve ? 'reserve' : 'grid'}_${phase}`;
}

function warn(host, slot) {
  if (slot.warned || !host.homey?.notifications?.createNotification) return;
  slot.warned = true;
  const excerpt = `⚠️ ${host.homey.__(key(slot, 'unconfirmed'))}`;
  Promise.resolve(host.homey.notifications.createNotification({ excerpt }))
    .catch((error) => host.error('Charge warning failed', error));
}

function observe(host, slot, sample) {
  if (!slot.charge || !slot.running || host.delivery !== slot) return;
  // Both import and battery intake must be material in consecutive pairs.
  slot.observedAt = sample.at;
  const threshold = Math.min(250, slot.watts * 0.4);
  if (Math.min(sample.gridW, sample.batteryW) >= threshold) {
    slot.confirmations = (slot.confirmations || 0) + 1;
    if (slot.confirmations >= 2) {
      slot.measured = true;
      slot.unconfirmedSince = sample.at;
    }
  } else {
    slot.confirmations = 0;
  }
  const phase = state(slot, sample.at);
  if (!phase || phase === slot.phase) return;
  slot.phase = phase;
  if (phase === 'unconfirmed') warn(host, slot);
  if (host.setCapabilityValueIfChanged) {
    Promise.resolve(host.setCapabilityValueIfChanged('optimizer_status', host.homey.__(key(slot, phase))))
      .catch((error) => host.error('Charge status failed', error));
  }
}

module.exports = {
  state, key, observe, warn,
};
