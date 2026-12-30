'use strict';

const evidence = require('./charge-evidence');

const { INTERVAL_MINUTES } = require('../constants');

const SAMPLE_MS = 5000;
const MAX_GAP_MS = 60000;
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
  if (slot.watchdog) host.homey.clearTimeout(slot.watchdog);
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
function record(host, slot, reason) {
  // Cover the final fraction by holding only the last recent pair.
  if (reason === 'Delivery deadline' && !slot.gap && slot.last && slot.deadline > slot.at
    && slot.deadline - slot.at <= SAMPLE_MS) {
    account(slot, { ...slot.last, at: slot.deadline });
  }
  const {
    epoch, charge, budget, demand, grid, out, at, start,
  } = slot;
  const current = () => epoch === host.controlEpoch && !host.controlStopped && !host.deleted;
  if (!current()) return undefined;
  const report = {
    reason,
    start,
    through: at,
    diagnostics: {
      polls: slot.polls || 0,
      maxQueueMs: slot.maxQueueMs || 0,
      maxPairMs: slot.maxPairMs || 0,
      lastFailure: slot.lastFailure || null,
      lastRecoveryMs: slot.lastRecoveryMs ?? null,
      pending: slot.trace ? { ...slot.trace, elapsedMs: Date.now() - slot.trace.started } : null,
    },
    missedSamples: slot.misses || 0,
    unobservedMs: (slot.unobserved || 0) + (slot.gap ? Math.max(0, Math.min(Date.now(), slot.deadline) - at) : 0),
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
      ...report,
      reserve: Boolean(slot.reserve),
      watts: slot.watts,
      deadline: slot.deadline,
      measured: Boolean(slot.measured),
      lastPair: slot.last || null,
    }];
  }
  return true;
}

async function settle(host, slot, reason, released = false) {
  if (!record(host, slot, reason)) return;
  const {
    battery, epoch, charge, budget, demand, grid, out, at,
  } = slot;
  const current = () => epoch === host.controlEpoch && !host.controlStopped && !host.deleted;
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
  // Only fresh paired power readings renew this timer. A pending read
  // cannot block the release request. The original slot alarm stays armed.
  const arm = () => {
    if (!slot.charge) return;
    if (slot.watchdog) host.homey.clearTimeout(slot.watchdog);
    const until = slot.at + MAX_GAP_MS;
    if (until >= slot.deadline) return;
    slot.watchdog = host.homey.setTimeout(() => {
      if (host.delivery !== slot || until !== slot.at + MAX_GAP_MS) return;
      slot.gap = true;
      finish(host, slot, 'Meter unavailable').catch(fail);
    }, Math.max(0, until - Date.now()));
  };
  const poll = async () => {
    if (host.delivery !== slot || Date.now() >= slot.deadline) return;
    try {
      slot.polls = (slot.polls || 0) + 1;
      const trace = { started: Date.now(), phase: 'read' };
      slot.trace = trace;
      const sample = await slot.battery.readDelivery(trace, () => host.delivery === slot
        && Date.now() < slot.deadline && (!slot.charge || Date.now() - slot.at < MAX_GAP_MS));
      slot.maxQueueMs = Math.max(slot.maxQueueMs || 0, trace.queueMs || 0);
      slot.maxPairMs = Math.max(slot.maxPairMs || 0, sample.span || 0);
      if (host.delivery !== slot) return;
      if (Date.now() >= slot.deadline || sample.at >= slot.deadline) {
        await finish(host, slot, 'Delivery deadline');
        return;
      }
      const now = Date.now();
      if (slot.charge && (now - slot.at >= MAX_GAP_MS || sample.at < slot.at || sample.at > now)) {
        slot.gap = true;
        await finish(host, slot, 'Meter unavailable');
        return;
      }
      if (slot.charge && (!Number.isFinite(sample.at) || now - sample.at > SAMPLE_MS
        || sample.span > SAMPLE_MS || !Number.isFinite(sample.gridW) || !Number.isFinite(sample.batteryW))) {
        throw new Error('Invalid delivery pair');
      }
      if (slot.charge && (slot.gap || sample.at - slot.at > 2 * SAMPLE_MS)) {
        // Never credit an unobserved period as delivered energy. Reserve
        // the missing period against the budget separately.
        slot.lastRecoveryMs = sample.at - slot.at;
        slot.unobserved = (slot.unobserved || 0) + sample.at - slot.at;
        slot.at = sample.at;
        slot.confirmations = 0;
        slot.gap = false;
      }
      slot.trace = null;
      account(slot, sample);
      arm();
      try {
        evidence.observe(host, slot, sample);
      } catch (error) {
        host.error('Charge observation failed', error);
      }
    } catch (error) {
      if (host.delivery !== slot) return;
      const message = error?.message || '';
      const type = message.match(/^(Invalid delivery pair|Receive timed out|Max retries reached|Delivery source changed|Expired delivery read)/);
      slot.lastFailure = { ...slot.trace, at: Date.now(), cause: type?.[1] || String(error?.code || 'read_error').slice(0, 32) };
      slot.trace = null;
      const transient = /^(Invalid delivery pair|Receive timed out|Max retries reached)/.test(error?.message)
        || error?.code === 'RCT_DELIVERY_SOCKET_ROTATED'
        || error?.code === 'ETIMEDOUT';
      if (Date.now() >= slot.deadline) {
        await finish(host, slot, 'Delivery deadline');
        return;
      }
      if (slot.charge && transient && Date.now() - slot.at < MAX_GAP_MS && Date.now() < slot.deadline) {
        slot.gap = true;
        slot.misses = (slot.misses || 0) + 1;
        if (slot.misses === 1) host.log('Delivery measurement gap', slot.lastFailure);
        slot.confirmations = 0;
        slot.timer = host.homey.setTimeout(() => poll().catch(fail), 2000);
        return;
      }
      host.error('Meter unavailable', error);
      await finish(host, slot, 'Meter unavailable');
      return;
    }
    if (slot.charge && slot.grid + ((slot.unobserved || 0) * slot.watts) / W_MS_PER_KWH >= slot.budget) {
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
    arm();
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
    if (!active.running || active.gap || await battery.matchesGridCharge(active.watts)) return 'active';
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
  prepare, stop, record, settle, windowFor,
};
