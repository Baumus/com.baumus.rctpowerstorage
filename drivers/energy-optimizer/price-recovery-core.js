'use strict';

const { INTERVAL_MINUTES } = require('./constants');

const SLOT = INTERVAL_MINUTES * 60000;

function slotStart(now) {
  return Math.floor(now / SLOT) * SLOT;
}

// One instance per Tibber home and optimizer run. Never persist pending work.
// This clock describes price coverage only; it cannot authorize battery writes.
function createPriceRecovery(timeZone, fetchHour) {
  const day = new Intl.DateTimeFormat('sv-SE', { timeZone });
  const hour = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', hourCycle: 'h23' });
  const prices = new Map();
  let failures = 0;
  let retryAt = 0;
  let lastSlot = -Infinity;
  let pending = null;

  function inspect(now) {
    const start = slotStart(now);
    const today = day.format(start);
    const requireTomorrow = Number(hour.format(now)) >= fetchHour;
    let end = start;
    while (day.format(end) === today) end += SLOT;
    if (requireTomorrow) {
      const tomorrow = day.format(end);
      while (day.format(end) === tomorrow) end += SLOT;
    }

    const cache = [];
    for (const [time, entry] of prices) {
      if (time < start) prices.delete(time);
      else cache.push({ ...entry });
    }
    cache.sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt));
    const complete = cache.length >= (end - start) / SLOT
      && cache.slice(0, (end - start) / SLOT).every((entry, i) => Date.parse(entry.startsAt) === start + i * SLOT);
    // A day rollover can remove a missing interval during backoff.
    if (complete) {
      failures = 0;
      retryAt = 0;
    }
    return {
      start,
      cache,
      complete,
      retryAt,
      fetchDue: !complete && !pending && now >= retryAt,
    };
  }

  function begin(now) {
    if (!inspect(now).fetchDue) return null;
    pending = { start: slotStart(now) };
    return pending;
  }

  // Settle failures as empty responses. A delayed request can populate future
  // prices, but never selects the slot at which the request was started.
  function finish(request, entries, now) {
    if (!request || request !== pending) return false;
    pending = null;
    const start = slotStart(now);
    for (const entry of Array.isArray(entries) ? entries : []) {
      if (!entry || !Number.isFinite(entry.total) || typeof entry.startsAt !== 'string'
        || !/(Z|[+-]\d\d:\d\d)$/.test(entry.startsAt)) continue;
      const time = Date.parse(entry.startsAt);
      if (time >= start && time < start + 52 * 3600000 && time % SLOT === 0) {
        prices.set(time, { startsAt: entry.startsAt, total: entry.total });
      }
    }
    if (!inspect(now).complete) {
      retryAt = now + Math.min(30, 2 ** failures) * 60000;
      failures = Math.min(5, failures + 1);
      return false;
    }
    return true;
  }

  // Call only after independent readiness and replanning for this exact slot.
  function claimSlot(plannedStart, now) {
    const { start, complete } = inspect(now);
    if (!complete || start !== plannedStart || start <= lastSlot) return false;
    lastSlot = start;
    return true;
  }

  return {
    inspect, begin, finish, claimSlot,
  };
}

module.exports = { createPriceRecovery, slotStart };
