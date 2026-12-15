# Import cost (#17)

Minimize forecast grid import (household shortfall plus grid charging minus
delivered discharge) times the Tibber final price in each slot, summed over
the horizon. PV surplus has no separate export credit. Historical inventory
prices and the solar ledger tariff are reporting values, not dispatch inputs.

- Margin: no minimum spread. The legacy Homey setting is labelled inactive;
  its stored value is not migrated.
- Wear: no assumed degradation charge. Physical conversion losses still apply.
- Terminal energy: the live LP keeps its existing bounds, with no required
  return to initial SoC and no terminal credit. Savings need not represent
  equal final inventory. Only the regression fixture forces 2.96 kWh at
  both ends: at 4% loss per direction, 1 kWh of grid charging in 15 minutes
  at 4 kW replaces 0.96 kWh withdrawn for 0.9216 kWh delivered.
