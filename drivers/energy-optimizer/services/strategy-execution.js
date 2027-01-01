'use strict';

const policy = require('../../../lib/settings-policy');

const { slotStart } = require('../price-recovery-core');

const reserve = require('./reserve');
const delivery = require('./slot-delivery');
const { decideBatteryMode, BATTERY_MODE, canGridCharge } = require('../strategy-execution-core');
const {
  INTERVAL_MINUTES,
  DEFAULT_TARGET_SOC,
} = require('../constants');
const {
  getMinutesSinceMidnightInTimeZone,
  resolveSunriseEstimate,
  isMinuteInWindow,
} = require('../sunrise-core');

const pvThreshold = (host) => host.getSettingOrDefault('pv_detection_w', 50);
const PV_KICKSTART_DURATION_MS = 5 * 60 * 1000; // 5 minutes
const PV_KICKSTART_WINDOW_END_MIN = 11 * 60 + 30; // 11:30 Europe/Berlin
const PV_KICKSTART_RECOVERY_WINDOW_END_MIN = 14 * 60; // 14:00 Europe/Berlin
const PV_KICKSTART_RETRY_COOLDOWN_MS = 20 * 60 * 1000; // 20 minutes
const PV_KICKSTART_MAX_ATTEMPTS_PER_DAY = 4;
const PV_KICKSTART_RECOVERY_MIN_PEAK_W = 300;

function localDateKey(host, date) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: policy.zone(host),
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);

  const year = parts.find((p) => p.type === 'year')?.value;
  const month = parts.find((p) => p.type === 'month')?.value;
  const day = parts.find((p) => p.type === 'day')?.value;
  return `${year}-${month}-${day}`;
}

function localMinutes(host, date) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: policy.zone(host),
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);

  const hour = parseInt(parts.find((p) => p.type === 'hour')?.value, 10);
  const minute = parseInt(parts.find((p) => p.type === 'minute')?.value, 10);

  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return null;
  return hour * 60 + minute;
}

function cancelKickstart(host) {
  if (!host.pvKickstart) return;
  host.homey.clearTimeout(host.pvKickstart.timer);
  host.pvKickstart = null;
}

function scheduleKickstart(host, epoch, slot) {
  const attempt = {};
  host.pvKickstart = attempt;
  attempt.timer = host.homey.setTimeout(async () => {
    attempt.expired = true;
    const current = () => host.pvKickstart === attempt && host.controlEpoch === epoch
      && !host.controlStopped && !host.deleted && host.getCapabilityValue('onoff')
      && slotStart(Date.now()) === slot && !host.ownerRelease && !host.releasePending;
    try {
      if (!current()) return;
      // Use the plan at expiry, never the mode that preceded NORMAL.
      const plan = host.currentStrategy;
      const inputs = await host.decisionInputs();
      if (!current() || host.currentStrategy !== plan) return;
      if (!inputs || !inputs.current() || !plan || plan.invalid) {
        await host.invalidPlan(epoch);
        return;
      }
      await host.executeOptimizationStrategy(slot, inputs, attempt);
    } catch (error) {
      host.error('PV kickstart reassessment failed', error);
    } finally {
      if (host.pvKickstart === attempt) host.pvKickstart = null;
    }
  }, PV_KICKSTART_DURATION_MS);
  return attempt;
}

function shouldKickstartPv(host, now, solarProductionW, sunriseMinutes) {
  if (host.getSetting?.('pv_kickstart') === false) return false;
  const minutes = localMinutes(host, now);
  if (!Number.isFinite(minutes)) return false;

  const inMorningWindow = Number.isFinite(sunriseMinutes) && minutes >= sunriseMinutes
    && minutes <= PV_KICKSTART_WINDOW_END_MIN;
  const inRecoveryWindow = minutes > PV_KICKSTART_WINDOW_END_MIN && minutes <= PV_KICKSTART_RECOVERY_WINDOW_END_MIN;
  if (!inMorningWindow && !inRecoveryWindow) return false;

  if (!Number.isFinite(solarProductionW) || solarProductionW < 0) return false;

  const todayKey = localDateKey(host, now);
  if (host?.pvKickstartPeakDateKey !== todayKey) {
    host.pvKickstartPeakDateKey = todayKey;
    host.pvKickstartPeakWToday = 0;
  }
  host.pvKickstartPeakWToday = Math.max(host?.pvKickstartPeakWToday || 0, solarProductionW);
  if (solarProductionW > pvThreshold(host)) return false;

  if (host?.pvKickstartAttemptDateKey !== todayKey) {
    host.pvKickstartAttemptDateKey = todayKey;
    host.pvKickstartAttemptsToday = 0;
    host.pvKickstartLastTriggerMs = null;
  }

  const attemptsToday = Number.isFinite(host?.pvKickstartAttemptsToday) ? host.pvKickstartAttemptsToday : 0;
  const lastTriggerMs = Number.isFinite(host?.pvKickstartLastTriggerMs) ? host.pvKickstartLastTriggerMs : null;

  if (attemptsToday >= PV_KICKSTART_MAX_ATTEMPTS_PER_DAY) return false;

  if (Number.isFinite(lastTriggerMs) && (now.getTime() - lastTriggerMs) < PV_KICKSTART_RETRY_COOLDOWN_MS) {
    return false;
  }

  if (inRecoveryWindow && (host?.pvKickstartPeakWToday || 0) < PV_KICKSTART_RECOVERY_MIN_PEAK_W) {
    return false;
  }

  // Start when we were in CONSTANT (or just booted without last mode).
  return host?.lastBatteryMode === null || host?.lastBatteryMode === BATTERY_MODE.CONSTANT;
}

function getHomeyGeolocationSnapshot(host) {
  try {
    const manager = host?.homey?.geolocation;
    if (!manager) return null;

    const latitude = typeof manager.getLatitude === 'function' ? manager.getLatitude() : null;
    const longitude = typeof manager.getLongitude === 'function' ? manager.getLongitude() : null;
    const accuracy = typeof manager.getAccuracy === 'function' ? manager.getAccuracy() : null;

    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
      return null;
    }

    return {
      latitude,
      longitude,
      accuracy: Number.isFinite(accuracy) ? accuracy : null,
    };
  } catch (error) {
    return null;
  }
}

function getSunrisePriorityContext(host, now) {
  const geolocation = host?._sunriseGeolocation || getHomeyGeolocationSnapshot(host);
  const estimate = resolveSunriseEstimate({
    date: now,
    timeZone: policy.zone(host),
    geolocation,
    productionHistory: host?.productionHistory || {},
    intervalMinutes: INTERVAL_MINUTES,
  });

  const currentMinutes = getMinutesSinceMidnightInTimeZone(now, policy.zone(host));
  const sunriseMinutes = Number.isFinite(estimate?.minutes) ? estimate.minutes : null;
  if (!Number.isFinite(currentMinutes) || !Number.isFinite(sunriseMinutes)) {
    return {
      active: false,
      source: estimate?.source || 'none',
      sunriseMinutes,
      currentMinutes,
      startMinutes: null,
      endMinutes: null,
    };
  }

  const startMinutes = sunriseMinutes - 45;
  const endMinutes = sunriseMinutes + 120;

  return {
    active: isMinuteInWindow(currentMinutes, startMinutes, endMinutes),
    source: estimate.source,
    sunriseMinutes,
    currentMinutes,
    startMinutes,
    endMinutes,
  };
}

const SOC_MAX_AGE_MS = 10000;

function gridTarget(host) {
  return Number(host.getSettingOrDefault('target_soc', DEFAULT_TARGET_SOC));
}

async function sampleSoc(host, battery, fresh = false, activeSlot = null) {
  const sample = { started: Date.now(), fresh };
  if (activeSlot?.running && activeSlot.charge) {
    sample.fresh = true;
    sample.until = Math.min(activeSlot.deadline, sample.started + SOC_MAX_AGE_MS);
  }
  const epoch = host.controlEpoch;
  const { conn, lifecycle } = battery;
  const read = async () => {
    try {
      return await battery.readControlSoc(true, sample);
    } catch (error) {
      const now = Date.now();
      if (!['RCT_SOC_ROTATED_BEFORE_READ', 'RCT_SOC_RX_RECONNECTED'].includes(error?.code)
        || !activeSlot || host.delivery !== activeSlot
        || !activeSlot.running || !activeSlot.charge || now >= activeSlot.deadline
        || host.controlEpoch !== epoch || host.controlStopped || host.deleted || host.releasePending
        || battery !== host.controlledBattery || battery.deleted || battery.lifecycle !== lifecycle
        || !conn || battery.conn !== conn || !conn.conn || conn.conn.destroyed
        || now < sample.started || now - sample.started >= SOC_MAX_AGE_MS) throw error;
      // Discard all towers, retaining the original timeout and age limit.
      sample.retry = true;
      sample.fresh = true;
      return battery.readControlSoc(true, sample);
    }
  };
  let timer;
  try {
    const value = await Promise.race([
      read(),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), SOC_MAX_AGE_MS);
      }),
    ]);
    const { started } = sample;
    const age = Date.now() - started;
    if (age >= 0 && age < SOC_MAX_AGE_MS && Number.isFinite(value) && value >= 0 && value <= 100) {
      return { value, expires: started + SOC_MAX_AGE_MS };
    }
  } catch (error) {
    host.error('Control SoC unavailable', error);
  } finally {
    clearTimeout(timer);
  }
  return { value: null };
}

async function handback(host, epoch, reason) {
  if (host.controlStopped || host.controlEpoch !== epoch) return false;
  host.log(`${reason} → NORMAL: return optimizer override to RCT defaults`);
  const interrupted = host.delivery;
  await host.releaseOverride(true);
  if (host.controlStopped || host.controlEpoch !== epoch) return false;
  const pendingCharge = host.releasePending && interrupted?.running && interrupted.charge;
  // releaseOverride detached the slot. A later reconciliation cannot recover it.
  if (pendingCharge) {
    try {
      delivery.record(host, interrupted, reason);
    } catch (error) {
      host.error('Pending handback accounting failed', error);
    }
  }
  const releasedStatus = reason === 'Meter unavailable' ? 'status.grid_meter_stop' : 'status.battery_use_enabled';
  const key = host.releasePending ? 'status.release_pending' : releasedStatus;
  await host.setCapabilityValueIfChanged('optimizer_status', host.homey.__(key));
  if (pendingCharge || host.releasePending || host.controlStopped || host.controlEpoch !== epoch || host.delivery?.running) return false;
  host.lastBatteryMode = BATTERY_MODE.NORMAL;
  host.updateLiveEnergyState?.({ decisionMode: BATTERY_MODE.NORMAL, decisionReason: reason });
  if (interrupted?.running && interrupted.charge) {
    try {
      await delivery.settle(host, interrupted, reason, true);
    } catch (error) {
      host.error('Early delivery reconciliation failed', error);
    }
  }
  return true;
}

async function checkActiveSoc(host, epoch) {
  if (host.releasePending) return handback(host, epoch, 'Reconcile pending release');
  const activeMode = () => (host.delivery?.charge && host.delivery.running ? BATTERY_MODE.CHARGE : host.lastBatteryMode);
  const mode = activeMode();
  if (mode !== BATTERY_MODE.CHARGE && mode !== BATTERY_MODE.CONSTANT) return true;
  const { value } = await sampleSoc(host, host.controlledBattery, false, host.delivery);
  if (host.controlEpoch !== epoch || host.controlStopped || mode !== activeMode()) return false;
  if (value === null) {
    host.currentStrategy = null;
    return handback(host, epoch, 'Unknown SoC');
  }
  const target = gridTarget(host);
  if (value <= reserve.CUTOFF || (host.delivery?.reserve && mode === BATTERY_MODE.CHARGE && value >= policy.floor(host))) {
    return handback(host, epoch, 'Reserve boundary reached');
  }
  if (mode === BATTERY_MODE.CHARGE && !canGridCharge(value, target)) {
    return handback(host, epoch, `Grid target reached or invalid (SoC ${value}%, target ${target}%)`);
  }
  return true;
}

async function executeOptimizationStrategy(host, epoch, dispatchSlot = slotStart(Date.now()), inputs, attempt) {
  const initialPlan = host.currentStrategy;
  const current = () => host.controlEpoch === epoch && !host.controlStopped && !host.deleted
    && slotStart(Date.now()) === dispatchSlot
    && (!attempt || (host.pvKickstart === attempt && host.currentStrategy === initialPlan));
  if (!current()) return false;
  if (!attempt) cancelKickstart(host);
  const precedingRelease = host.ownerRelease;
  host.log('\n🔄 === EXECUTING OPTIMIZATION STRATEGY ===');
  let now = new Date();
  host.log(`Timestamp: ${now.toLocaleString('de-DE', { timeZone: policy.zone(host) })}`);

  if (host.controlStopped || (host.controlStopped == null && !host.getCapabilityValue('onoff'))) {
    host.log('⚠️ Optimizer is disabled, skipping execution');
    return false;
  }

  if (!host.currentStrategy || host.currentStrategy.invalid) {
    return host.invalidPlan(epoch);
  }

  host.log(`Strategy info: ${host.currentStrategy.chargeIntervals?.length || 0} charge intervals, ${host.currentStrategy.dischargeIntervals?.length || 0} discharge intervals`);

  // Keep UI in sync: next upcoming charge slot (not the first historical one)
  try {
    const nextChargeInterval = (host.currentStrategy.chargeIntervals || [])
      .filter((ci) => ci && ci.startsAt && new Date(ci.startsAt) >= now)
      .sort((a, b) => new Date(a.startsAt) - new Date(b.startsAt))[0];

    if (nextChargeInterval) {
      const nextCharge = new Date(nextChargeInterval.startsAt);
      const formattedTime = nextCharge.toLocaleString(host.homey.i18n.getLanguage(), {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        timeZone: policy.zone(host),
      });
      await host.setCapabilityValueIfChanged('next_charge_start', formattedTime);
    } else {
      await host.setCapabilityValueIfChanged('next_charge_start', host.homey.__('status.no_cheap_slots'));
    }
  } catch (error) {
    host.log(`⚠️ Could not update next_charge_start: ${error.message}`);
  }

  // Get grid power for decision making
  if (!current()) return false;
  const gridPower = inputs?.battery ? inputs.grid : await host.collectGridPower();
  if (!current()) return false;

  // Get solar production power (used to prevent PV start issues in CONSTANT)
  let solarProductionW = null;
  try {
    const solarDeviceId = typeof host.getSetting === 'function' ? host.getSetting('solar_device_id') : '';
    if (inputs?.battery) {
      solarProductionW = inputs.solar;
    } else if (solarDeviceId && solarDeviceId.trim() !== '') {
      const solarDevice = host.getDeviceById('solar-panel', solarDeviceId);
      if (solarDevice && solarDevice.hasCapability('measure_power')) {
        const value = solarDevice.getCapabilityValue('measure_power');
        solarProductionW = (typeof value === 'number' && Number.isFinite(value)) ? value : null;
        host.log(`   Solar production: ${Number.isFinite(solarProductionW) ? solarProductionW.toFixed(0) : 'n/a'} W`);
      } else {
        host.log('   ⚠️ Solar device found but no measure_power capability');
      }
    } else {
      host.log('   No solar device configured, solar telemetry unavailable');
    }
  } catch (error) {
    host.log(`   ⚠️ Could not read solar production: ${error.message}`);
    solarProductionW = null;
  }

  const batteryDeviceId = host.getSettingOrDefault('battery_device_id', '');
  const batteryDevice = host.getDeviceById('rct-power-storage-dc', batteryDeviceId);

  if (!batteryDevice) {
    await handback(host, epoch, 'Battery not found');
    throw new Error(host.homey.__('error.battery_not_found'));
  }
  if (inputs?.battery && (inputs.battery !== batteryDevice || !inputs.current())) return host.invalidPlan(epoch);
  const plan = host.currentStrategy;
  if (!plan || plan.invalid) return host.invalidPlan(epoch);
  const { value: currentSocPercent, expires } = await sampleSoc(host, batteryDevice, !inputs?.battery);
  if (!current() || host.currentStrategy !== plan) return false;
  if (currentSocPercent === null || (inputs?.battery && !inputs.current())) {
    if (inputs) {
      host.currentStrategy = null;
      if (!inputs.reserveOnly) host.lastOptimizationSlot = null;
    }
    const released = await handback(host, epoch, 'Unknown SoC');
    return !inputs && released;
  }
  now = new Date();
  const batteryPower = host.getCapabilitySafe(batteryDevice, 'measure_power');
  const minSocThresholdPercent = policy.floor(host);
  const sunrisePriority = getSunrisePriorityContext(host, now);
  if (sunrisePriority.active) {
    const hours = Math.floor(sunrisePriority.sunriseMinutes / 60).toString().padStart(2, '0');
    const minutes = (sunrisePriority.sunriseMinutes % 60).toString().padStart(2, '0');
    host.log(`   Sunrise priority window active (source=${sunrisePriority.source}, sunrise=${hours}:${minutes})`);
  }

  // Use pure function to decide battery mode
  let decision = decideBatteryMode({
    now,
    priceCache: host.priceCache,
    strategy: host.currentStrategy,
    gridPower,
    solarProductionW,
    lastMode: host.lastBatteryMode,
    currentSocPercent,
    targetSocPercent: gridTarget(host),
    minSocThresholdPercent,
    thresholds: {
      pvThreshold: pvThreshold(host),
      solarThreshold: -(host.getSettingOrDefault('grid_tolerance_w', 50)),
      consumptionThreshold: host.getSettingOrDefault('grid_tolerance_w', 50),
    },
    sunrisePriority,
    intervalMinutes: INTERVAL_MINUTES,
  });

  if (inputs?.reserveOnly && (decision.mode === BATTERY_MODE.IDLE || currentSocPercent > policy.floor(host))) return false;
  const base = inputs?.reserveOnly ? { mode: BATTERY_MODE.CONSTANT, intervalIndex: decision.intervalIndex } : decision;
  decision = reserve.protect(base, currentSocPercent, inputs?.capacity, gridTarget(host),
    host.getStoreValue?.('grid_attempt_until') > Date.now(), policy.floor(host), reserve.solarSurplus(host, inputs));

  // PV kickstart:
  // Some inverter setups won't start PV generation while in CONSTANT.
  // Observe high PV even outside CONSTANT so a later drop can justify recovery.
  const eligible = shouldKickstartPv(host, now, solarProductionW, sunrisePriority.sunriseMinutes);
  const kickstart = !decision.reserve && !attempt && decision.mode === BATTERY_MODE.CONSTANT && eligible;
  if (kickstart) {
    const minutes = localMinutes(host, now);
    const phaseLabel = Number.isFinite(minutes) && minutes > PV_KICKSTART_WINDOW_END_MIN
      ? 'recovery window'
      : 'morning window';

    decision = {
      ...decision,
      mode: BATTERY_MODE.NORMAL,
      reason: `PV kickstart (PV <= ${pvThreshold(host)} W, ${phaseLabel}, `
        + `attempt ${host.pvKickstartAttemptsToday + 1}/${PV_KICKSTART_MAX_ATTEMPTS_PER_DAY}) → NORMAL for ${Math.round(PV_KICKSTART_DURATION_MS / 60000)} min`,
    };
  }

  host.log(`Decision: ${decision.mode} (interval ${decision.intervalIndex})`);
  host.log(`Reason: ${decision.reason}`);

  if (typeof host.updateLiveEnergyState === 'function') {
    host.updateLiveEnergyState({
      gridPowerW: gridPower,
      solarPowerW: solarProductionW,
      batteryPowerW: (typeof batteryPower === 'number' && Number.isFinite(batteryPower)) ? batteryPower : null,
      decisionMode: decision.mode === BATTERY_MODE.IDLE ? decision.mode : null,
      decisionReason: decision.reason,
      source: 'strategy-execution',
      updatedAt: now.toISOString(),
    });
  }

  if (decision.mode === BATTERY_MODE.IDLE
    || (decision.intervalIndex >= 0 && !Number.isFinite(host.priceCache[decision.intervalIndex]?.total))) {
    return host.invalidPlan(epoch);
  }

  if (decision.handback) return handback(host, epoch, decision.reason);
  decision = {
    ...decision, socExpires: expires, dispatchSlot, inputs,
  };

  const recordMode = () => {
    host.lastBatteryMode = decision.mode;
    if (typeof host.updateLiveEnergyState === 'function') {
      host.updateLiveEnergyState({ decisionMode: decision.mode });
    }
  };
  let confirmed;
  const superseded = () => confirmed && (host.pvKickstart !== confirmed || confirmed.expired || !current());
  // Execute the decided mode
  try {
    // Older unquantified strategies retain their existing mode-only contract.
    if (decision.intervalIndex >= 0 && (decision.plannedGridEnergyKWh != null
      || decision.mode !== BATTERY_MODE.CHARGE || host.delivery)) {
      const result = await delivery.prepare(host, batteryDevice, decision, epoch, handback);
      if (!current()) return false;
      if (result === 'active') return true;
      if (result === 'skip' || host.currentStrategy !== plan) return handback(host, epoch, 'Slot unavailable');
    }
    // Prepare first so the wait consumes, never extends, the original budget.
    const release = host.ownerRelease || precedingRelease;
    if (release) {
      if (decision.slot) decision.slot.waitingForOwner = true;
      await release.done;
      if (host.controlStopped || host.deleted || host.controlEpoch !== epoch) return false;
      const valid = () => !release.cleanupFailed && current() && !host.ownerRelease && !host.releasePending && host.currentStrategy === plan
        && !plan.invalid && (!decision.slot || (host.delivery === decision.slot && Date.now() < decision.slot.deadline))
        && Date.now() < expires;
      if (!valid()) {
        if (decision.slot && host.delivery === decision.slot) delivery.stop(host);
        return false;
      }
      const fresh = await sampleSoc(host, batteryDevice, true);
      if (host.controlStopped || host.deleted || host.controlEpoch !== epoch) return false;
      if (!valid() || fresh.value === null || fresh.value <= reserve.CUTOFF
        || (decision.mode === BATTERY_MODE.NORMAL && fresh.value <= policy.floor(host))
        || (decision.reserve && decision.mode === BATTERY_MODE.CHARGE && fresh.value > currentSocPercent)
        || (decision.mode === BATTERY_MODE.CHARGE && !canGridCharge(fresh.value, gridTarget(host)))) {
        if (decision.slot && host.delivery === decision.slot) delivery.stop(host);
        return false;
      }
      if (decision.slot) decision.slot.waitingForOwner = false;
    }
    if (!current()) return false;
    if (kickstart) {
      // The physical change starts the deadline, not the subsequent Homey report.
      decision.kickstartSuperseded = superseded;
      decision.onKickstartConfirmed = () => {
        if (confirmed || !current() || host.currentStrategy !== plan || plan.invalid) return false;
        host.pvKickstartAttemptsToday = (host.pvKickstartAttemptsToday || 0) + 1;
        host.pvKickstartLastTriggerMs = Date.now();
        confirmed = scheduleKickstart(host, epoch, dispatchSlot);
        recordMode();
        return true;
      };
    }
    const applied = await host.applyBatteryMode(batteryDevice, decision, epoch);
    if (!current() || superseded()) return false;
    if (applied === false) {
      if (decision.slot && host.delivery === decision.slot) return handback(host, epoch, 'Interrupted slot');
      if (Date.now() >= expires) return handback(host, epoch, 'Expired SoC');
      return false;
    }

    if (!kickstart) recordMode();

    // Update battery status in current strategy (energy cost may have changed)
    await host.updateBatteryStatus(batteryDevice);
    return current();
  } catch (error) {
    if (superseded()) throw error;
    // A reporting failure after verified dispatch must not disarm the deadline.
    if (decision.slot && host.delivery === decision.slot
      && (!decision.slot.running || !decision.slot.charge || error.code === 'BATTERY_NOT_NORMAL')) delivery.stop(host);
    if (decision.slot?.charge && current() && error.code === 'BATTERY_NOT_NORMAL'
      && error.modeResult?.outcome === 'blocked' && error.modeResult.verified === 0) {
      await host.unsetStoreValue('grid_attempt_until');
    }
    host.error('Error executing optimization strategy:', error);
    try {
      await host.setCapabilityValueIfChanged('optimizer_status', `${host.homey.__('status.error')}: ${error.message}`);
    } catch (statusError) {
      host.error('Error reporting optimization failure:', statusError);
    }
    throw error;
  }
}

module.exports = {
  belowGridTarget: (host, value) => canGridCharge(value, gridTarget(host)),
  cancelKickstart,
  checkActiveSoc,
  sampleSoc,
  executeOptimizationStrategy,
};
