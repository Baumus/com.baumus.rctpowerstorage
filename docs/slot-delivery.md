# Grid-charge delivery (#10 / S10)

## Contract

The LP's c_t is planned grid input in kWh, **not** total battery input or stored
energy after efficiency. The current price slot ends 900 s after its absolute
startsAt. Forecast demand, PV surplus and throughput are prorated for time left.
The grid-only cap uses the inverter setting (0–6000 W), independently of
discharge and PV. The requested magnitude is at most that setting, 6000 W and
1000 × optimizer kW. The external register is a signed float32 in W (negative
request for charge); the driver checks the setting again. Configuration and
verified setpoints are not instantaneous BMS limits. No new firmware signals,
temperature rules, current limits or directional permissions are inferred.

For a quantified charge the optimizer reserves the slot end in its store before
dispatch. This intentionally forfeits unused capacity after interruption, even
on restart, rather than buying twice. The optimizer arms a Homey timer before
writing. Deadline = earlier of slot end and start of attempt +
floor(grid kWh × 3,600,000,000 / requested W) ms. No positive duration, no
attempt. A 0.10 kWh budget at 6000 W therefore gets at most 60 s rather than
900 s (1.50 kWh). A 30 s remainder at 500 W allows only 0.004167 kWh.
Dispatch latency consumes this window. Mixed PV or reduced delivery may leave
the grid budget unfilled. Never add time or power to compensate. Existing
mode-only legacy decisions with no source quantities and manual Flow actions
are not metered grid plans; the bundled LP emits explicit source quantities.

## Measurement and authority

After verified mode application, request battery and grid W together on the
same connection, evicting their cached entries. Requests are serialized, not
atomic or guaranteed fresh by firmware. Use the existing driver conversion
(Homey battery W = minus raw battery W, positive charging; grid W positive
import). Every nominal 5 s after completion of the previous pair (first poll
earlier for short windows), integrate max(0, min(import W, charging W)) and
max(0, -battery W) separately over elapsed ms / 3,600,000,000. Right endpoint
rectangles; hold the last sample for at most 5 s at the deadline. Reject
non-finite pairs, pair duration over one period or gaps over two periods.
These are sampling constraints, not hardware thresholds. Missing tails and
pre-acknowledgement energy are not measured; see report through timestamp.
No pair means zero **accounted**, not proof of no delivery. No meter is
dedicated to grid-to-battery energy. AC/DC losses, rapid changes, sequential
reads, quantization and stale replies can bias this estimate.

This allocation reserves PV for household demand first. With 0.5 kWh each of
PV, demand, import and battery charge, dispatch counts 0.5 kWh grid charge.
Unchanged cost history attributes locally used PV to charging first and counts
zero. These are different estimates; do not reconcile billing from this log.

On budget, deadline or meter error, request the existing ownership-checked
release to configured NORMAL, not a hardcoded mode. A separate timer does
not wait for the pending poll; actual release still shares the connection
queue. Existing v2.0.0 write verification reads back each register; release
checks all three settings first. Verification does not prove delivered energy.
Uncertain ownership or changed settings can prevent release. Low delivery
alone never causes reassertion. Tile ON can reassert an observed changed
mode during the same window, not extend it. OFF cancels observation and
follows the existing release path. Unknown SoC retains priority. RCT owns
minimum charge and protection, including the conditional INTERNAL handover.

At settlement compare measured estimates with the plan. Deviations, incomplete
coverage and meter errors trigger planning with freshly read control SoC, not
another dispatch. NORMAL and CONSTANT also observe actual discharge; no
forced discharge or counter-write. A meter rejection is logged separately
from a delivery difference; neither diagnoses thermal derating. Failed mode
writes retain the inverter failure path. The observation is local to the
active decision. A successful early grid handback while ON settles the
observed portion and replans from another control SoC read. OFF cancels
without replanning. Full register verification starts observation before
SOC reporting and warning cleanup can fail. The deadline still requires
ownership and fresh matching readback: an uncertain journal after reporting
failure does not authorize a blind reset. See rctjavalib#7:
no control decisions from speculative tower, backup or fault indicators.

## Conditional overshoot

If actual grid-to-battery power never exceeds the requested P, the attempt
starts no earlier than timer arming and effective return occurs within L seconds
of the deadline, extra input above plan is at most P × L / 3,600,000 kWh.
At 6 kW this is 1.667 Wh per second. For a sampled crossing alone with
accurate attribution, worst detection gap G and release latency R seconds,
the analogous bound is Pmax × (G + R) / 3,600,000 kWh: 8.33 Wh for 5 s
at 6 kW before release latency. Five seconds is nominal, not guaranteed.
There is no unconditional physical bound on latency or extra energy with
lost transport, suspended app, changed settings, uncontrolled power, failed
verification or defaults that themselves permit grid charging. No verified
device-side cutoff or metrology accuracy is assumed.

## Offline evidence

- Homey [home batteries](https://apps.developer.homey.app/the-basics/devices/energy#home-batteries)
  and SDK v3 [Device](https://apps-sdk-v3.developer.homey.app/Device.html)
  and [Homey timers](https://apps-sdk-v3.developer.homey.app/Homey.html#setTimeout):
  positive charging, nullable capabilities, device store and managed timers.
- Run npm test -- --runInBand and node test/dispatch-replay.js. The original
  hourly 35-day replay is retained; bounded applies the same window calculation
  at 4 kW and simulates NORMAL for each remainder (lowercase n). It does not
  simulate live feedback, transport, ownership or rolling replans.
  Compared with the unbounded candidate (not main): net EUR 209.535585 → 216.589502 (+7.053917);
  terminal SoC 20% each day in both; 0 changed initial slot modes, 30 added
  intra-slot NORMAL returns. This fixture shows a cost increase, not savings.
  Real 15-minute behavior is covered separately by fake-time driver tests.
