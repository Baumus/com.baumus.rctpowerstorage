'use strict';

// Reporting only: never feed historical prices back into dispatch.
module.exports = function planSavings(plan, openingPrice, loss) {
  const { economics, plannedCharging } = plan;
  if (!economics) return plan;
  const { initialEnergyKWh, terminalEnergyKWh, netReductionEur } = economics;
  const delta = terminalEnergyKWh - initialEnergyKWh;
  if (!Number.isFinite(delta) || !Number.isFinite(netReductionEur)) return plan;
  let adjustment = 0;
  if (delta < -1e-6) {
    if (!Number.isFinite(openingPrice)) return plan;
    adjustment = delta * openingPrice;
  } else if (delta > 1e-6) {
    const input = plannedCharging?.totalEnergyKWh;
    const cost = plannedCharging?.totalCostEur;
    if (!Number.isFinite(input) || input <= 0 || !Number.isFinite(cost)
      || !Number.isFinite(loss) || loss < 0 || loss >= 1) return plan;
    adjustment = cost * Math.min(1, delta / (input * (1 - loss)));
  }
  const adjusted = netReductionEur + adjustment;
  if (!Number.isFinite(adjusted)) return plan;
  const savings = Math.max(0, adjusted);
  return {
    ...plan,
    savings,
    economics: {
      ...economics,
      inventoryAdjustmentEur: adjustment,
      inventoryAdjustedSavingsEur: adjusted,
      savings,
    },
  };
};
