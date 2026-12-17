# Configuration 4.7
Device settings are authoritative. Use Repair with the optimizer off after confirmed handback to select existing battery, PV and grid devices. Select None explicitly for unused meters. Check the linked IDs before enabling control.

Reserve (10–40%, default 10) is an optimizer goal, not a guaranteed emergency supply. It can cause paid grid refill one percentage point below the goal. At or below 8% native recovery takes precedence. The charge ledger resets independently at 7%. A legacy threshold above 10 and up to 20 is migrated once when available. Charge power above 6 kW migrates to 6. The inverter setting further limits grid charging. Polling is bounded to 10–60 seconds for optimization and 10–300 seconds otherwise. Stored outliers are bounded at runtime.

New batteries use native return (Internal, 0 W, grid disabled); upgraded devices retain custom defaults. Check defaults before enabling control: grid permission requires External and positive power within the configured maximum. Correct invalid legacy combinations before use.

Wear is optional (0–20 ct per discharged AC kWh, default zero). It affects planned net savings, not metered electricity bills or historic savings. Loss is per direction. PV detection and grid tolerance default to 50 W each (20–300 W). Kickstart defaults on. Price factor and minimum profit are no longer used. Existing daily history is not rebucketed after timezone changes.

Before rollout test upgrade, repair, polling and handback on a test hub. Record prior settings first: rollback does not reverse migrated values.
