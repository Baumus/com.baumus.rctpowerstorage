# Offline planning sensitivities (#22) and tracker replay (#23)

Base 09b4f07536af42dcd6baf66160f0756c09b06c47 (#45). Use the
[replay prerequisites](dispatch-replay.md), including the local Git objects,
locked dependencies and pinned submodules. Node 26.14.0:

```sh
node test/forecast-ablation.js
node test/dispatch-replay.js
npm test -- --runInBand test/forecast-ablation.test.js test/dispatch-replay.test.js
npm test -- --runInBand
npm run lint
```

Checked the [Homey guide](https://apps.developer.homey.app/) and
[SDK v3 reference](https://apps-sdk-v3.developer.homey.app/) during planning
and implementation on 2026-12-15. The guide covers the app runtime; v3
exposes managers, drivers and devices. Neither is needed to exercise the
pure cores. No Homey runtime, provider, device, timer or deployment is tested.

## What changes and what stays fixed

* In optimizer-core.js, measuredLoadWatts prefers house load; missing
  slots still default to 3000 W (72 kWh only if absent all day).
  Cold = no readings; sparse = 850 and 1200 W in the first two slots.
  Prior fills only gaps with a fixed 1000 W. Also stress both at 3 kW actual.
* PV averages history with an optional sunrise floor, not necessarily
  history alone. Floor off throughout. Test midday history of 2200 W
  versus pre-issued 5500 or 300 W estimates supplied through the same
  forecast input, holding separate house readings fixed. Cross each plan
  with both outcomes, including the two wrong calls. Outside load trials
  prior readings are 950/1050/900/1100/950/1050 W, one per hour.
* Stored energy has zero direct objective weight; matchInitialEnergy
  is an optional constraint, not a price. Limited knows only four prices;
  full assumes both further prices already published at issue time.
  Valued changes only the last stored-energy coefficient to −0.18 EUR/kWh
  via a test solver adapter on the short horizon. This arbitrary sensitivity
  is not credited on the bill. Production branch ranking still uses cash cost;
  not a general terminal-value solver or optimality proof.
* One optimizeStrategyWithLp solve per input using e0c0e73. No realized
  signals in plan(); the same short plans face both tails. Six hourly
  slots from 10 UTC, 0.10/0.13/0.19/0.21 then 0.40/0.45 EUR/kWh
  (low: 0.04/0.05). Actual load 1 kW unless heavy; PV zero except
  sunny 6/5.5 or cloudy 0.2/0.5 kW at noon and 13 UTC.
  Same #21 settle and execute throughout: 10 kWh, start/reserve 20%,
  4 kW, 90% per leg. Real decideBatteryMode sees current telemetry,
  windowFor bounds charging; NORMAL afterwards and outside coverage.
  No replanning, delays or reset. C/H/N = charge/hold/normal, n = NORMAL
  tail within the hour. D = sum of absolute AC grid charge, solar charge
  and discharge errors vs plan (kWh, covered slots only; four vs six
  not directly comparable). Import minus export at 0.07 EUR/kWh = net;
  delta vs first row of each group, unrounded before subtraction.
  End SoC is after all six hours. Unequal inventory is **not** savings.

| Case | Input | Modes | Import € | Export € | Net € | Δ € | End % | D |
|---|---|---|---:|---:|---:|---:|---:|---:|
|Cold|current|CCHNNN|1.340000|0|1.340000|0|58.67|4.520|
|Cold|prior|CCnNNNN|0.996914|0|0.996914|-0.343086|20|1.531|
|Cold heavy|current|CCHNNN|3.314000|0|3.314000|0|20|5.040|
|Cold heavy|prior|CCnNNNN|4.339753|0|4.339753|1.025753|20|6.000|
|Sparse|current|CCHNNN|1.340000|0|1.340000|0|58.67|4.520|
|Sparse|prior|CCnNNNN|0.996914|0|0.996914|-0.343086|20|1.531|
|Sparse heavy|current|CCHNNN|3.314000|0|3.314000|0|20|5.040|
|Sparse heavy|prior|CCnNNNN|4.339753|0|4.339753|1.025753|20|6.000|
|Sunny|history|CnNNNNN|0.242522|0.105000|0.137522|0|69.78|6.961|
|Sunny|bright|CnNNNNN|0.243407|0.105000|0.138407|0.000885|69.78|1.452|
|Sunny|overcast|CCnNNNN|0.532099|0.254453|0.277646|0.140123|77.78|8.316|
|Cloudy|history|CnNNNNN|1.349522|0|1.349522|0|20|5.661|
|Cloudy|bright|CnNNNNN|1.350407|0|1.350407|0.000885|20|11.352|
|Cloudy|overcast|CCnNNNN|0.914877|0|0.914877|-0.434646|20|2.401|
|High tail|limited|CnNNN|1.322494|0|1.322494|0|20|0.317|
|High tail|full|CCnNNNN|0.996914|0|0.996914|-0.325580|20|1.831|
|High tail|valued|CCHN|1.340000|0|1.340000|0.017506|58.67|0.100|
|Low tail|limited|CnNNN|0.562494|0|0.562494|0|20|0.317|
|Low tail|full|CnNNNCnN|0.568605|0|0.568605|0.006111|20|1.669|
|Low tail|valued|CCHN|1.340000|0|1.340000|0.777506|58.67|0.100|

No default change supported. A smaller prior leaves less energy and
hurts heavy load. Only the cloudy overcast call materially reduces
the weather bill here; the bright sunny call improves tracking but not
cost. Full coverage helps the expensive tail but not the cheap one.
The fixed credit buys excess stock. Defer prior calibration, forecast
source/accuracy threshold, horizon policy and salvage valuation pending
representative out-of-sample traces and comparable inventory.

## #21 rerun, 35 synthetic days

Same CLI JSON on base and candidate (SHA-256
a45bb8d9001ddd975c08bad6853161339f366e3eb157177014a25fa4a2ae0b15).
Every day ends at 20% after priced terminal demand. D unavailable for
fixed traces. Mode differences count initial hourly letters vs frozen,
excluding lowercase tails where noted.

| Run | Import € | Export € | Net € | D kWh |
|---|---:|---:|---:|---:|
|Self-consumption|252.760000|10.966667|241.793333|—|
|52a1db3 frozen, e0c0e73|227.450400|17.914815|209.535585|—|
|d983a7f reconstruction, replacement e0c0e73|227.450400|17.914815|209.535585|240.920000|
|Candidate cores unbounded|227.450400|17.914815|209.535585|180.905185|
|Budget only diagnostic|230.938445|17.188889|213.749557|136.494461|
|Bounded + NORMAL|233.240668|16.651166|216.589502|171.865109|

Original audit solver 683debb unavailable; equal totals do not establish
historical identity. Both candidate paths differ from frozen in 12 initial
modes of 770 (ignore n); unbounded differs on three days. Bounded is
−25.203831 EUR vs self-consumption but worse on all five costlyNight
days; +7.053917 vs frozen or reconstruction (19 worse days). The #10
quarter probe still costs 0.411519 vs 0.345563 EUR at 2db6f01, CCNH
vs CCNN, both 20%, zero exports. These are existing tradeoffs, not new
regressions or grounds to relax controls. Whether to improve post-window
dispatch remains open. No measured savings or release recommendation.
