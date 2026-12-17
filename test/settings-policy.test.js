'use strict';

const policy = require('../lib/settings-policy');
const { protect } = require('../drivers/energy-optimizer/services/reserve');
const { rebuildSavingsHistoryFromChargeLog } = require('../drivers/energy-optimizer/services/savings-history');

test.each(Object.keys(policy.ranges))('%s matches Homey and enforces steps', (key) => {
  const field = require('../app.json').drivers.find(d => d.id === 'energy-optimizer')
    .settings.flatMap(g => g.children).find(f => f.id === key);
  for (const n of [field.min, field.max, field.value]) policy.validate(key, n);
  for (const n of [field.min - field.step, field.max + field.step, field.min + field.step / 2, NaN, '10']) {
    expect(() => policy.validate(key, n)).toThrow();
  }
});

test('20% reserve holds, refills at 19%, and hands back at 8%', () => {
  const run = soc => protect({ mode: 'NORMAL' }, soc, 10, 85, false, 20);
  expect(run(21).mode).toBe('NORMAL');
  expect(run(20).mode).toBe('CONSTANT');
  expect(run(19).plannedGridEnergyKWh).toBeCloseTo(0.1);
  expect(run(8).handback).toBe(true);
});

test('return respects hardware and configuration limits', () => {
  const settings = {
    default_soc_strategy: 'Internal', default_max_grid_charge_power: 60,
    max_grid_charge_power: 500, default_use_grid_power_enabled: false,
  };
  expect(policy.returnMode(settings)).toEqual(['Internal', 60, false]);
  expect(() => policy.returnMode({ ...settings, max_grid_charge_power: 50 })).toThrow();
  expect(() => policy.returnMode({ ...settings, default_use_grid_power_enabled: true })).toThrow();
});

test('local savings date follows Homey', () => {
  const entries = [{ type: 'discharge', timestamp: '2026-01-01T01:00:00Z' }];
  expect(Object.keys(rebuildSavingsHistoryFromChargeLog(entries, 'America/New_York'))).toEqual(['2025-12-31']);
});

test('repeated local quarter hours still have distinct prices', () => {
  const { getPriceAtTime } = require('../drivers/energy-optimizer/time-scheduling-core');
  const prices = [{ startsAt: '2026-10-25T02:00:00+02:00', total: 0.1 },
    { startsAt: '2026-10-25T02:00:00+01:00', total: 0.3 }];
  expect(getPriceAtTime(new Date('2026-10-25T02:05:00+01:00'), prices)).toBe(0.3);
});
