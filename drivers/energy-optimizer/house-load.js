'use strict';

// Homey measure_power: grid import and battery charging are positive.
// Unknown capability values must not turn into zero-power samples.
function houseLoadWatts(grid, solar, battery) {
  if (![grid, solar, battery].every(Number.isFinite)) return null;
  return Math.max(0, grid + Math.max(0, solar) - battery);
}

module.exports = { houseLoadWatts };
