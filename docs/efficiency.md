# Battery loss and import cost (#16)

Decision only, based on source at `f646b58` and synthetic offline examples.
No change to the UI, settings, defaults, baseline or runtime. These are not
observations of installed devices or claims about live dispatch.

## Decision

Keep `battery_efficiency_loss` as **percent of energy entering each leg**.
Proposed label: “Battery energy loss per direction (%)”. Proposed hint:
“Applied once when charging and once when discharging. At 10%, 1 kWh
charged from the grid delivers 0.81 kWh to the load.”

For a saved number L, each efficiency is 1 − L/100. Multiply them to get
round-trip efficiency η. For a fixed local load, the objective here is the
lowest total Tibber import cost (sum of imported kWh × slot import price).
Do not require a fixed margin or offset costs with separate export revenue.
For a grid-only cycle returning to the same stored energy, buying at p
ct/kWh costs p/η ct per delivered kWh. Shift only for a cost reduction;
at equality either schedule costs the same. This two-slot comparison assumes
sufficient power, storage and demand, not a general scheduling rule.

**Anonymous offline example:** 4% each way gives 1 kWh in, 0.96 kWh
stored and 0.9216 kWh delivered. With zero margin, 20/0.9216 ≈ 21.7014
ct/kWh. For 1 kWh of later demand, importing directly at 21.6 ct/kWh
is cheaper. At 21.8, buying 1 kWh early and importing the remaining
0.0784 kWh later costs 20 + 0.0784 × 21.8 = 21.70912 ct.
See [the offline LP regression](../test/efficiency.test.js).

## Why retain the unit?

- `bdec429` introduced “Battery Efficiency Loss (%)”. The hint mentions
  charging and discharging cycles (typically 5–10%) without specifying
  the denominator. The early heuristic multiplied price once by 1 + L/100;
  that approximation does not establish a round-trip setting.
- `d63b233` introduced separate LP efficiencies. In
  [optimizer-core.js](../drivers/energy-optimizer/optimizer-core.js),
  stored energy increases by input × charge efficiency and decreases by
  delivered energy / discharge efficiency. The [existing solver test](../test/optimizer-lp-integration.test.js)
  expects 0.81 kWh from 1 kWh at 10%.
- [Compose](../drivers/energy-optimizer/driver.compose.json) specifies a
  number from 0 to 25 in steps of 1, initial value 10.
  [device.js](../drivers/energy-optimizer/device.js) normalizes valid
  percentages to fractions; [strategy calculation](../drivers/energy-optimizer/services/strategy-calculation.js)
  passes that fraction as `efficiencyLoss`. Saved 10 means 0.10 loss
  per leg, not a stored fraction or a measured cycle loss.

## Compatibility and fixtures

Use an identity migration: preserve the key and all saved numbers, including
zero; no writes, rescaling, rounding or inference from the default. Missing
values retain the existing fallback of 10. Leave other settings, including
`min_profit_cent_per_kwh`, untouched. Repeated upgrades and rollback need
no conversion. A future cycle-loss option would require a distinct,
explicitly selected unit; never switch existing devices implicitly.

Offline fixture expectations (saved % → normalized loss → delivered kWh
from 1 kWh): 0 → 0 → 1; 4 → 0.04 → 0.9216; 10 → 0.10 → 0.81;
25 → 0.25 → 0.5625. Missing → 0.10 → 0.81 without writing a value.

Homey references checked 2026-12-15 for planning and implementation:
[Device Settings](https://apps.developer.homey.app/the-basics/devices/settings)
defines the ID and initial numeric value. SDK v3
[getSetting](https://apps-sdk-v3.developer.homey.app/Device.html#getSetting)
reads a current value;
[onSettings](https://apps-sdk-v3.developer.homey.app/Device.html#onSettings)
reports user changes with old/new settings and changed keys.
[setSettings](https://apps-sdk-v3.developer.homey.app/Device.html#setSettings)
writes settings without invoking that callback. An initial value is not a
migration mechanism.

## Historical comparison only

The margin setting introduced in `e9917d0` has a manifest value of 6
ct/kWh. For the issue's historical example only, add 6 **per delivered
kWh** after accounting for a 20 ct/kWh purchase:

| Interpretation of 10% | η | Historical threshold (ct/kWh delivered) |
| --- | ---: | ---: |
| Loss per direction (retained) | 0.90 × 0.90 = 0.81 | 20/0.81 + 6 ≈ 30.6914 |
| Loss for the entire cycle (not selected) | 0.90 | 20/0.90 + 6 ≈ 28.2222 |

Neither historical threshold is the import-cost objective above.
