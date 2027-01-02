'use strict';

const deliveryMonitor = require('../../lib/delivery-monitor');

const { returnMode } = require('../../lib/settings-policy');

const migrate = require('./migration');
const readTowers = require('../../lib/tower-display');
const towerSoc = require('../../lib/tower-soc');
const modeControl = require('./mode-control');
const { acquiredAt, recordPower } = require('../../lib/power-sample');
const RCTDevice = require('../../lib/rct-device');
const { Identifier, SOCStrategy } = require('../../lib/rctjavalib/datagram');

class MyDevice extends RCTDevice {

  // Existing devices retain their custom settings on upgrade.
  async onAdded() {
    await this.setSettings({ native_return: true });
  }

  /**
   * onInit is called when the device is initialized.
   */
  async onInit() {
    const lifecycle = this.beginLifecycle();
    this.log('MyDevice has been initialized');
    await migrate(this, lifecycle);
    if (this.lifecycle !== lifecycle) return;

    // Initialize energy tracking
    this._lastUpdate = Date.now();
    this.displayReading = null;
    this._lastBatteryPower = 0;
    this._batteryTowerCount = null;
    this._tower1CapacityKWh = 0;
    this._tower2CapacityKWh = 0;

    await super.onInit(lifecycle, { markAvailable: false });
    if (this.lifecycle !== lifecycle || !this.conn) return;

    // Error handling for connection errors
    try {
      const snapshot = await readTowers(this);
      if (this.lifecycle !== lifecycle) return;
      this._controlTowerCount = snapshot.count;
      this._batteryTowerCount = snapshot.count;
      [this._tower1CapacityKWh, this._tower2CapacityKWh] = snapshot.capacities;
      const totalCapacityKWh = snapshot.total;

      const roundedCapacity = (Math.round(totalCapacityKWh * 10) / 10).toFixed(1);

      const batteryModules = [
        { serial: Identifier.BATTERY_MODULE_0_SERIAL, umax: Identifier.BATTERY_MODULE_0_UMAX, umin: Identifier.BATTERY_MODULE_0_UMIN },
        { serial: Identifier.BATTERY_MODULE_1_SERIAL, umax: Identifier.BATTERY_MODULE_1_UMAX, umin: Identifier.BATTERY_MODULE_1_UMIN },
        { serial: Identifier.BATTERY_MODULE_2_SERIAL, umax: Identifier.BATTERY_MODULE_2_UMAX, umin: Identifier.BATTERY_MODULE_2_UMIN },
        { serial: Identifier.BATTERY_MODULE_3_SERIAL, umax: Identifier.BATTERY_MODULE_3_UMAX, umin: Identifier.BATTERY_MODULE_3_UMIN },
        { serial: Identifier.BATTERY_MODULE_4_SERIAL, umax: Identifier.BATTERY_MODULE_4_UMAX, umin: Identifier.BATTERY_MODULE_4_UMIN },
        { serial: Identifier.BATTERY_MODULE_5_SERIAL, umax: Identifier.BATTERY_MODULE_5_UMAX, umin: Identifier.BATTERY_MODULE_5_UMIN },
        { serial: Identifier.BATTERY_MODULE_6_SERIAL, umax: Identifier.BATTERY_MODULE_6_UMAX, umin: Identifier.BATTERY_MODULE_6_UMIN },
      ];

      const tower1CapacityRounded = (Math.round(this._tower1CapacityKWh * 10) / 10).toFixed(1);
      const tower2CapacityRounded = this._batteryTowerCount >= 2
        ? (Math.round(this._tower2CapacityKWh * 10) / 10).toFixed(1)
        : '';

      const updateSettings = {
        // DeviceId: this.getData().id,
        // DeviceIP: this.getSetting('DeviceIP'),
        // DevicePort: this.getSetting('DevicePort'),
        battery_capacity: roundedCapacity.toString(),
        battery_tower_count: String(this._batteryTowerCount),
        battery_tower_1_capacity: tower1CapacityRounded,
        battery_tower_2_capacity: tower2CapacityRounded,
      };

      for (let i = 0; i < batteryModules.length; i++) {
        const serial = await this.conn.queryString(batteryModules[i].serial);
        if (this.lifecycle !== lifecycle) return;
        const umax = await this.conn.queryFloat32(batteryModules[i].umax);
        if (this.lifecycle !== lifecycle) return;
        const umin = await this.conn.queryFloat32(batteryModules[i].umin);
        if (this.lifecycle !== lifecycle) return;
        updateSettings[`battery_module_${i}_serial`] = serial;

        if (serial === '') {
          updateSettings[`battery_module_${i}_health`] = '';
        } else {
          updateSettings[`battery_module_${i}_health`] = (umax < 3.500 && umin >= 3.000) ? 'good' : 'bad';
        }
      }

      await this.setSettings(updateSettings);
    } catch (error) {
      if (this.lifecycle !== lifecycle) return;
      this.log('Error during initialization:', error);
      await this.handleConnectionError(error);
    }
  }

  /**
   * onDeleted is called when the user deleted the device.
   */
  async onDeleted() {
    await super.onDeleted();
  }

  /**
   * updateDeviceData handles regular updates to device capabilities.
   */
  async updateDeviceData() {
    const poll = {};
    this.powerPoll = poll;
    this.powerSample = null;
    if (this.deleted) return;
    const ok = await this.ensureConnection();
    if (this.powerPoll !== poll) return;
    if (!ok) {
      this.log('Connection failed, skipping update');
      return;
    }

    try {
      // Get current timestamp for energy calculations
      const now = Date.now();
      const timeDeltaHours = (now - this._lastUpdate) / (1000 * 60 * 60);

      // RCT 0x400f015b: positive discharge, negative charge (evcc-io/rct v0.3.0).
      const connection = this.conn;
      if (deliveryMonitor.pending.has(connection)) {
        await deliveryMonitor.pending.get(connection);
        if (this.powerPoll !== poll || this.conn !== connection) return;
      }
      const batteryPowerRaw = await connection.queryFloat32(Identifier.BATTERY_POWER_W);
      if (this.powerPoll !== poll) return;
      const received = acquiredAt(connection, Identifier.BATTERY_POWER_W, batteryPowerRaw);
      const batteryPowerHomey = -batteryPowerRaw; // INVERT for Homey convention

      // Set measure_power with Homey convention (+ charging, - discharging)
      await this.setCapabilityValue('measure_power', Math.round(batteryPowerHomey));
      if (this.powerPoll !== poll) return;

      // Keep custom capability with original RCT convention for backwards compatibility
      await this.setCapabilityValue('battery_power', Math.round(batteryPowerRaw));
      if (this.powerPoll !== poll) return;

      // Calculate cumulative energy separately for charging and discharging
      if (timeDeltaHours > 0) {
        const avgPower = (batteryPowerHomey + this._lastBatteryPower) / 2;
        const energyDelta = Math.abs(avgPower * timeDeltaHours) / 1000; // Convert Wh to kWh

        // Homey convention: positive = charging (consuming), negative = discharging (delivering)
        if (avgPower > 0) {
          // Battery is charging (consuming power)
          const currentCharged = this.getCapabilityValue('meter_power.charged') || 0;
          const newCharged = currentCharged + energyDelta;
          await this.setCapabilityValue('meter_power.charged', newCharged);
          if (this.powerPoll !== poll) return;
          this.log(`Charged: ${energyDelta.toFixed(3)} kWh, Total charged: ${newCharged.toFixed(2)} kWh`);
        } else if (avgPower < 0) {
          // Battery is discharging (delivering power to home)
          const currentDischarged = this.getCapabilityValue('meter_power.discharged') || 0;
          const newDischarged = currentDischarged + energyDelta;
          await this.setCapabilityValue('meter_power.discharged', newDischarged);
          if (this.powerPoll !== poll) return;
          this.log(`Discharged: ${energyDelta.toFixed(3)} kWh, Total discharged: ${newDischarged.toFixed(2)} kWh`);
        }
      }

      // Store for next calculation (in Homey convention!)
      this._lastBatteryPower = batteryPowerHomey;
      this._lastUpdate = now;

      // Trigger flow card with Homey convention value
      const tokens = { measure_power: Math.round(batteryPowerHomey) };
      const state = {};
      this.homey.flow.getDeviceTriggerCard('measure_power_changed').trigger(this, tokens, state);

      let snapshot;
      try {
        snapshot = await readTowers(this);
      } catch (error) {
        if (this.powerPoll !== poll || this.deleted) return;
        this.displayReading = null;
        this.log('Incomplete tower data', error);
        await this.setUnavailable(this.homey.__('status.tower_incomplete'));
        if (this.powerPoll === poll) await this.setCapabilityValue('measure_battery', null);
        return;
      }
      if (this.powerPoll !== poll || this.deleted) return;
      this._batteryTowerCount = snapshot.count;
      [this._tower1CapacityKWh, this._tower2CapacityKWh] = snapshot.capacities;
      this.displayReading = {
        snapshot, connection, lifecycle: this.lifecycle, socket: connection.conn,
      };
      await this.setCapMeasureBattery(snapshot.percent);
      if (this.powerPoll !== poll) return;

      // Grid power (keep custom capability)
      if (deliveryMonitor.pending.has(this.conn)) {
        await deliveryMonitor.pending.get(this.conn);
        if (this.powerPoll !== poll || this.conn !== connection) return;
      }
      const tgridpower = await this.conn.queryFloat32(Identifier.TOTAL_GRID_POWER_W);
      if (this.powerPoll !== poll) return;
      await this.setCapabilityValue('total_grid_power', Math.round(tgridpower));
      if (this.powerPoll !== poll) return;

      // Household load (keep custom capability)
      if (deliveryMonitor.pending.has(this.conn)) {
        await deliveryMonitor.pending.get(this.conn);
        if (this.powerPoll !== poll || this.conn !== connection) return;
      }
      const loadhousehold = await this.conn.queryFloat32(Identifier.LOAD_HOUSEHOLD_POWER_W);
      if (this.powerPoll !== poll) return;
      await this.setCapabilityValue('load_household', Math.round(loadhousehold));
      if (this.powerPoll !== poll) return;

      // SOC Strategy
      if (deliveryMonitor.pending.has(this.conn)) {
        await deliveryMonitor.pending.get(this.conn);
        if (this.powerPoll !== poll || this.conn !== connection) return;
      }
      const deviceSOCStrategy = await this.conn.query(Identifier.POWER_MNG_SOC_STRATEGY);
      if (this.powerPoll !== poll) return;
      await this.setCapSOCStrategy(deviceSOCStrategy);
      if (this.powerPoll !== poll) return;

      // Battery mode (using RCT convention for backwards compatibility)
      if (batteryPowerRaw < -15) {
        await this.setCapabilityValue('battery_modus', 'charge');
        if (this.powerPoll !== poll) return;
      } else if (batteryPowerRaw > 15) {
        await this.setCapabilityValue('battery_modus', 'discharge');
        if (this.powerPoll !== poll) return;
      } else {
        await this.setCapabilityValue('battery_modus', 'idle');
        if (this.powerPoll !== poll) return;
      }

      // Solar power (keep custom capability)
      if (deliveryMonitor.pending.has(this.conn)) {
        await deliveryMonitor.pending.get(this.conn);
        if (this.powerPoll !== poll || this.conn !== connection) return;
      }
      const solarpowera = await this.conn.queryFloat32(Identifier.SOLAR_GEN_A_POWER_W);
      if (this.powerPoll !== poll) return;
      if (deliveryMonitor.pending.has(this.conn)) {
        await deliveryMonitor.pending.get(this.conn);
        if (this.powerPoll !== poll || this.conn !== connection) return;
      }
      const solarpowerb = await this.conn.queryFloat32(Identifier.SOLAR_GEN_B_POWER_W);
      if (this.powerPoll !== poll) return;
      const solarpower = solarpowera + solarpowerb;
      await this.setCapSolarPower(Math.round(solarpower));
      if (this.powerPoll !== poll) return;

      recordPower(this, poll, Math.round(batteryPowerHomey), received);
      this.setAvailable();
    } catch (error) {
      if (this.powerPoll !== poll) return;
      this.powerSample = null;
      // The transport already destroyed the timed-out stream. Closing the
      // pool here can retire a queued peer's replacement connection.
      if (error.code === 'RCT_RX_TIMEOUT') {
        this.log('Battery poll receive timeout', error);
        await this.setUnavailable('Device is currently unavailable due to an error.');
        return;
      }
      await this.handleConnectionError(error);
    }
  }

  async handleConnectionError(error) {
    this.log('Error in device operation:', error);
    if (this.conn) {
      try {
        this.conn.close();
      } catch (e) {}
      this.conn = null;
    }

    if (error.code === 'EHOSTUNREACH') {
      await this.setUnavailable(`The target device ${this.getStoreValue('address')}:${this.getStoreValue('port')} is unreachable.`);
    } else {
      await this.setUnavailable('Device is currently unavailable due to an error.');
    }
  }

  // Check if solar_power has changed and set the new value triggering the flow card "Solar Power has changed"
  async setCapSolarPower(value) {
    const { lifecycle } = this;
    if (this.getCapabilityValue('solar_power') !== value) {
      await this.setCapabilityValue('solar_power', value);
      if (this.lifecycle !== lifecycle) return;
      const tokens = { Watt: value };
      const state = {};
      this.homey.flow.getDeviceTriggerCard('solar_power_changed').trigger(this, tokens, state);
    }
  }

  // Check if soc_strategy has changed and set the new value triggering the flow card "SOC Strategy has changed"
  async setCapSOCStrategy(value) {
    const { lifecycle } = this;
    if (this.getCapabilityValue('soc_strategy') !== value) {
      await this.setCapabilityValue('soc_strategy', value);
      if (this.lifecycle !== lifecycle) return;
      const tokens = { soc_strategy: value };
      const state = {};
      this.homey.flow.getDeviceTriggerCard('soc_strategy_changed').trigger(this, tokens, state);
    }
  }

  // Check if SOC has changed and set the new value triggering the flow card "The SOC has changed"
  async setCapMeasureBattery(value) {
    const { lifecycle } = this;
    if (this.getCapabilityValue('measure_battery') !== value) {
      await this.setCapabilityValue('measure_battery', value);
      if (this.lifecycle !== lifecycle) return;
      this.triggerSOCHasChanged(value);

      const tokens = { measure_battery: value };
      const state = {};
      this.homey.flow.getDeviceTriggerCard('measure_battery_changed').trigger(this, tokens, state);
    }
  }

  // Trigger the flow card "The SOC has changed"
  triggerSOCHasChanged(value) {
    const tokens = { soc: value };
    const state = {};

    const { lifecycle } = this;
    this.driver.ready().then(() => {
      if (this.lifecycle !== lifecycle) return;
      this.driver.triggerSOCChanged(this, tokens, state);
    });
  }

  async reportModeFailure(error, step) {
    if (this.conn) {
      try {
        this.conn.close();
      } catch (closeError) {
        this.log('Error closing connection:', closeError);
      }
      this.conn = null;
    }
    if (error.modeResult) step = ['strategy', 'external power', 'grid power'][error.modeResult.verified] || step;
    const result = step === 'connection' || step === 'strategy' ? 'unknown' : 'partial';
    const failure = new Error(`Inverter mode ${result} at ${step}: ${error.message}`, { cause: error });
    failure.code = error.code;
    try {
      await this.setUnavailable(error.code === 'EHOSTUNREACH'
        ? `The target device ${this.getSetting('DeviceIP')}:${this.getSetting('DevicePort')} is unreachable.`
        : 'Device is currently unavailable due to an error.');
    } catch (statusError) {
      this.log('Error reporting unavailable device:', statusError);
    }
    throw failure;
  }

  async matchesGridCharge(watts) {
    return modeControl.matchesGridCharge(this, watts);
  }

  async readDelivery(trace = {}, valid = () => true) {
    trace.phase = 'connect';
    await this.ensureConnection({ throwOnError: true });
    const { conn } = this;
    const began = Date.now();
    trace.queuedAt = began;
    trace.phase = 'queue';
    const check = () => {
      if (!valid()) throw new Error('Expired delivery read');
    };
    check();
    // Read both registers in one FIFO job. Earlier jobs can repopulate
    // the cache after a caller-side eviction.
    let socket = conn.conn;
    const checkSource = () => {
      if (this.conn !== conn || Date.now() < began) throw new Error('Delivery source changed');
      if (socket !== conn.conn || socket?.destroyed) {
        const error = new Error('Delivery source changed');
        const retired = socket?.destroyed && conn.conn === null;
        if (retired || (socket && conn.conn && socket !== conn.conn && !conn.conn.destroyed)) {
          error.code = 'RCT_DELIVERY_SOCKET_ROTATED';
        }
        throw error;
      }
    };
    const registers = [Identifier.BATTERY_POWER_W, Identifier.TOTAL_GRID_POWER_W];
    const readPair = async () => {
      trace.queueMs = Date.now() - began;
      if (socket === null && conn.conn === null && this.conn === conn) {
        check();
        await conn.connect();
        socket = conn.conn;
        if (!socket) throw new Error('Delivery source changed');
      }
      trace.pairAt = Date.now();
      const pair = [];
      for (const register of registers) {
        checkSource();
        check();
        trace.phase = pair.length ? 'grid' : 'battery';
        const start = Date.now();
        trace.registerAt = start;
        if (start - trace.pairAt > 5000) throw new Error('Invalid delivery pair');
        conn.cache.entries.delete(register.id);
        try {
          pair.push(await conn._queryNow(register));
        } finally {
          trace[`${trace.phase}Ms`] = Date.now() - start;
        }
      }
      checkSource();
      return pair;
    };
    const [raw, gridW] = conn._enqueueRequest && conn._queryNow
      ? await deliveryMonitor.priority(conn, () => conn._enqueueRequest(readPair))
      : await Promise.all(registers.map((register) => {
        conn.cache.entries.delete(register.id);
        return conn.queryFloat32(register);
      }));
    const at = Date.now();
    if (conn !== this.conn || at < began) throw new Error('Delivery source changed');
    trace.phase = 'validate';
    checkSource();
    if (!Number.isFinite(raw)) throw new Error('Invalid delivery pair');
    return {
      batteryW: -raw, gridW, at, span: at - (trace.pairAt ?? began),
    };
  }

  async onSettings(settings) {
    if (settings.changedKeys.some((key) => key.startsWith('default_') || key === 'native_return'
      || key === 'max_grid_charge_power' || key === 'enable_inverter_management')) {
      const next = { ...this.getSettings(), ...settings.newSettings };
      if (next.enable_inverter_management !== false || settings.changedKeys.some((key) => key !== 'enable_inverter_management')) {
        returnMode(next);
      }
    }
    this.applyPollingSetting(settings);
  }

  // Control must not reuse a persisted Homey capability or substitute tower 1 on failure.
  getDisplayReading() {
    const data = this.displayReading;
    if (!data || this.deleted || data.connection !== this.conn || data.lifecycle !== this.lifecycle
      || data.socket !== this.conn?.conn || data.socket?.destroyed || !this.getAvailable()) return null;
    const { measuredAt, stored, total } = data.snapshot;
    const age = Date.now() - measuredAt;
    const limit = 1000 * (Number(this.getSetting('polling_interval')) || 60) + 10000;
    if (!(age >= 0 && age <= limit && total > 0 && stored >= 0 && stored <= total)) return null;
    return {
      measuredAt, currentSoc: stored / total, storedKWh: stored, batteryCapacity: total,
    };
  }

  setControlTowers(capacities) {
    this._controlTowerCount = capacities.length;
    this.controlCapacities = capacities;
  }

  async readControlSoc(precise = false, sample = null) {
    const percent = (fraction) => (precise ? Number((fraction * 100).toFixed(4)) : Math.round(fraction * 100));
    await this.ensureConnection({ throwOnError: true });
    const { conn, lifecycle } = this;
    const socket = conn.conn;
    const read = async (register) => {
      const { value, started } = await towerSoc(this, register, { fresh: !sample || sample.fresh, sample });
      if (this.deleted || this.lifecycle !== lifecycle || this.conn !== conn || conn.conn !== socket
        || socket?.destroyed) throw new Error('Battery source changed');
      if (sample) sample.started = Math.min(sample.started, started);
      return value;
    };
    const first = await read(Identifier.BATTERY_TOWER_1_SOC);
    if (this._controlTowerCount === 1) return percent(first);
    const [a, b] = this.controlCapacities || [this._tower1CapacityKWh, this._tower2CapacityKWh];
    if (this._controlTowerCount !== 2 || !(a > 0 && b > 0) || !Number.isFinite(a + b)) {
      throw new Error('Unknown battery configuration');
    }
    const second = await read(Identifier.BATTERY_TOWER_2_SOC);
    return percent((first * a + second * b) / (a + b));
  }

  // Set Inverter to disable battery discharge mode
  async disableBatteryDischarge(control) {
    return modeControl.apply(this, (guard) => this.writeDischargeLock(guard), control);
  }

  async writeDischargeLock(guard) {
    this.log('disableBatteryDischarge called');
    const isEnabled = await this.getSetting('enable_inverter_management');
    if (!isEnabled) {
      throw new Error('Inverter Management is disabled. Enable it in the device settings to use this action.');
    }

    let step = 'connection';
    try {
      await this.ensureConnection({ throwOnError: true });
      step = 'strategy';
      if (!await modeControl.writeMode(this, [
        SOCStrategy.EXTERNAL,
        0,
        true,
      ], guard)) return;
      step = 'SOC reporting';
      await this.setCapSOCStrategy(SOCStrategy.toString(SOCStrategy.EXTERNAL));
    } catch (error) {
      this.log('Error setting disable battery discharge mode:', error);
      if (error.code === 'BATTERY_NOT_NORMAL') {
        this.log(`Battery not in normal operation - discharge lock skipped: ${error.message}`);
        throw error;
      }
      if (guard && !guard.current()) throw error;
      await this.reportModeFailure(error, step);
    }
  }

  // Set Inverter to enable solar charging mode
  async enableDefaultOperatingMode(control) {
    return modeControl.apply(this, (guard) => this.writeDefaultMode(guard), control);
  }

  async writeDefaultMode(guard) {
    this.log('enableDefaultOperatingMode called');
    const isEnabled = await this.getSetting('enable_inverter_management');
    if (!isEnabled) {
      throw new Error('Inverter Management is disabled. Enable it in the device settings to use this action.');
    }
    const [defaultSocStrategy, defaultMaxGridChargePower, defaultUseGridPowerEnabled] = returnMode({
      native_return: this.getSetting('native_return'),
      default_soc_strategy: this.getSetting('default_soc_strategy'),
      default_max_grid_charge_power: this.getSetting('default_max_grid_charge_power'),
      default_use_grid_power_enabled: this.getSetting('default_use_grid_power_enabled'),
      max_grid_charge_power: this.getSetting('max_grid_charge_power'),
    });

    let step = 'connection';
    try {
      await this.ensureConnection({ throwOnError: true });
      step = 'strategy';
      if (!await modeControl.writeMode(this, [
        Object.entries(SOCStrategy).find(([_, value]) => SOCStrategy.toString(value) === defaultSocStrategy)?.[1] ?? null,
        defaultMaxGridChargePower,
        defaultUseGridPowerEnabled,
      ], guard)) return;
      step = 'SOC reporting';
      await this.setCapSOCStrategy(defaultSocStrategy);
    } catch (error) {
      this.log('Error setting enable solar charging mode:', error);
      if (error.code === 'BATTERY_NOT_NORMAL') {
        this.log(`Battery not in normal operation - default mode skipped: ${error.message}`);
        throw error;
      }
      if (guard && !guard.current()) throw error;
      await this.reportModeFailure(error, step);
    }
  }

  // Set Inverter to enable grid charging mode
  async enableGridCharging(control) {
    return modeControl.apply(this, (guard) => this.writeGridCharge(guard, control?.watts), control);
  }

  async writeGridCharge(guard, watts) {
    this.log('enableGridCharging called');
    const isEnabled = await this.getSetting('enable_inverter_management');
    if (!isEnabled) {
      throw new Error('Inverter Management is disabled. Enable it in the device settings to use this action.');
    }
    const maxGridPower = await this.getSetting('max_grid_charge_power');
    if (watts !== undefined && !(watts > 0 && watts <= maxGridPower && watts <= 6000)) {
      throw new Error('Grid charge limit changed');
    }

    let step = 'connection';
    try {
      await this.ensureConnection({ throwOnError: true });
      step = 'strategy';
      if (!await modeControl.writeMode(this, [
        SOCStrategy.EXTERNAL,
        -1 * (watts ?? maxGridPower),
        true,
      ], guard)) return;
      step = 'SOC reporting';
      await this.setCapSOCStrategy(SOCStrategy.toString(SOCStrategy.EXTERNAL));
    } catch (error) {
      this.log('Error setting enable grid charging mode:', error);
      if (error.code === 'BATTERY_NOT_NORMAL') {
        this.log(`Battery not in normal operation - grid charging skipped: ${error.message}`);
        throw error;
      }
      if (guard && !guard.current()) throw error;
      await this.reportModeFailure(error, step);
    }
  }

}

module.exports = MyDevice;
