# Optimizer operating reserve

Some installations only accept external charging above 8% reported battery SoC.
This observation is not a guaranteed firmware specification. Use a 10% planning
floor (or a higher configured floor), capped at the initial energy when below it.
The active optimizer checks capacity-weighted SoC with fractional precision at
dispatch and on a separate 10 s timer within a decided slot. Busy ticks are skipped.

- Above 9% through 10%: prevent discharge, including during PV kickstart.
- Above 8% through 9%: allow a small grid purchase even at high prices.
  Budget = measured capacity times the fractional deficit to 10%. A planned
  grid charge at slot dispatch may continue toward its ordinary higher target.
- At or below 8%: hand control back to RCT for native recovery.

The normal meter, power, ownership, slot deadline and single-attempt guards
apply. A refill can end short due to losses, slot expiry or unavailable meters.
A completed charge releases control; the next eligible reserve check can lock
again. No additional attempt within the same slot. A lock may delay PV startup.
The reserve is not hardware protection: missing prices, invalid plans, stale
telemetry, app outages, manual changes, high loads and latency can defeat it.
Test the thresholds on site before relying on them.
