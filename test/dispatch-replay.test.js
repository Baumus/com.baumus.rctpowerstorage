/* eslint-env jest */

'use strict';

const optimizer = require('../drivers/energy-optimizer/optimizer-core');
const execution = require('../drivers/energy-optimizer/strategy-execution-core');
const {
  day, execute, replay, perfectBound, report, loadReconstruction, quarterReport, decomposition,
} = require('./dispatch-replay');

test('partial charge, reserve, losses and net export are metered on the AC side', function() {
  const slot = { load: 1, pv: 0, total: 0.3 };
  const buy = execute(slot, 2, 'CHARGE', 0.25);
  expect(buy.imported).toBeCloseTo(1.25);
  expect(buy.cost).toBeCloseTo(0.375);
  expect(buy.next).toBeCloseTo(2.9);
  const use = execute(slot, buy.next, 'NORMAL', 1);
  expect(use.discharge).toBeCloseTo(0.81);
  expect(use.next).toBeCloseTo(2);
  expect(use.loss + buy.loss).toBeCloseTo(0.19);
  expect(execute(slot, 5, 'CONSTANT', 1).imported).toBe(1);
  const sell = execute({ ...slot, pv: 6 }, 10, 'NORMAL', 0.5);
  expect(sell.exported).toBeCloseTo(2.5);
  expect(sell.revenue).toBeCloseTo(0.175);
});

test('a null window meters NORMAL only, never a zero-duration CHARGE', function() {
  const slots = day(5);
  const forced = {
    optimizeStrategyWithLp: () => ({ chargeIntervals: [{ index: 0, plannedGridEnergyKWh: 0 }], dischargeIntervals: [] }),
    decideBatteryMode: () => ({ mode: 'CHARGE' }),
  };
  const result = replay(slots, null, forced, true);
  expect(result.actions).toBe('N'.repeat(22));
  expect(result.bill).toBeCloseTo(replay(slots, 'N'.repeat(22)).bill, 10);
});

test('missing tariffs invalidate comparison instead of providing free energy', function() {
  [undefined, null, NaN].forEach((total) => {
    const slots = day(0);
    slots[23].total = total;
    expect(() => replay(slots)).toThrow('Missing price');
    expect(() => perfectBound(slots)).toThrow('Missing price');
  });
});

test('clairvoyant relaxation buys one kWh to cover 0.81 kWh and prices PV opportunity cost', function() {
  const peak = { load: 0.81, pv: 0, total: 0.5 };
  const cheap = { load: 0, pv: 0, total: 0.1 };
  expect(perfectBound([cheap, peak])).toBeCloseTo(0.1, 6);
  expect(perfectBound([{ ...cheap, pv: 2 }, peak])).toBeCloseTo(-0.07, 6);
  expect(perfectBound([{ ...cheap, pv: 2 }, peak], 0)).toBeCloseTo(0, 6);
  expect(perfectBound([peak, cheap])).toBeCloseTo(0.405, 6);
});

test('audit reconstruction uses distinct d983a7f functions with replacement solver e0c0e73', function() {
  const reconstructed = loadReconstruction();
  expect(reconstructed.optimizeStrategyWithLp).not.toBe(optimizer.optimizeStrategyWithLp);
  expect(reconstructed.decideBatteryMode).not.toBe(execution.decideBatteryMode);
  const run = replay(day(1), null, reconstructed);
  expect(run.actions).toBe('CCCHHHHHHHHHHHHHHNNNNH');
  expect(run.bill).toBeCloseTo(5.42977778, 6);
  expect(run.deviation).not.toBeNull();
});

test('15-minute rolling dispatch from delayed start and measured SOC vs pinned main', function() {
  const { main, candidate, delta } = quarterReport();
  [main, candidate].forEach((run) => {
    expect(run.soc).toBeCloseTo(0.2, 9);
    expect(run.bill).toBeCloseTo(run.gridCost + run.otherImportCost - run.revenue, 9);
    expect(run.trace[0].activeMs).toBe(600000);
    expect(run.trace[0].delivered).toBeCloseTo(0.225, 9);
    run.trace.slice(1).forEach((slot, i) => expect(slot.soc).toBeCloseTo(run.trace[i].endSoc, 9));
  });
  expect(main.trace[0].planned).toBeCloseTo(0.55555556, 7);
  expect(candidate.trace[0].planned).toBeCloseTo(0.3, 8);
  expect(main.trace[1].gridDelta).toBeCloseTo(0.19212963, 8);
  expect(candidate.trace[1].probe.blocked).toBe(0);
  expect(candidate.trace[1].probe.unblocked).toBeCloseTo(0.03634287, 8);
  expect(candidate.trace[1].normalTailMs).toBe(609260);
  expect(candidate.trace[1].dischargeDelta).toBeCloseTo(0.10154333, 7);
  expect(main.trace.map((s) => s.mode)).toEqual(['CHARGE', 'CHARGE', 'NORMAL', 'NORMAL']);
  expect(candidate.trace.map((s) => s.mode)).toEqual(['CHARGE', 'CHARGE', 'NORMAL', 'CONSTANT']);
  expect(delta).toBeCloseTo(0.065956508, 9);
});

test('35 reproducible days: fixed reference, balanced terminal storage and lower bound', function() {
  const rows = report();
  expect(rows).toHaveLength(35);
  expect(rows.filter((row) => row.bounded.actions.includes('n'))).toHaveLength(30);
  rows.forEach(({ bounded, candidate }) => {
    expect(bounded.actions.replace(/n/g, '')).toEqual(candidate.actions);
    expect(bounded.soc).toBeCloseTo(candidate.soc, 8);
  });
  const delta = rows.reduce((sum, row) => sum + (row.bounded.bill - row.candidate.bill), 0);
  expect(delta).toBeCloseTo(7.05391686, 6);
  const parts = decomposition(rows);
  expect(parts.budget).toBeCloseTo(4.213971419, 8);
  expect(parts.immediateNormal).toBeCloseTo(2.839945441, 8);
  expect(parts.budget + parts.immediateNormal).toBeCloseTo(delta, 10);
  expect(report()).toEqual(rows);
  rows.forEach(({
    day: dayNumber, normal, frozen, auditReconstruction, candidate, bound, importComparison, changedModes, vsFrozen, vsAuditReconstruction,
  }) => {
    [normal, frozen, auditReconstruction, candidate].forEach((run) => {
      expect(run.soc).toBeCloseTo(0.2, 8);
      expect(run.bill).toBeCloseTo(run.cost - run.revenue, 8);
      expect(run.bill).toBeGreaterThanOrEqual(bound - 1e-6);
      expect(run.cost).toBeGreaterThanOrEqual(importComparison.bound - 1e-6);
    });
    expect(importComparison.vsNormal).toBeCloseTo(candidate.cost - normal.cost, 8);
    expect(importComparison.vsFrozen).toBeCloseTo(0, 8);
    expect(importComparison.vsAuditReconstruction).toBeCloseTo(0, 8);
    expect(importComparison.gap).toBeCloseTo(candidate.cost - importComparison.bound, 8);
    expect(auditReconstruction.actions).toBe(frozen.actions);
    expect(vsAuditReconstruction).toBeCloseTo(0, 8);
    // Import-only dispatch shifts four holds/normal slots on these cloud days.
    const shifted = [18, 25, 32].includes(dayNumber);
    expect(changedModes).toBe(shifted ? 4 : 0);
    if (shifted) {
      expect(candidate.actions).toBe('CCHHNNNNNNNNNHHHHNNNNH');
      expect(candidate.deviation).toBeCloseTo(auditReconstruction.deviation, 8);
    }
    expect(vsFrozen).toBeCloseTo(0, 8);
  });
  expect(rows[1].candidate.bill).toBeCloseTo(5.42977778, 6);
  expect(rows[5].candidate.bill - rows[1].candidate.bill).toBeCloseTo(0.02, 6);
  expect(rows[4].vsNormal).toBeLessThan(0);
  expect(rows[6].vsNormal).toBeGreaterThan(0);
  expect(rows[1].vsNormal).toBeLessThan(0);
  expect(rows[3].candidate.deviation).toBeGreaterThan(0);
});
