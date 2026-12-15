# Import cost (#17)

Minimize forecast grid import (household shortfall plus grid charging minus
delivered discharge) times the Tibber final price in each slot, summed over
the horizon. PV surplus has no separate export credit. Historical inventory
prices and the solar ledger tariff are reporting values, not dispatch inputs.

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
