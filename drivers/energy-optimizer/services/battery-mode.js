'use strict';

const evidence = require('./charge-evidence');

const { BATTERY_MODE } = require('../strategy-execution-core');

/**
 * Apply the decided battery mode to the battery device.
 * Host-based service module: operates on the EnergyOptimizerDevice instance.
 */
async function applyBatteryMode(host, batteryDevice, decision, control) {
  const { mode, intervalIndex, reason } = decision;
  const lastMode = host.lastBatteryMode;
  const priceInfo = intervalIndex >= 0 && host.priceCache[intervalIndex]
    ? `(${host.priceCache[intervalIndex].total.toFixed(4)} €/kWh)`
    : '';

  switch (mode) {
    case BATTERY_MODE.CHARGE:
      host.log(`CHARGE requested (index ${intervalIndex})`);
      host.log(`   → ${reason}`);

      if (typeof batteryDevice.enableGridCharging === 'function') {
        if (!await batteryDevice.enableGridCharging(control)) return false;
        host.log('   ✓ enableGridCharging() completed successfully');
        const slot = decision.slot || host.delivery;
        if (slot?.charge && host.delivery !== slot) return false;
        const phase = evidence.state(slot) || 'requested';
        await host.setCapabilityValueIfChanged('optimizer_status', host.homey.__(evidence.key(slot, phase)));

        if (lastMode !== mode) {
          await host.logBatteryModeChange(slot?.reserve ? 'RESERVE' : mode, priceInfo);
        }
      } else {
        throw new Error('Battery device does not have enableGridCharging method');
      }
      break;

    case BATTERY_MODE.NORMAL:
      host.log(`🏠 NORMAL MODE (index ${intervalIndex})`);
      host.log(`   → ${reason}`);

      if (typeof batteryDevice.enableDefaultOperatingMode === 'function') {
        if (!await batteryDevice.enableDefaultOperatingMode(control)) return false;
        if (decision.onKickstartConfirmed && !control.current()) return false;
        const confirmedKickstart = decision.onKickstartConfirmed?.();
        decision.slot?.verified();
        host.log('   ✓ enableDefaultOperatingMode() completed successfully');
        try {
          await host.setCapabilityValueIfChanged('optimizer_status', host.homey.__('status.battery_use_enabled'));
          if (decision.kickstartSuperseded?.()) return false;
          if (lastMode !== mode) await host.logBatteryModeChange(mode, priceInfo);
        } catch (error) {
          // A reporting failure must not invalidate the plan and cancel its reassessment.
          if (!confirmedKickstart) throw error;
          host.error('PV kickstart reporting failed', error);
          if (decision.kickstartSuperseded()) return false;
        }
      } else {
        throw new Error('Battery device does not have enableDefaultOperatingMode method');
      }
      break;

    case BATTERY_MODE.CONSTANT:
      host.log(`🔒 CONSTANT MODE (index ${intervalIndex})`);
      host.log(`   → ${reason}`);

      if (typeof batteryDevice.disableBatteryDischarge === 'function') {
        if (!await batteryDevice.disableBatteryDischarge(control)) return false;
        decision.slot?.verified();
        host.log('   ✓ disableBatteryDischarge() completed successfully');
        await host.setCapabilityValueIfChanged('optimizer_status', host.homey.__('status.solar_charging'));

        if (lastMode !== mode) {
          await host.logBatteryModeChange(mode);
        }
      } else {
        throw new Error('Battery device does not have disableBatteryDischarge method');
      }
      break;

    default:
      throw new Error(`Unknown mode: ${mode}`);
  }
  return true;
}

module.exports = {
  applyBatteryMode,
};
