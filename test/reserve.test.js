/* eslint-env jest */

'use strict';

const { protect } = require('../drivers/energy-optimizer/services/reserve');

const normal = { intervalIndex: 0, mode: 'NORMAL' };
const grid = { intervalIndex: 0, mode: 'CHARGE', plannedGridEnergyKWh: 1 };

test.each([0, 7.99, 8])('at %p leave recovery to firmware even in grid slots', (soc) => {
  expect(protect(grid, soc, 10, 85)).toMatchObject({ mode: 'NORMAL', handback: true });
});

test.each([8.01, 8.5, 9])('at %p budget only the deficit', (soc) => {
  const result = protect(normal, soc, 20, 85);
  expect(result.mode).toBe('CHARGE');
  expect(result.plannedGridEnergyKWh).toBeCloseTo((10 - soc) * 0.2);
});

test.each([9.01, 9.9, 10])('at %p lock without an extra grid purchase', (soc) => {
  expect(protect(normal, soc, 10, 85).mode).toBe('CONSTANT');
  expect(protect(grid, soc, 10, 85)).toBe(grid);
});

test('missing capacity, invalid target and duplicate attempts do not start a refill', function() {
  expect(protect(normal, 9, NaN, 85).mode).toBe('CONSTANT');
  expect(protect(normal, 9, 10, NaN).mode).toBe('CONSTANT');
  expect(protect(grid, 9, 10, 85, true).mode).toBe('CONSTANT');
  expect(protect(normal, 10.01, 10, 85)).toBe(normal);
  expect(protect({ mode: 'IDLE' }, 9, 10, 85).mode).toBe('IDLE');
});

const { solarSurplus } = require('../drivers/energy-optimizer/services/reserve');

const host = { getSettingOrDefault: (key, fallback) => fallback };
const live = {
  battery: {}, current: () => true, solar: 813, grid: -386, chargeW: -5,
};

test.each([
  [{}, true], [{ grid: 0, chargeW: 380 }, true], [{ grid: 0 }, false],
  [{ grid: 200 }, false], [{ solar: 0 }, false], [{ chargeW: -400 }, false],
  [{ current: () => false }, false], [{ grid: null }, false], [{ chargeW: null }, false],
])('reserve follows fresh solar surplus %p', (patch, expected) => {
  const surplus = solarSurplus(host, { ...live, ...patch });
  expect(surplus).toBe(expected);
  expect(protect(normal, 10, 22.9, 85, false, 10, surplus).mode).toBe(expected ? 'NORMAL' : 'CONSTANT');
  expect(protect(grid, 10, 22.9, 85, false, 10, surplus)).toBe(grid);
  expect(protect(normal, 8, 22.9, 85, false, 10, surplus).handback).toBe(true);
});
