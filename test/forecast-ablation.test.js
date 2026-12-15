'use strict';

const { test, expect } = global;
const { forecastHouseSignalsPerInterval } = require('../drivers/energy-optimizer/optimizer-core');
const { plan, report } = require('./forecast-ablation');

const rows = report();
const get = (name, variant) => rows.find((r) => r.name === name && r.variant === variant);

test('fallback replaces only missing slots, never measured load', () => {
  const tariffs = [0.1, 0.13, 0.19, 0.21];
  function load(prior) {
    const { prices, history } = plan(tariffs, { samples: [850, 1200], prior });
    return forecastHouseSignalsPerInterval(prices, history, 1).houseLoadKWh;
  }
  expect(load()).toEqual([0.85, 1.2, 3, 3]);
  expect(load(1000)).toEqual([0.85, 1.2, 1, 1]);
  expect(get('cold', 'prior').delta).toBeCloseTo(-0.343086, 6);
  expect(get('sparse-heavy', 'prior').delta).toBeCloseTo(1.025753, 6);
});

test('same weather plans face both realizations; credit exports only once', () => {
  expect(rows).toHaveLength(20);
  rows.forEach((row) => {
    expect(row.bill).toBeCloseTo(row.cost - row.revenue, 10);
    expect(row.soc).toBeGreaterThanOrEqual(0.2 - 1e-8);
    expect(row.soc).toBeLessThanOrEqual(1);
    expect(row.deviation).toBeGreaterThanOrEqual(0);
  });
  expect(get('sunny', 'bright').revenue).toBeCloseTo(0.105, 6);
  expect(get('sunny', 'overcast').delta).toBeCloseTo(0.140123, 6);
  expect(get('cloudy', 'overcast').delta).toBeCloseTo(-0.434646, 6);
  expect(get('cloudy', 'bright').deviation).toBeCloseTo(11.351854, 6);
});

test('unpublished tail changes settlement but not short dispatch; no fictitious credit', () => {
  ['limited', 'valued'].forEach((variant) => {
    const high = get('high-tail', variant);
    const low = get('low-tail', variant);
    expect(high.actions).toBe(low.actions);
    expect(high.deviation).toBe(low.deviation);
    expect(high.soc).toBe(low.soc);
  });
  expect(get('high-tail', 'limited').bill - get('low-tail', 'limited').bill).toBeCloseTo(0.76, 8);
  expect(get('high-tail', 'full').delta).toBeCloseTo(-0.32558, 6);
  expect(get('low-tail', 'full').delta).toBeCloseTo(0.006111, 6);
  expect(get('low-tail', 'valued').bill).toBeCloseTo(1.34, 8);
  expect(get('low-tail', 'valued').soc).toBeCloseTo(0.586667, 6);
});
