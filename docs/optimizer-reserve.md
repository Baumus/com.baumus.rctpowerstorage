# Optimizer operating reserve

Some installations only accept external charging above 8% reported battery SoC.
This observation is not a guaranteed firmware specification. Use a 10% planning
floor (or a higher configured floor), capped at the initial energy when below it.
The active optimizer checks capacity-weighted SoC with fractional precision at
dispatch and within a decided slot on the configured optimizer poll (10–59 s,
default 30 s). The battery display retains its own interval (default 20 s).
Changing either interval reschedules that device without an extra poll.
There is no reserve timer. Busy ticks are skipped; longer intervals can let
SoC fall further before intervention. Power metering for slot accounting is separate.

Display, planning and control share raw per-tower reads started less than one
second ago on the same live device and socket. The original acquisition time
counts toward the 10 s freshness limit. Only the display may substitute tower
one on failure or round to integer percent. Pre-write revalidation forces
a new sample independently of polling.

At dispatch and each poll, measured PV export or ongoing solar charging allows NORMAL instead of a reserve lock or unplanned refill. Without that evidence the following rules apply:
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
