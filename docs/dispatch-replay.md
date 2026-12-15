# Offline dispatch baseline (#21)

Synthetic comparison, **not measured savings**. With the locked dependencies and
both pinned submodules present (Node 26.14.0 here), run from the project root.
The replay and its Jest tests require Git, the local audit commit and its
four source blobs (a shallow checkout may lack them), plus a clean solver
src directory at e0c0e73. Missing inputs fail the run, not a silent fallback.
Git transports are disabled for the loader.

```sh
npm ci --offline --ignore-scripts --no-audit --no-fund  # requires a populated npm cache
node test/dispatch-replay.js
npm test -- --runInBand test/dispatch-replay.test.js
npm test -- --runInBand
npm run lint
```

The CLI prints per-day JSON; no generated report is tracked. Positive deltas
mean the candidate costs more. Jest pins the pre-change actions: for future
intentional changes inspect the CLI deltas and revise regression expectations
explicitly, not the frozen reference.

## #10: isolating the cost changes

The historical hourly JSON key candidate is the **unbounded candidate**,
not main. Keep the 35 days, frozen actions, audit reconstruction and priced
terminal loads. Compare three runs of the candidate cores:

1. candidate: full remaining hour for CHARGE, EUR 209.535585 net.
2. budgetOnly: cap the window, then suppress discharge during the tail
   (h; simulated CONSTANT only, not a production recommendation). Difference
   versus 1: +4.213971 EUR.
3. bounded: same cap, then immediate NORMAL (n). Difference versus 2:
   +2.839945 EUR; versus 1: +7.053917 EUR. Each component includes later
   changes to stored energy, import and exports. This ordered decomposition
   is not a causal estimate for a real installation. A null window means
   NORMAL for the remainder, not a zero-length charging action.

The separate quarter output needs the four pure source blobs at
2db6f01b34e81b648a94969f228377872f750282 and its actual solver pin e0c0e73.
Both runs solve a shrinking four-slot horizon at each 15-minute boundary
from simulated SoC (10 kWh, initially 20%, 90% efficiency each way). First
start is five minutes late, with NORMAL billed before dispatch. Model the
same 1800 W grid setting and 75% delivered power on both sides. Only the
candidate passes planningTime, gridLimitW and gridBlockedUntil to its LP.
The first 10 minutes deliver 225 Wh against main's 555.56 Wh and candidate's
300 Wh plan. The second candidate window lasts 290740 ms, then NORMAL
discharges 101.54 Wh. Re-solving at cutoff, the same-slot grid plan is
36.34 Wh without the block and zero with it. Neither probe dispatches.

| EUR | grid charging | other imports | export credit | net |
| --- | ---: | ---: | ---: | ---: |
| main cores | 0.060750 | 0.284813 | 0 | 0.345563 |
| candidate | 0.033333 | 0.378186 | 0 | 0.411519 |

Initial modes CCNN vs CCNH; the candidate's second slot includes the
additional NORMAL tail. Both finish at 20% after the same separately priced
4 kW terminal load for 15 minutes. Net delta +0.065956508 EUR. This small
counterexample does not predict daily savings or simulate service scheduling,
meter latency, actual inverter defaults, transport, or hardware protection.

## Comparators and provenance

- Normal: PV to load, surplus to battery, discharge for unmet load, then grid.
- Frozen: fixed 22-hour mode fixtures in frozenTrace from main
  52a1db3516590ab6bbf01d77c3143ff1e73feefe with solver
  e0c0e73f00ab795d6f55af2773b1fc0282c04068. N = NORMAL, H = CONSTANT
  (no discharge, surplus still charges), C = CHARGE (full power, PV first).
  Re-meter these actions independently of the candidate. At this base, compare
  the candidate.actions strings to frozen.actions to reproduce the capture.
- Candidate: actual optimizeStrategyWithLp with bundled solver and actual
  decideBatteryMode, not a reconstruction from LP savings. One plan per day;
  decisions use current simulated SoC, previous mode and instantaneous
  pre-battery net load as grid telemetry. No service timers or device model.
- **Historical original unavailable**: d983a7f6f6ee222b4e9da9ace3a2ac877961bbf8
  pins unavailable 683debb3234fec8091e94ad871a5e8a2c567f459 (see PR #27).
- **Audit reconstruction, not historical identity**: run the four pure
  modules from d983a7f with replacement solver e0c0e73 instead of 683debb.
  loadReconstruction reads pinned Git blobs with git cat-file, compiles
  separate module instances and resolves only those local dependencies.
  The shared harness calls the reconstructed planner and mode decision for
  each day, independently of the frozen traces and current candidate.
  The CLI reports auditReconstruction and vsAuditReconstruction (candidate
  minus reconstructed bill). The following source check produces no diff
  at capture; matching results with this common solver do not establish
  equivalence of historical solvers, services or hardware.

```sh
git diff --exit-code d983a7f 52a1db3 -- drivers/energy-optimizer/optimizer-core.js drivers/energy-optimizer/strategy-execution-core.js drivers/energy-optimizer/constants.js drivers/energy-optimizer/sunrise-core.js
git ls-tree d983a7f lib/javascript-lp-solver
git ls-tree 52a1db3 lib/javascript-lp-solver
```

## Meter and perfect foresight

35 UTC days, seven profiles repeated with 0–0.4 kW extra realized household
load in 0.1 kW steps. Hourly slots, synthetic forecasts supplied as historical
net grid and PV watts with no historical battery flow. No future realized load
or PV feeds the planner. Peak load 17–21 UTC, PV window 10–15 UTC. Cloud
underproduces, unexpectedPV has unforecast surplus, costlyNight raises early
prices by €0.10/kWh with the same surprise. Partial starts in NORMAL for 15
minutes, then executes the decision for 45 minutes against the same hourly
tariff and full-hour plan. Missing/non-finite tariffs reject the entire day;
this does not test live price recovery.

Start at 2 kWh in a 10 kWh battery, hard reserve 2, ceiling 10, 4 kW AC
each direction, 90% efficiency per leg. Every step checks meter imports
minus exports = load minus PV + change in storage + conversion losses.
Bill = sum(import kWh × hourly price) minus export kWh × €0.07.
Hours 22–24 are a common **billed** NORMAL tail outside the plan with
4 kW load and no PV: 8 kWh demand exhausts at most 7.2 kWh deliverable.
Every run must finish at 20% SoC; there is no free energy reset.

Bound = perfect-foresight **lower bound on cost**, not an executable mode.
Separate continuous LP using the same numerical solver, all 24 realized
hours and zero initial/final inventory above reserve. From the no-storage
bill add grid charge cost and foregone PV revenue, subtract avoided imports
from discharge. Each hour inventory changes by 0.9 × (grid + PV charge)
minus discharge / 0.9, stays in [0,8] kWh, total charge ≤4 kWh, PV charge
≤ surplus and discharge ≤ min(4 kWh, deficit). Every executed hourly
aggregate is feasible; the relaxation also allows simultaneous actions,
fractional power, no startup delay and free mode choice during the tail.
Tests allow €0.000001 numerical tolerance.

## Five-day profile totals at capture

EUR except Dev (kWh): sum of absolute planned vs executed differences
separately for grid charge, PV charge and discharge over the controlled
hours. This includes forecast errors and is not solely controller error.
Changed modes and bill delta vs frozen are zero every day. The separately
executed audit reconstruction also matches the frozen actions and candidate
bill on all 35 days (each vsAuditReconstruction = €0; final SoC 20%).

| Profile | Normal | Frozen | Audit reconstruction | Candidate | Bound | Δ vs normal | Gap to bound | Dev |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| flat |39.0000|39.0000|39.0000|39.0000|39.0000|0|0|0|
| peak |45.8400|32.8489|32.8489|32.8489|32.8489|-12.9911|0|6|
| sunny |23.1911|18.5852|18.5852|18.5852|18.2741|-4.6059|0.3111|100.5778|
| cloud |43.4400|38.7104|38.7104|38.7104|30.4489|-4.7296|8.2615|106.3422|
| unexpectedPV |21.4411|20.6989|20.6989|20.6989|16.5241|-0.7422|4.1748|6|
| partial |45.8400|32.9489|32.9489|32.9489|32.8489|-12.8911|0.1000|16|
| costlyNight |23.0411|26.7433|26.7433|26.7433|21.0331|+3.7022|5.7102|6|
| Total |241.7933|209.5356|209.5356|209.5356|190.9779|-32.2577|18.5577|240.9200|

All five costlyNight days regress vs normal: early charging occupies space
before unexpected PV. No tuning or fixes here. Deferred: interval budgets,
stale controls, negative tariffs, forecast reconstruction, efficiency policy,
inventory valuation, horizon value, polling and live recovery. No private data.

## Homey scope (2026-12-14)

[Homey Ignore](https://apps.developer.homey.app/the-basics/app#homey-ignore):
root .homeyignore already excludes test/ and docs/.
[SDK v3 Managers and Classes](https://apps-sdk-v3.developer.homey.app/):
no SDK calls, App/Driver/Device changes, permissions or manifest edits.
Packaging and hardware not tested. Recheck both official sources during
independent review and document applicability in the PR before publication.
