# Negative import prices: one-slot counterexample (#18)

Base: e509e31. Run `npm test -- --runInBand test/negative-prices.test.js`.
The counterexample below describes the **old relaxation**, not the published plan after #42.
No terminal constraint, mocked solution, hardware or tariff service is needed.

## Original failure: one quarter-hour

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

## Exclusive dispatch (#42)

The relaxed LP is still the first solve. Accept a feasible result only after
replaying the AC flows: grid plus PV charge and discharge from existing plus
new inventory must never both be positive in one slot. Check finite,
nonnegative flows, remaining power and grid caps, PV availability, demand,
both inventories, effective reserve and ceiling, and optional terminal equality
(1e-6 kWh tolerance for rounded LP output). Include even sub-0.01 kWh flows
in the published intervals so that the bill and stored energy describe the
same plan. The planner does not guarantee delivery of tiny commands.

On conflict, set the combined charge cap or the combined discharge cap to
zero for that slot in separate children. Re-solve the entire horizon, retaining
earlier restrictions. With several root conflicts, first try one extra child
disabling discharge in all conflicting slots to find an early incumbent.
This heuristic does not remove either child from the normal search.
Compare only validated exclusive candidates by the forecast import bill:
baseline plus the sum of (grid charge minus both discharges) times slot price.
Neither PV ledger values nor the solver objective enter this calculation.
Negative prices are not disabled. Starting 0.4 kWh below the ceiling at
−0.20 EUR/kWh buys 0.4 / 0.96 kWh; starting full in the example above
buys only the house load, with zero savings. With a known full battery the
existing mode decision now holds (CONSTANT) rather than seeing a false
charge request. Unknown SoC or no plan requires handback (NORMAL).

## Budget and runtime boundary

At most eight LP calls including the root and batch child, depth first.
The synchronous core checks a monotonic 500 ms budget between calls.
A single synchronous solve cannot be interrupted there; direct CLI timings
can therefore exceed 500 ms. This budget limits starting new calls, not
acceptance of the in-flight result. It still needs conflict checks and PV
replay, and must reach the parent before the worker deadline. Once a feasible plan exists, avoid starting
another solve if the longest previous call plus 10 ms would consume the
remaining budget. There is **no optimality guarantee** on cutoff.

The device service starts a one-shot Node worker for each recalculation.
Its independent 3000 ms deadline (separate from the 500 ms core budget) includes worker startup, input transfer,
forecast, LP, validation and result transfer, not device input collection or
capability writes. Timeout, worker failure or no validated result means no
plan, not reuse of an old strategy. The parent checks the deadline even on
message delivery; timers and worker termination are not real-time guarantees.
A timeout can discard an incumbent that has not reached the parent.
Clear the previous plan before solving and fence results by request identity,
control epoch and device deletion. The existing invalid-plan path releases
owned overrides. No device, manager or hardware callbacks cross the worker
boundary. No solver submodule, RCT guards or lifecycle hooks changed.

Planning and implementation checks (2026-12-15):
[Homey Apps SDK, Drivers & Devices](https://apps.developer.homey.app/the-basics/devices)
and [SDK v3 Device](https://apps-sdk-v3.developer.homey.app/Device.html)
for initialization, deletion and uninitialization. Worker availability,
memory, latency and shutdown still need verification on the target Homey;
500 ms is a project design budget, not an SDK guarantee.

## Offline evidence

Node 26.14.0, pinned solver e0c0e73. Run
`npm test -- --runInBand` and `node test/dispatch-replay.js`.
All 35 synthetic day records and the separate quarter-hour trace matched
627d80e exactly. No changed dispatch strings; all terminal SoCs 20%.
Net bills: unbounded EUR 209.535585, budget-only EUR 213.749557,
bounded EUR 216.589502; quarter-hour candidate EUR 0.411519.
The replay exercises the pure core, not worker startup or device latency.
These are not field results or evidence of real savings.

One offline worker timing sample per case (milliseconds, rounded, including
startup and result checks; no device API or network). Full 10 kWh battery,
2 kWh reserve, 4 kW load and power limit, 4% losses per leg, no PV,
constant tariffs. All 14 results were exclusive; these samples are not
worst-case bounds. Slower hosts may hand back, especially on long horizons.

| Quarter-hours | +0.20 EUR/kWh | −0.20 EUR/kWh |
| ---: | ---: | ---: |
| 1 | 35 | 28 |
| 8 | 43 | 52 |
| 24 | 48 | 76 |
| 48 | 60 | 149 |
| 96 | 86 | 348 |
| 144 | 167 | 429 |
| 192 | 278 | 329 |
