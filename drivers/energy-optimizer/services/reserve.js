'use strict';

const { canGridCharge } = require('../strategy-execution-core');

const FLOOR = 10;
const REFILL = 9;
const CUTOFF = 8;

// Once charging starts the grid meter approaches zero. Keep NORMAL only
// with evidence of continued PV charging, never on a forecast alone.
function solarSurplus(host, inputs) {
  if (!inputs?.battery || !inputs.current()) return false;
  const { solar, grid, chargeW } = inputs;
  const tolerance = Math.max(1, host.getSettingOrDefault('grid_tolerance_w', 50));
  if (!Number.isFinite(solar) || solar <= host.getSettingOrDefault('pv_detection_w', 50)
    || !Number.isFinite(grid) || !Number.isFinite(chargeW) || chargeW < -tolerance) return false;
  return grid <= -tolerance || (grid <= tolerance && chargeW - grid >= tolerance && chargeW > 0);
}

function protect(decision, soc, capacity, target, attempted, floor = FLOOR, surplus = false) {
  if (decision.mode === 'IDLE' || !Number.isFinite(soc) || soc > floor) return decision;
  const { intervalIndex } = decision;
  if (soc <= CUTOFF) {
    return {
      intervalIndex, mode: 'NORMAL', handback: true, reason: 'Reserve: native RCT recovery',
    };
  }
  if (surplus && decision.mode !== 'CHARGE') {
    return {
      intervalIndex, mode: 'NORMAL', reserve: true, reason: 'Reserve: measured PV surplus',
    };
  }
  if (!attempted && canGridCharge(soc, target)) {
    if (decision.mode === 'CHARGE' && decision.plannedGridEnergyKWh > 0) return decision;
    if (soc <= floor - 1 && Number.isFinite(capacity) && capacity > 0 && target >= floor) {
      return {
        intervalIndex,
        mode: 'CHARGE',
        reserve: true,
        plannedGridEnergyKWh: (capacity * (floor - soc)) / 100,
        reason: `Reserve: bounded grid refill to ${floor}%`,
      };
    }
  }
  return {
    intervalIndex, mode: 'CONSTANT', reserve: true, reason: 'Reserve: prevent discharge',
  };
}

module.exports = {
  FLOOR, REFILL, CUTOFF, protect, solarSurplus,
};
