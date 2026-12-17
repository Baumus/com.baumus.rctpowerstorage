'use strict';

const { canGridCharge } = require('../strategy-execution-core');

const FLOOR = 10;
const REFILL = 9;
const CUTOFF = 8;

function protect(decision, soc, capacity, target, attempted) {
  if (decision.mode === 'IDLE' || !Number.isFinite(soc) || soc > FLOOR) return decision;
  const { intervalIndex } = decision;
  if (soc <= CUTOFF) {
    return {
      intervalIndex, mode: 'NORMAL', handback: true, reason: 'Reserve: native RCT recovery',
    };
  }
  if (!attempted && canGridCharge(soc, target)) {
    if (decision.mode === 'CHARGE' && decision.plannedGridEnergyKWh > 0) return decision;
    if (soc <= REFILL && Number.isFinite(capacity) && capacity > 0 && target >= FLOOR) {
      return {
        intervalIndex,
        mode: 'CHARGE',
        reserve: true,
        plannedGridEnergyKWh: (capacity * (FLOOR - soc)) / 100,
        reason: 'Reserve: bounded grid refill to 10%',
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
