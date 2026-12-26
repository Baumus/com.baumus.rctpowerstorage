# Energy control and evidence

The app owns Homey device lifecycle and control policy. External devices, prices and forecasts are inputs, not proof of execution.

1. **Acquire.** The battery, grid meter and solar drivers expose Homey capabilities. The shared [device layer](../lib/rct-device.js) uses the pinned RCT transport in lib/rctjavalib. A successful read does not prove that a value is fresh.
2. **Plan.** The [optimizer](../drivers/energy-optimizer/) combines measurements, settings, forecasts and prices. Its [calculation service](../drivers/energy-optimizer/services/strategy-calculation.js) uses optimization logic with a pinned solver in lib/javascript-lp-solver. See [reserve](optimizer-reserve.md), [losses](efficiency.md) and [negative prices](negative-prices.md).
3. **Execute.** [Strategy execution](../drivers/energy-optimizer/services/strategy-execution.js) and [battery mode](../drivers/energy-optimizer/services/battery-mode.js) bridge plans to device control. This crosses a physical safety boundary. Check protection and return behaviour independently of the plan.
4. **Verify.** Compare [slot delivery](slot-delivery.md) and fresh readings with the plan. Separate estimated energy from independent measurements, reserve from regular charging and revised slots from new demand. Use [offline replay](dispatch-replay.md) before live validation.

Review submodule updates in their upstream context and test their pinned revisions together in the packaged app. Keep hardware access and release credentials outside contributor environments. See [project gates](../AGENTS.md).
