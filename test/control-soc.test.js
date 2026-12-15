/* eslint-env jest */

'use strict';

const { decideBatteryMode } = require('../drivers/energy-optimizer/strategy-execution-core');

const now = new Date('2025-01-15T17:00:00Z');
const priceCache = [{ startsAt: now.toISOString(), total: 0.1 }];
const grid = { index: 0, plannedGridEnergyKWh: 0.05 };
const mixed = { ...grid, plannedSolarEnergyKWh: 1 };
const dischargeIntervals = [{ index: 0 }];

function decide(currentSocPercent, strategy, extra = {}) {
  return decideBatteryMode({
    currentSocPercent, strategy, priceCache, now, minSocThresholdPercent: 7, targetSocPercent: 85, ...extra,
  });
}

test.each([6, 7, 8])('discharge at %i%% leaves protection to RCT', function(soc) {
  const result = decide(soc, { dischargeIntervals });
  expect(result.mode).toBe('NORMAL');
  expect(result.reason).toContain(soc <= 7 ? 'RCT manages' : 'Planned discharge');
});

test.each([6, 84, 85, 86])('grid target at %i%% including mixed and conflicting slots', function(soc) {
  [grid, mixed, { index: 0 }].forEach((slot) => {
    const chargeIntervals = [slot];
    const expected = soc >= 85 ? 'NORMAL' : 'CHARGE';
    expect(decide(soc, { chargeIntervals }).mode).toBe(expected);
    expect(decide(soc, { chargeIntervals, dischargeIntervals }).mode).toBe(expected);
  });
});

test('natural PV remains available above the grid target', function() {
  const strategy = { chargeIntervals: [{ index: 0, plannedSolarEnergyKWh: 1 }] };
  expect(decide(90, strategy, { gridPower: -800, solarProductionW: 1200 }).mode).toBe('NORMAL');
});

test.each([undefined, null, NaN, Infinity, -1, 101, '42'])('unknown SoC %p takes priority', function(soc) {
  [null, {}, { chargeIntervals: [mixed] }, { dischargeIntervals }].forEach((strategy) => {
    expect(decide(soc, strategy)).toMatchObject({ mode: 'NORMAL', handback: true });
  });
});
