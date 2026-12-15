# Negative import prices: one-slot counterexample (#18)

Base: e509e31. Run `npm test -- --runInBand test/negative-prices.test.js`.
This characterizes the current bundled LP and mode decision, not desired behavior.
No terminal constraint, mocked solution, hardware or tariff service is needed.

## One quarter-hour

Start and target: 10/10 kWh, reserve 2 kWh. At 4 kW in either direction
the AC budget is 1 kWh per direction. Constant household demand is also
4 kW (1 kWh), with no PV. Tibber total is −0.20 EUR/kWh; legacy margins
0, 0.06 and 0.50 EUR/kWh are inactive. With 4% loss **per leg**:

- The same timestamp receives grid charge C = 1 and discharge D = 0.9216 kWh.
  Stored energy ends at 10 + 0.96 C − D / 0.96 = 10 kWh.
- Import is 1 + C − D = 1.0784 kWh. The LP bills −0.21568 EUR rather
  than −0.20 EUR for load alone. The 0.01568 EUR apparent saving pays
  for dissipating 0.0784 kWh. No margin or inventory valuation enters the bill.
- This is not a tie: the upper bound requires D ≥ 0.96² C. Maximizing
  paid import therefore favors maximal C and minimal compatible D.
  Sequential delivery would require 28.824 minutes at 4 kW in 15 minutes.
- At 100% the charge branch in `decideBatteryMode` returns NORMAL with
  handback, not a grid charge command. Without grid charging or PV,
  discharging x kWh gives import 1 − x and terminal energy 10 − x / 0.96.
  Matching inventory requires x = 0, so even the best equal-inventory
  bill is −0.20 EUR. NORMAL does not guarantee x = 0; actual inverter
  behavior is unknown. The fixture proves a planning conflict, not its frequency.

At −0.05 EUR/kWh and 10% loss per leg the same construction gives
D = 0.81 kWh and import 1.19 kWh. These are offline scenarios only.

## Proposed correction (not implemented)

For each conflict, branch on zero total charge (grid and PV) versus zero
total discharge (both inventory sources), re-solving the whole horizon
with existing bounds, reserve, grid limits and any terminal constraint.
Validate all slots before publishing. Recompute inventory and the Tibber
bill from feasible flows; never just cancel equal AC amounts, which changes
stored energy with losses. Preserve execution guards. For this fixture the
exclusive optimum is no battery flow. Replace the characterization with
that expectation when implementing the fix.

Proposed budget for up to 192 quarter-hours: at most 8 LP calls including
the root, 500 ms wall time per plan including validation, off the Homey
event loop with an independent timeout. Keep only a validated exclusive
incumbent on cutoff (no optimality claim); otherwise return no plan for
safe handback. Benchmark on target before adoption; these are design
limits, not measured SDK guarantees.

## SDK boundary

Planning and implementation checks (2026-12-15):
[Homey Apps SDK, Drivers & Devices](https://apps.developer.homey.app/the-basics/devices)
and [SDK v3, Device](https://apps-sdk-v3.developer.homey.app/Device.html).
Device initialization belongs to the Homey lifecycle. These tests invoke
only the planner and pure decision function, not Device.onInit, managers,
capability writes or RCT commands.
