'use strict';

const { DEFAULT_TARGET_SOC, SOLAR_FEED_IN_TARIFF_EUR_PER_KWH } = require('./constants');

/**
 * Strategy execution logic - pure functions for battery mode decisions
 * This module determines what battery mode should be active based on
 * current conditions without performing actual device I/O.
 */

// Battery modes
const BATTERY_MODE = {
  CHARGE: 'CHARGE', // Charge from grid active
  NORMAL: 'NORMAL', // Feed house load from 1st solar, 2nd battery, 3rd grid
  CONSTANT: 'CONSTANT', // Prevent battery discharge (solar excess still charges battery)
  IDLE: 'IDLE', // No action needed
};

function canGridCharge(soc, target) {
  return Number.isFinite(target) && target <= 100 && soc < target;
}

/**
 * Find the index of the current interval in the price cache
 * @param {Date} now - Current timestamp
 * @param {Array} priceCache - Array of price intervals
 * @param {number} intervalMinutes - Duration of each interval
 * @returns {number} Index of current interval, or -1 if not found
 */
function findCurrentIntervalIndex(now, priceCache, intervalMinutes = 15) {
  for (let i = 0; i < priceCache.length; i++) {
    const start = new Date(priceCache[i].startsAt);
    const end = new Date(start.getTime() + intervalMinutes * 60 * 1000);

    if (now >= start && now < end) {
      return i;
    }
  }

  return -1;
}

/**
 * Check if battery mode has changed
 * @param {string} newMode - New battery mode
 * @param {string} lastMode - Previous battery mode
 * @returns {boolean} True if mode has changed
 */
function hasModeChanged(newMode, lastMode) {
  return newMode !== lastMode && lastMode !== null;
}

function getPlannedGridEnergyKWh(interval) {
  if (!interval || typeof interval !== 'object') return 0;
  if (Number.isFinite(interval.plannedGridEnergyKWh)) return interval.plannedGridEnergyKWh;
  if (Array.isArray(interval.plannedChargeParts)) {
    return interval.plannedChargeParts
      .filter((part) => part && part.source === 'grid')
      .reduce((sum, part) => sum + (Number.isFinite(part.energyKWh) ? part.energyKWh : 0), 0);
  }
  if (interval.plannedEnergySource === 'grid' && Number.isFinite(interval.plannedEnergyKWh)) {
    return interval.plannedEnergyKWh;
  }
  return 0;
}

function getFutureCheapGridChargeReservation(strategy, currentStartMs, feedInTariff) {
  if (!Array.isArray(strategy?.chargeIntervals) || !Number.isFinite(currentStartMs)) {
    return { energyKWh: 0, cheapestPrice: null };
  }

  return strategy.chargeIntervals.reduce((result, interval) => {
    if (!interval || typeof interval !== 'object' || !interval.startsAt) return result;

    const intervalMs = new Date(interval.startsAt).getTime();
    if (!Number.isFinite(intervalMs) || intervalMs <= currentStartMs) return result;

    const plannedGridEnergyKWh = getPlannedGridEnergyKWh(interval);
    const intervalPrice = Number.isFinite(interval.total) ? interval.total : null;
    if (!(plannedGridEnergyKWh > 0) || !(intervalPrice < feedInTariff)) return result;

    return {
      energyKWh: result.energyKWh + plannedGridEnergyKWh,
      cheapestPrice: result.cheapestPrice === null ? intervalPrice : Math.min(result.cheapestPrice, intervalPrice),
    };
  }, { energyKWh: 0, cheapestPrice: null });
}

/**
 * Determine battery mode based on current conditions
 * @param {Object} params - Decision parameters
 * @param {Date} params.now - Current timestamp
 * @param {Array} params.priceCache - Array of price intervals with startsAt
 * @param {Object} params.strategy - Current optimization strategy
 * @param {number} params.gridPower - Current grid power in W (negative = solar export)
 * @param {number} params.solarProductionW - Current solar production power in W (>= 0)
 * @param {string} params.lastMode - Previous battery mode for hysteresis
 * @param {Object} params.thresholds - Grid power thresholds
 * @param {number} params.intervalMinutes - Interval duration (default 15)
 * @returns {Object} { mode: string, intervalIndex: number, reason: string }
 */
function decideBatteryMode(params) {
  const {
    now,
    priceCache,
    strategy,
    gridPower = 0,
    solarProductionW = null,
    lastMode = null,
    currentSocPercent = null,
    targetSocPercent = DEFAULT_TARGET_SOC,
    minSocThresholdPercent = null,
    sunrisePriority = null,
    thresholds = { solarThreshold: -300, consumptionThreshold: 300 },
    intervalMinutes = 15,
  } = params;

  if (!Number.isFinite(currentSocPercent) || currentSocPercent < 0 || currentSocPercent > 100) {
    return {
      mode: BATTERY_MODE.NORMAL, intervalIndex: -1, handback: true, reason: 'Unknown SoC → NORMAL (RCT defaults)',
    };
  }

  // Validate inputs
  if (!now || !(now instanceof Date)) {
    return { mode: BATTERY_MODE.IDLE, intervalIndex: -1, reason: 'Invalid timestamp' };
  }

  if (!priceCache || !Array.isArray(priceCache) || priceCache.length === 0) {
    return { mode: BATTERY_MODE.IDLE, intervalIndex: -1, reason: 'No price data available' };
  }

  if (!strategy) {
    return { mode: BATTERY_MODE.IDLE, intervalIndex: -1, reason: 'No strategy available' };
  }

  // Find current interval index
  const currentIntervalIndex = findCurrentIntervalIndex(now, priceCache, intervalMinutes);

  if (currentIntervalIndex === -1) {
    return {
      mode: BATTERY_MODE.IDLE,
      intervalIndex: -1,
      reason: 'Current time not in any price interval',
    };
  }

  const currentStartsAt = priceCache[currentIntervalIndex]?.startsAt;
  const currentStartMs = currentStartsAt ? new Date(currentStartsAt).getTime() : NaN;

  const matchesCurrentInterval = (plannedInterval) => {
    if (!plannedInterval || typeof plannedInterval !== 'object') return false;
    if (plannedInterval.startsAt) {
      const plannedMs = new Date(plannedInterval.startsAt).getTime();
      return Number.isFinite(currentStartMs) && plannedMs === currentStartMs;
    }
    // Backwards compatibility: older strategies/tests only provide index
    return plannedInterval.index === currentIntervalIndex;
  };

  // Check if current interval is a planned charge slot
  const chargeIntervals = (strategy.chargeIntervals && Array.isArray(strategy.chargeIntervals))
    ? strategy.chargeIntervals
    : [];

  const matchedChargeInterval = chargeIntervals.find(matchesCurrentInterval) || null;
  const shouldCharge = Boolean(matchedChargeInterval);

  // Check if current interval is a planned discharge slot
  const shouldDischarge = strategy.dischargeIntervals
    && Array.isArray(strategy.dischargeIntervals)
    && strategy.dischargeIntervals.some(matchesCurrentInterval);

  const isLowSoc = (typeof currentSocPercent === 'number' && Number.isFinite(currentSocPercent))
    && (typeof minSocThresholdPercent === 'number' && Number.isFinite(minSocThresholdPercent))
    && currentSocPercent <= minSocThresholdPercent;

  const SOLAR_START_THRESHOLD_W = 50;
  const SOLAR_HEADROOM_RESERVATION_THRESHOLD_W = 300;
  const isSolarActive = (typeof solarProductionW === 'number' && Number.isFinite(solarProductionW))
    && solarProductionW > SOLAR_START_THRESHOLD_W;
  const solarThreshold = (thresholds && Number.isFinite(thresholds.solarThreshold)) ? thresholds.solarThreshold : -300;
  const consumptionThreshold = (thresholds && Number.isFinite(thresholds.consumptionThreshold)) ? thresholds.consumptionThreshold : 300;

  // Priority 1: Charge interval
  if (shouldCharge) {
    const EPS_KWH = 0.001;
    const SOLAR_ONLY_CONSTANT_MAX_AGE_MINUTES = 30;
    const plannedGridEnergyKWh = (() => {
      if (!matchedChargeInterval || typeof matchedChargeInterval !== 'object') return null;
      if (Number.isFinite(matchedChargeInterval.plannedGridEnergyKWh)) return matchedChargeInterval.plannedGridEnergyKWh;
      if (Array.isArray(matchedChargeInterval.plannedChargeParts)) {
        return matchedChargeInterval.plannedChargeParts
          .filter((p) => p && p.source === 'grid')
          .reduce((sum, p) => sum + (Number.isFinite(p.energyKWh) ? p.energyKWh : 0), 0);
      }
      // Some callers might provide a flattened plannedEnergySource
      if (matchedChargeInterval.plannedEnergySource === 'grid' && Number.isFinite(matchedChargeInterval.plannedEnergyKWh)) {
        return matchedChargeInterval.plannedEnergyKWh;
      }
      return null;
    })();

    const plannedSolarEnergyKWh = (() => {
      if (!matchedChargeInterval || typeof matchedChargeInterval !== 'object') return null;
      if (Number.isFinite(matchedChargeInterval.plannedSolarEnergyKWh)) return matchedChargeInterval.plannedSolarEnergyKWh;
      if (Array.isArray(matchedChargeInterval.plannedChargeParts)) {
        return matchedChargeInterval.plannedChargeParts
          .filter((p) => p && p.source === 'solar')
          .reduce((sum, p) => sum + (Number.isFinite(p.energyKWh) ? p.energyKWh : 0), 0);
      }
      if (matchedChargeInterval.plannedEnergySource === 'solar' && Number.isFinite(matchedChargeInterval.plannedEnergyKWh)) {
        return matchedChargeInterval.plannedEnergyKWh;
      }
      return null;
    })();

    const hasPlannedGridCharge = Number.isFinite(plannedGridEnergyKWh) && plannedGridEnergyKWh > EPS_KWH;
    const hasPlannedSolarCharge = Number.isFinite(plannedSolarEnergyKWh) && plannedSolarEnergyKWh > EPS_KWH;
    const matchedIntervalStartMs = matchedChargeInterval?.startsAt
      ? new Date(matchedChargeInterval.startsAt).getTime()
      : NaN;
    const intervalAgeMinutes = Number.isFinite(matchedIntervalStartMs)
      ? ((now.getTime() - matchedIntervalStartMs) / (60 * 1000))
      : null;

    // Battery_Mode.CHARGE must only be used for charging from grid.
    // Backwards compatibility: if the strategy doesn't specify sources, assume it is a grid-charge slot.
    if (hasPlannedGridCharge || (!hasPlannedSolarCharge && !hasPlannedGridCharge)) {
      if (!canGridCharge(currentSocPercent, targetSocPercent)) {
        return {
          mode: BATTERY_MODE.NORMAL,
          intervalIndex: currentIntervalIndex,
          handback: true,
          reason: `Grid target reached or invalid (SoC ${currentSocPercent}%, target ${targetSocPercent}%) → NORMAL (RCT defaults)`,
        };
      }
      return {
        mode: BATTERY_MODE.CHARGE,
        plannedGridEnergyKWh,
        intervalIndex: currentIntervalIndex,
        reason: `Planned grid charge interval (price: ${priceCache[currentIntervalIndex]?.total?.toFixed(4)} €/kWh)`,
      };
    }

    // Planned solar-only charging: no special mode needed.
    // Real-world behavior can differ by inverter/firmware; ensure PV can start/run by allowing NORMAL when PV is active.
    if (sunrisePriority && sunrisePriority.active) {
      return {
        mode: BATTERY_MODE.NORMAL,
        intervalIndex: currentIntervalIndex,
        reason: `Planned solar-only charge in sunrise window (source: ${sunrisePriority.source || 'fallback'}) → NORMAL to avoid morning lock`,
      };
    }

    if (Number.isFinite(intervalAgeMinutes) && intervalAgeMinutes > Math.max(intervalMinutes, SOLAR_ONLY_CONSTANT_MAX_AGE_MINUTES)) {
      return {
        mode: BATTERY_MODE.NORMAL,
        intervalIndex: currentIntervalIndex,
        reason: `Planned solar-only charge interval is stale (${intervalAgeMinutes.toFixed(1)} min old) → NORMAL`,
      };
    }

    if (isSolarActive) {
      return {
        mode: BATTERY_MODE.NORMAL,
        intervalIndex: currentIntervalIndex,
        reason: `Planned solar-only charge (PV ${solarProductionW.toFixed(0)} W > ${SOLAR_START_THRESHOLD_W} W) → NORMAL to ensure PV operation`,
      };
    }
    return {
      mode: BATTERY_MODE.CONSTANT,
      intervalIndex: currentIntervalIndex,
      reason: 'Planned solar-only charge (no grid charge planned) → CONSTANT to prevent discharge',
    };
  }

  // Priority 2: Discharge interval (expensive hour)
  if (shouldDischarge) {
    if (isLowSoc) {
      return {
        mode: BATTERY_MODE.NORMAL,
        intervalIndex: currentIntervalIndex,
        reason: `Low SoC (${currentSocPercent.toFixed(1)}% <= ${minSocThresholdPercent.toFixed(1)}%) → NORMAL (RCT manages battery protection)`,
      };
    }
    return {
      mode: BATTERY_MODE.NORMAL,
      intervalIndex: currentIntervalIndex,
      reason: `Planned discharge interval (price: ${priceCache[currentIntervalIndex]?.total?.toFixed(4)} €/kWh)`,
    };
  }

  if (sunrisePriority && sunrisePriority.active) {
    const source = sunrisePriority.source || 'fallback';
    const sunriseLabel = Number.isFinite(sunrisePriority.sunriseMinutes)
      ? `${Math.floor(sunrisePriority.sunriseMinutes / 60).toString().padStart(2, '0')}:${(sunrisePriority.sunriseMinutes % 60).toString().padStart(2, '0')}`
      : 'n/a';
    return {
      mode: BATTERY_MODE.NORMAL,
      intervalIndex: currentIntervalIndex,
      reason: `Sunrise priority window active (source: ${source}, sunrise: ${sunriseLabel}) → NORMAL to prevent PV lock-out`,
    };
  }

  const availableCapacityToTargetKWh = Number.isFinite(strategy?.batteryStatus?.availableCapacityToTarget)
    ? strategy.batteryStatus.availableCapacityToTarget
    : (Number.isFinite(strategy?.batteryStatus?.availableCapacity) ? strategy.batteryStatus.availableCapacity : null);
  const futureCheapGridReservation = getFutureCheapGridChargeReservation(
    strategy,
    currentStartMs,
    SOLAR_FEED_IN_TARIFF_EUR_PER_KWH,
  );
  const hasGridPowerForReservation = typeof gridPower === 'number' && Number.isFinite(gridPower);
  const isExportingNow = hasGridPowerForReservation && gridPower <= solarThreshold;
  const shouldReserveHeadroomForCheapGridCharge = isSolarActive
    && solarProductionW >= SOLAR_HEADROOM_RESERVATION_THRESHOLD_W
    && Number.isFinite(availableCapacityToTargetKWh)
    && futureCheapGridReservation.energyKWh > 0.001
    && availableCapacityToTargetKWh + 0.001 < futureCheapGridReservation.energyKWh
    && !isExportingNow;

  // Priority 3: Default interval
  // When PV is active, switch between NORMAL and CONSTANT based on gridPower thresholds
  // to avoid feeding excess solar into the grid while still preventing discharge when importing.
  if (isSolarActive) {
    const hasGridPower = typeof gridPower === 'number' && Number.isFinite(gridPower);

    if (!hasGridPower) {
      return {
        mode: BATTERY_MODE.NORMAL,
        intervalIndex: currentIntervalIndex,
        reason: `PV active (${solarProductionW.toFixed(0)} W) but grid telemetry unavailable → NORMAL to avoid blocking solar charging`,
      };
    }

    if (shouldReserveHeadroomForCheapGridCharge) {
      return {
        mode: BATTERY_MODE.CONSTANT,
        intervalIndex: currentIntervalIndex,
        reason: `PV active (${solarProductionW.toFixed(0)} W) but reserving ${futureCheapGridReservation.energyKWh.toFixed(2)} kWh headroom for future grid charging below feed-in tariff (min ${futureCheapGridReservation.cheapestPrice?.toFixed(4)} €/kWh < ${SOLAR_FEED_IN_TARIFF_EUR_PER_KWH.toFixed(4)} €/kWh)`,
      };
    }

    if (hasGridPower && gridPower <= solarThreshold) {
      return {
        mode: BATTERY_MODE.NORMAL,
        intervalIndex: currentIntervalIndex,
        reason: `PV active (${solarProductionW.toFixed(0)} W) and exporting (gridPower ${gridPower.toFixed(0)} W <= ${solarThreshold} W) → NORMAL to reduce feed-in`,
      };
    }

    if (hasGridPower && gridPower >= consumptionThreshold) {
      return {
        mode: BATTERY_MODE.CONSTANT,
        intervalIndex: currentIntervalIndex,
        reason: `PV active (${solarProductionW.toFixed(0)} W) and importing (gridPower ${gridPower.toFixed(0)} W >= ${consumptionThreshold} W) → CONSTANT to prevent discharge`,
      };
    }

    // Hysteresis/deadband: keep last mode to avoid flapping.
    if (lastMode === BATTERY_MODE.NORMAL || lastMode === BATTERY_MODE.CONSTANT) {
      return {
        mode: lastMode,
        intervalIndex: currentIntervalIndex,
        reason: `PV active (${solarProductionW.toFixed(0)} W) and gridPower within deadband → keep ${lastMode}`,
      };
    }

    return {
      mode: BATTERY_MODE.NORMAL,
      intervalIndex: currentIntervalIndex,
      reason: `PV active (${solarProductionW.toFixed(0)} W) → NORMAL (no prior mode for hysteresis)`,
    };
  }

  // No PV signal available or PV not active: keep safe default (prevent discharge).
  return {
    mode: BATTERY_MODE.CONSTANT,
    intervalIndex: currentIntervalIndex,
    reason: `Default interval (gridPower ${Number.isFinite(gridPower) ? gridPower.toFixed(0) : 'n/a'} W) → CONSTANT to prevent discharge`,
  };
}

module.exports = {
  canGridCharge,
  decideBatteryMode,
  findCurrentIntervalIndex,
  hasModeChanged,
  BATTERY_MODE,
};
