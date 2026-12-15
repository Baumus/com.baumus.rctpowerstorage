# Net electricity cost (#20, supersedes the import-only objective in #17)

Energy Optimizer → Advanced settings → Fixed PV feed-in tariff:
0–100 euro cents/kWh, default 7; enter 0 for no compensation. Fixed only.
Homey [number settings](https://apps.developer.homey.app/the-basics/devices/settings)
use numeric defaults and limits. User edits pass through
[Device.onSettings](https://apps-sdk-v3.developer.homey.app/Device.html#onSettings):
validate the merged snapshot before accepting it, invalidate old decisions,
replan after commit and reuse unaffected Tibber data. Programmatic setSettings
does not fire this callback. No generated manifest or migration is required in source.

For the remaining AC energy of each slot, let D be household shortfall
and S surplus after direct PV consumption. At most one is positive.
With grid charge G, PV charge P, delivered discharge B, Tibber total p and
fixed tariff f (both EUR/kWh), minimize Σ[(D+G−B)p − (S−P)f].
The baseline is Σ[Dp−Sf]; the LP and exclusive candidate comparison add
only (G−B)p + Pf. No battery export (B ≤ D), no grid credit. Even at
negative p the planner blocks G whenever S > 0: a conservative exclusion
of mixed charging because the CHARGE timer budgets grid kWh alone.
This may miss cheap top-ups. In NORMAL and CONSTANT, P is mandatory:
min(S, charge power × remaining hours, free kWh to the modeled ceiling / η).
Replay every slot from initial inventory, checking both inventories, limits
and any terminal equality. Rank only feasible replayed flows. If the relaxed
LP underfills a surplus run, re-solve both possibilities: all input limits
bind or the run ends full. The shared eight-solve/500 ms budget can leave
a suboptimal plan or no feasible candidate; never fall back to free rejection.

Plan economics are forecasts, not meter bills: baselineCost and optimizedCost
are net EUR. importCostEur and importReductionEur are Tibber only;
exportRevenueEur credits residual PV, foregoneExportRevenueEur is informational
(not subtracted again). At 4% loss each way, storing 1 AC kWh avoids
0.9216 × 12.5 = 11.52 ct. With free space even at 12 ct the battery
absorbs this energy, losing 0.48 ct versus the no-battery baseline.
A preceding 8 ct grid slot can instead fill the battery before PV at 12 ct.

Execution: decideBatteryMode can choose CHARGE before PV instead of CONSTANT.
Future grid purchases below f qualify for the existing headroom heuristic,
not a guaranteed reservation. NORMAL and CONSTANT (discharge lock) can both
absorb excess PV; neither guarantees deliberate rejection of PV. Sunrise,
kickstart, active export handling, target/reserve and handback remain in force.
Actual generation, load, charge rate and usable ceiling may differ from forecasts.
No forced battery feed-in or new inverter command. See test/feed-in.test.js
and docs/dispatch-replay.md; offline replay is not evidence of hardware savings.

Ledger prices are historical, never dispatch inputs. Each meter interval
uses its opening tariff snapshot; a change takes effect at the next sample.
Previously recorded prices (including zero) remain intact; missing legacy
prices mean 7 ct. Cumulative production less export is an estimate of local
PV availability, not exact household vs battery attribution. The historical
discharge savings summary is not the net bill.

- Margin: no minimum spread. The legacy Homey setting is labelled inactive;
  its stored value is not migrated.
- Wear: no assumed degradation charge. Physical conversion losses still apply.
- Terminal energy: the live LP keeps its existing bounds, with no required
  return to initial SoC and no terminal credit. The optional LP comparison flag
  `matchInitialEnergy` requires equal storage. The fixture uses 2.96 kWh at
  both ends: at 4% loss per direction, 1 kWh of grid charging in 15 minutes
  at 4 kW replaces 0.96 kWh withdrawn for 0.9216 kWh delivered.

At 28 then 15 ct/kWh, replacing that energy costs €0.15. Total imports
cost €0.171952 versus €0.28 without storage. The ordinary horizon instead
ends at 2 kWh and costs €0.021952. That import reduction is reported as
`importReductionEur`, not equal-inventory savings: `equalInventorySavings`
is null and the numeric savings display falls back to zero for unequal stock.

Replay compares import costs against a relaxed perfect-foresight bound
with zero export price. The separate net bill and its own bound retain the
historical 7 ct/kWh export credit.
