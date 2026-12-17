/* eslint-env jest */

'use strict';

const { observe, state } = require('../drivers/energy-optimizer/services/charge-evidence');
const { buildDashboardSummary } = require('../drivers/energy-optimizer/services/dashboard-summary');

test('reserve: reject house load, solar-only and stale readings; warn once and recover', function() {
  const createNotification = jest.fn();
  const slot = {
    charge: true, running: true, reserve: true, watts: 6000, deadline: 120000, unconfirmedSince: 0,
  };
  const host = {
    delivery: slot,
    homey: { __: (k) => k, notifications: { createNotification } },
    setCapabilityValueIfChanged: jest.fn(),
  };
  const sample = (at, batteryW, gridW) => observe(host, slot, { at, batteryW, gridW });
  sample(5000, 26, 1326);
  expect(state(slot, 5000)).toBe('requested');
  sample(30000, 3000, -200);
  sample(35000, 26, 1326);
  expect(createNotification).toHaveBeenCalledTimes(1);
  expect(state(slot, 35000)).toBe('unconfirmed');
  sample(40000, 5300, 6500);
  expect(state(slot, 40000)).not.toBe('measured');
  sample(45000, 5400, 6500);
  expect(state(slot, 45000)).toBe('measured');
  expect(host.setCapabilityValueIfChanged).toHaveBeenLastCalledWith('optimizer_status', 'status.reserve_measured');
  host._dashboardSummaryNow = new Date(45000);
  expect(buildDashboardSummary(host, { chargeIntervals: [] }).currentAction.title).toBe('status.reserve_measured');
  expect(state(slot, 56000)).not.toBe('measured');
  expect(state(slot, 120000)).toBeNull();
});
