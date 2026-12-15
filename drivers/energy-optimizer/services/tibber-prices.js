'use strict';

const { createPriceRecovery } = require('../price-recovery-core');
const { DEFAULT_DAILY_FETCH_HOUR, INTERVAL_MINUTES } = require('../constants');

// Keep the transport side-effect free: even a late JSON body cannot update Homey.
async function loadPrices(host, tibberHomeId) {
  const tibberToken = host.getSettingOrDefault('tibber_token', '');
  const query = `
      {
        viewer {
          homes {
            id
            currentSubscription {
              priceInfo(resolution: QUARTER_HOURLY) {
                today { startsAt total }
                tomorrow { startsAt total }
              }
            }
          }
        }
      }
    `;

  const response = await host._fetchWithRetry('https://api.tibber.com/v1-beta/gql', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${tibberToken}`,
    },
    body: JSON.stringify({ query }),
  }, {
    timeoutMs: 12000,
    maxAttempts: 3,
    baseDelayMs: 1000,
    maxDelayMs: 15000,
  });

  if (!response.ok) {
    throw new Error(`Tibber API error: ${response.status} ${response.statusText}`);
  }

  const data = await response.json();

  // Validate response structure
  if (!data || !data.data || !data.data.viewer || !Array.isArray(data.data.viewer.homes)) {
    throw new Error('Unexpected Tibber API response format');
  }

  if (data.errors) {
    throw new Error('Tibber API errors');
  }

  const home = data.data.viewer.homes.find((h) => h.id === tibberHomeId);

  if (!home) {
    throw new Error(host.homey.__('error.home_not_found'));
  }

  const { priceInfo } = home.currentSubscription;
  return [...(priceInfo.today || []), ...(priceInfo.tomorrow || [])];
}

function session(host) {
  const home = host.getSettingOrDefault('tibber_home_id', '');
  const hour = host.getSettingOrDefault('daily_fetch_hour', DEFAULT_DAILY_FETCH_HOUR);
  const zone = host.homey.clock.getTimezone();
  const previous = host.priceSession;
  if (!previous || previous.home !== home || previous.hour !== hour || previous.zone !== zone
    || previous.epoch !== host.controlEpoch) {
    host.priceCache = [];
    host.priceSession = {
      home, hour, zone, epoch: host.controlEpoch, recovery: createPriceRecovery(zone, hour),
    };
  }
  return host.priceSession;
}

function project(host, run, state) {
  // Keep the entire merge in recovery. Do not feed disjoint optional
  // tomorrow slots into the solver before the daily fetch hour.
  const gap = state.cache.findIndex((entry, i) => Date.parse(entry.startsAt)
    !== state.start + i * INTERVAL_MINUTES * 60000);
  host.priceCache = state.complete && gap >= 0 ? state.cache.slice(0, gap) : state.cache;
  run.hiddenFrom = state.complete && gap >= 0 ? Date.parse(state.cache[gap].startsAt) : null;
}

function coverage(host) {
  if (!host.priceSession && !host.refreshPriceSettings) return null;
  const run = session(host);
  const state = run.recovery.inspect(Date.now());
  // A poll can skip the entire gap. Reveal the retained suffix without
  // changing indexes of a still-current projection on every control check.
  if (state.complete && run.hiddenFrom != null && state.start >= run.hiddenFrom) {
    project(host, run, state);
    run.degraded = true;
    run.recoveredSlot = state.start;
  }
  return state;
}

async function fetchPricesFromTibber(host) {
  if (host.controlStopped || host.deleted) return false;
  const run = session(host);
  const request = run.recovery.begin(Date.now());
  if (!request) return false;

  let entries = [];
  let timer;
  try {
    // Includes retry sleeps and response.json(), even when abort is ignored.
    entries = await Promise.race([
      loadPrices(host, run.home),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve([]), 45000);
      }),
    ]);
  } catch (error) {
    if (host.priceSession === run) host.error('Tibber price request failed');
  } finally {
    clearTimeout(timer);
    run.recovery.finish(request, entries, Date.now());
  }
  if (host.controlStopped || host.deleted || host.priceSession !== run || session(host) !== run) return false;
  const state = run.recovery.inspect(Date.now());
  project(host, run, state);
  return state.complete;
}

module.exports = { fetchPricesFromTibber, coverage };
