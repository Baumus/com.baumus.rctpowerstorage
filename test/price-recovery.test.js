/* eslint-env jest */

'use strict';

const { createPriceRecovery } = require('../drivers/energy-optimizer/price-recovery-core');

const slot = 900000;
const clock = () => createPriceRecovery('Europe/Berlin', 15);

function prices(first, count) {
  return Array.from({ length: count }, (_, i) => ({
    startsAt: new Date(first + i * slot).toISOString(),
    total: i - 1,
  }));
}

describe('Offline price recovery (#11)', function() {
  beforeEach(function() {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-01-15T13:45:00Z'));
  });
  afterEach(function() {
    jest.useRealTimers();
  });

  test('missed daily minute, late publication, valid cache retained across bounded retries', function() {
    const run = clock();
    const today = prices(Date.now(), 37);
    expect(run.finish(run.begin(Date.now()), today, Date.now())).toBe(true);
    jest.advanceTimersByTime(19 * 60000);
    for (const delay of [1, 2, 4, 8, 16, 30, 30]) {
      const request = run.begin(Date.now());
      expect(request).not.toBeNull();
      expect(run.begin(Date.now())).toBeNull();
      expect(run.finish(request, [], Date.now())).toBe(false);
      expect(run.inspect(Date.now()).complete).toBe(false);
      jest.advanceTimersByTime(delay * 60000 - 1);
      expect(run.begin(Date.now())).toBeNull();
      jest.advanceTimersByTime(1);
    }
    const tomorrow = prices(Date.parse('2026-01-15T23:00:00Z'), 96);
    expect(run.finish(run.begin(Date.now()), tomorrow, Date.now())).toBe(true);
    expect(run.inspect(Date.now()).cache).toContainEqual(today[36]);
    expect(run.begin(Date.now())).toBeNull();
  });

  test('rejects gaps, invalid totals and off-grid times; negative and zero prices survive', function() {
    const run = clock();
    const entries = prices(Date.now(), 37);
    const gap = entries.splice(3, 1)[0];
    const request = run.begin(Date.now());
    expect(run.finish(request, [
      ...entries, entries[0], { ...gap, total: null }, ...prices(Date.now() + 1, 1),
    ], Date.now())).toBe(false);
    expect(run.inspect(Date.now()).cache).toEqual(entries);
    expect(run.claimSlot(Date.now(), Date.now())).toBe(false);
    jest.advanceTimersByTime(60000);
    expect(run.finish(run.begin(Date.now()), [gap], Date.now())).toBe(true);
  });

  function checkDay(iso, count) {
    const run = clock();
    const first = Date.parse(iso);
    jest.setSystemTime(first - slot);
    const entries = prices(Date.now(), count + 1);
    expect(run.finish(run.begin(Date.now()), entries, Date.now())).toBe(true);
    jest.advanceTimersByTime(slot);
    expect(run.inspect(Date.now()).cache).toHaveLength(count);
    for (const offset of [0, 8, 12]) {
      const current = first + offset * slot;
      jest.setSystemTime(current + 120000);
      expect(run.claimSlot(current - slot, Date.now())).toBe(false);
      expect(run.claimSlot(current, Date.now())).toBe(true);
      expect(run.claimSlot(current, Date.now())).toBe(false);
    }
  }

  test('spring midnight: 92 slots', function() {
    checkDay('2026-03-28T23:00:00Z', 92);
  });

  test('autumn midnight: 100 slots including both 02:00 slots', function() {
    checkDay('2026-10-24T22:00:00Z', 100);
  });

  test('restart rejects old completion; delayed response never claims elapsed work', function() {
    const old = clock().begin(Date.now());
    const run = clock();
    const pending = run.begin(Date.now());
    const entries = prices(Date.now(), 133);
    jest.advanceTimersByTime(4 * slot + 60000);
    expect(run.finish(old, entries, Date.now())).toBe(false);
    expect(run.inspect(Date.now()).cache).toEqual([]);
    expect(run.finish(pending, entries, Date.now())).toBe(true);
    expect(run.claimSlot(pending.start, Date.now())).toBe(false);
    const { start } = run.inspect(Date.now());
    expect(run.claimSlot(start, Date.now())).toBe(true);
    expect(run.claimSlot(start, Date.now())).toBe(false);
  });

  test('duplicate finish cannot take over a new request; success resets backoff', function() {
    const run = clock();
    const first = run.begin(Date.now());
    run.finish(first, [], Date.now());
    jest.advanceTimersByTime(60000);
    const second = run.begin(Date.now());
    const today = prices(first.start, 37);
    expect(run.finish(first, today, Date.now())).toBe(false);
    expect(run.begin(Date.now())).toBeNull();
    expect(run.finish(second, today, Date.now())).toBe(true);
    expect(run.inspect(Date.now()).retryAt).toBe(0);
    jest.advanceTimersByTime(14 * 60000);
    run.finish(run.begin(Date.now()), [], Date.now());
    expect(run.inspect(Date.now()).retryAt).toBe(Date.now() + 60000);
  });

  function checkTomorrow(midnight, count) {
    const start = Date.parse(midnight) - slot;
    jest.setSystemTime(start);
    const all = prices(start, count + 1);
    const run = clock();
    expect(run.finish(run.begin(start), all, start)).toBe(true);
    const gap = clock();
    const missing = all.splice(10, 1);
    expect(gap.finish(gap.begin(start), all, start)).toBe(false);
    expect(gap.claimSlot(start, start)).toBe(false);
    jest.advanceTimersByTime(60000);
    expect(gap.finish(gap.begin(Date.now()), missing, Date.now())).toBe(true);
  }

  test('spring eve requires all 92 tomorrow slots', function() {
    checkTomorrow('2026-03-28T23:00:00Z', 92);
  });

  test('autumn eve requires all 100 tomorrow slots', function() {
    checkTomorrow('2026-10-24T22:00:00Z', 100);
  });

  test('midnight clears backoff when the expired gap is no longer required', function() {
    const run = clock();
    const midnight = Date.parse('2026-01-15T23:00:00Z');
    jest.setSystemTime(midnight - 1000);
    expect(run.finish(run.begin(Date.now()), prices(midnight, 96), Date.now())).toBe(false);
    jest.advanceTimersByTime(1000);
    expect(run.inspect(Date.now())).toMatchObject({ complete: true, retryAt: 0, fetchDue: false });
  });
});
