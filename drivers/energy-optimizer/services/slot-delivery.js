'use strict';

const evidence = require('./charge-evidence');

const { INTERVAL_MINUTES } = require('../constants');

const SAMPLE_MS = 5000;
const W_MS_PER_KWH = 3600000000;
const KEY = 'grid_attempt_until';

function windowFor(start, now, budget, watts, minutes = INTERVAL_MINUTES) {
  const end = start + minutes * 60000;
  if (!Number.isFinite(start) || now < start || now >= end
    || !Number.isFinite(budget) || budget <= 0
    || !Number.isFinite(watts) || watts <= 0 || watts > 6000) return null;
  const duration = Math.floor((budget * W_MS_PER_KWH) / watts);
  return duration > 0 ? Math.min(end, now + duration) : null;
}

function stop(host) {
  const slot = host.delivery;
  if (!slot) return;
  host.delivery = null;
  if (slot.timer) host.homey.clearTimeout(slot.timer);
  if (slot.alarm) host.homey.clearTimeout(slot.alarm);
}

function account(slot, sample) {
  const elapsed = sample.at - slot.at;
  if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed > 2 * SAMPLE_MS || sample.span > SAMPLE_MS
    || !Number.isFinite(sample.gridW) || !Number.isFinite(sample.batteryW)) {
    throw new Error('Invalid or interrupted delivery sample');
  }
  slot.at = sample.at;
  slot.last = sample;
  slot.grid += (Math.max(0, Math.min(sample.gridW, sample.batteryW)) * elapsed) / W_MS_PER_KWH;
  slot.out += (Math.max(0, -sample.batteryW) * elapsed) / W_MS_PER_KWH;
}

// A completed early handback already released the override and stopped sampling.
async function settle(host, slot, reason, released = false) {
  // Cover the final fraction by holding only the last recent pair.
  if (reason === 'Delivery deadline' && slot.last && slot.deadline > slot.at
    && slot.deadline - slot.at <= SAMPLE_MS) {
    account(slot, { ...slot.last, at: slot.deadline });
  }
  const {
    battery, epoch, charge, budget, demand, grid, out, at, start,
  } = slot;
  const current = () => epoch === host.controlEpoch && !host.controlStopped && !host.deleted;
  if (!current()) return;
  const report = {
    reason,
    start,
    through: at,
    plannedGridKWh: budget,
    estimatedGridKWh: grid,
    plannedDischargeKWh: demand,
    measuredDischargeKWh: out,
    gridDeviationKWh: grid - budget,
    dischargeDeviationKWh: out - demand,
  };
  host.log('Slot delivery', report);
  if (charge && slot.running) {
    host.recentGridAttempts = [...(host.recentGridAttempts || []).slice(-95), {
      ...report, reserve: Boolean(slot.reserve), watts: slot.watts, deadline: slot.deadline,
      measured: Boolean(slot.measured), lastPair: slot.last || null,
    }];
  }
  if (charge && !released) await slot.handback(host, epoch, reason);
  if (current() && charge && slot.running && !slot.measured) evidence.warn(host, slot);
  if (!current() || host.releasePending) return;
  // Replan only. A reduced delivery is not a request for another dispatch.
  if (Math.abs(grid - budget) > Number.EPSILON || Math.abs(out - demand) > Number.EPSILON
    || reason === 'Meter unavailable' || at < slot.deadline) {
    const soc = await battery.readControlSoc();
    if (!current() || host.delivery || !Number.isFinite(soc)) return;
    await host.calculateOptimalStrategy({ force: true, measuredSoc: soc });
  }
}

async function finish(host, slot, reason) {
  if (host.delivery !== slot) return;
  stop(host);
  // An expired reservation waiting for ownership never dispatched anything.
  if (slot.waitingForOwner && !slot.running) return;
  await settle(host, slot, reason);
}

function schedule(host, slot) {
  const fail = (error) => host.error('Delivery reconciliation failed', error);
  const poll = async () => {
    if (host.delivery !== slot || Date.now() >= slot.deadline) return;
    try {
      const sample = await slot.battery.readDelivery();
      if (host.delivery !== slot) return;
      if (sample.at >= slot.deadline) {
        await finish(host, slot, 'Delivery deadline');
        return;
      }
      account(slot, sample);
      try {
        evidence.observe(host, slot, sample);
      } catch (error) {
        host.error('Charge observation failed', error);
      }
    } catch (error) {
      if (host.delivery !== slot) return;
      host.error('Meter unavailable', error);
      await finish(host, slot, 'Meter unavailable');
      return;
    }
    if (slot.charge && slot.grid >= slot.budget) {
      await finish(host, slot, 'Grid budget reached');
      return;
    }
    slot.timer = host.homey.setTimeout(() => poll().catch(fail), SAMPLE_MS);
  };
  // Do not wait for a meter response before requesting release.
  slot.alarm = host.homey.setTimeout(() => finish(host, slot, 'Delivery deadline').catch(fail),
    Math.max(0, slot.deadline - Date.now()));
  slot.verified = () => {
    if (host.delivery !== slot || slot.running) return;
    slot.running = true;
    slot.unconfirmedSince = Date.now();
    slot.at = Date.now();
    slot.timer = host.homey.setTimeout(() => poll().catch(fail),
      Math.min(SAMPLE_MS, Math.max(1, Math.floor((slot.deadline - slot.at) / 2))));
  };
}

async function prepare(host, battery, decision, epoch, handback) {
  const start = Date.parse(host.priceCache[decision.intervalIndex]?.startsAt);
  const end = start + INTERVAL_MINUTES * 60000;
  const charge = decision.mode === 'CHARGE';
  const budget = charge ? decision.plannedGridEnergyKWh : 0;
  const demand = host.currentStrategy.dischargeIntervals?.find((item) => (
    item.startsAt ? Date.parse(item.startsAt) === start : item.index === decision.intervalIndex
  ))?.demandKWh || 0;
  if (host.delivery?.start === start && host.delivery.charge && charge) {
    const active = host.delivery;
    if (active.battery !== battery || active.budget !== budget || Date.now() >= active.deadline
      || battery.getSetting('max_grid_charge_power') < active.watts) return 'skip';
    if (!active.running || await battery.matchesGridCharge(active.watts)) return 'active';
    if (host.delivery !== active || Date.now() >= active.deadline) return 'skip';
    // An observed mode change (not low delivery) permits tile ON to reassert
    // the same command within the original time and energy envelope.
    decision.slot = active;
    decision.watts = active.watts;
    return 'ready';
  }
  if (host.delivery?.charge) return 'skip';
  stop(host);
  if (!charge && !battery.readDelivery) return 'ready';
  if (charge) {
    const limit = battery.getSetting('max_grid_charge_power');
    if (!Number.isFinite(limit)) return 'skip';
    const watts = Math.fround(Math.min(limit, host.normalizedChargePowerKW * 1000, 6000));
    if (watts > limit || watts > host.normalizedChargePowerKW * 1000) return 'skip';
    if (!windowFor(start, Date.now(), budget, watts) || host.getStoreValue(KEY) > Date.now()) return 'skip';
    decision.watts = watts;
    // Reserve before dispatch so a restart or unknown write cannot replay this slot.
    if (host.reservingGrid) return 'active';
    host.reservingGrid = true;
    try {
      await host.setStoreValue(KEY, end);
    } finally {
      host.reservingGrid = false;
    }
    if (host.controlEpoch !== epoch || host.controlStopped) return 'skip';
  }
  const at = Date.now();
  const deadline = charge ? windowFor(start, at, budget, decision.watts) : end;
  if (!Number.isFinite(deadline) || deadline <= at) return 'skip';
  const slot = {
    reserve: decision.reserve, start, at, deadline, epoch, battery, handback, charge, budget, demand, grid: 0, out: 0, watts: decision.watts,
  };
  host.delivery = slot;
  decision.slot = slot;
  schedule(host, slot);
  return 'ready';
}

module.exports = {
  prepare, stop, settle, windowFor,
};
