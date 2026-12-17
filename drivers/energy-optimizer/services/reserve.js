'use strict';

const { canGridCharge } = require('../strategy-execution-core');

const FLOOR = 10;
const REFILL = 9;
const CUTOFF = 8;

function protect(decision, soc, capacity, target, attempted, floor = FLOOR) {
  if (decision.mode === 'IDLE' || !Number.isFinite(soc) || soc > floor) return decision;
  const { intervalIndex } = decision;
  if (soc <= CUTOFF) {
    return {
      intervalIndex, mode: 'NORMAL', handback: true, reason: 'Reserve: native RCT recovery',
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
  FLOOR, REFILL, CUTOFF, protect,
};
