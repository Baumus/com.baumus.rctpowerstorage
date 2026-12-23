'use strict';

const { Device } = require('homey');
const Connection = require('./rctjavalib/connection');

class RCTDevice extends Device {

  // Start before the first await, including subclass migrations.
  beginLifecycle() {
    this.stopPolling();
    this.lifecycle = {};
    this.deleted = false;
    this.conn = null;
    this._lastConnectAttempt = null;
    this.powerPoll = null;
    this.powerSample = null;
    return this.lifecycle;
  }

  async onInit(lifecycle = this.beginLifecycle(), { markAvailable = true } = {}) {
    if (this.lifecycle !== lifecycle) return;
    if (markAvailable) this.setAvailable();
    await this.ensureConnection();
    if (this.lifecycle === lifecycle) this.startPolling();
  }

  teardown() {
    if (this.deleted) return;
    this.deleted = true;
    this.lifecycle = {};
    this.powerPoll = null;
    this.powerSample = null;
    this.stopPolling();
    // Borrowed pool entry: close/cancelModeRequests would interrupt siblings.
    // The pinned pool owns idle retirement.
    this.conn = null;
  }

  async onUninit() {
    this.teardown();
  }

  async onDeleted() {
    this.teardown();
  }

  async ensureConnection({ throwOnError = false } = {}) {
    const { lifecycle } = this;
    const cancelled = () => {
      if (throwOnError) throw new Error('Device lifecycle ended');
      return false;
    };
    if (this.deleted) return cancelled();
    // Idle close or a pooled peer can retire a connection between polls.
    const address = this.getStoreValue('address');
    const port = this.getStoreValue('port');
    if (this.conn && address && port && this.conn !== Connection.getPooledConnection(address, port, 5000)) {
      this.conn = null;
    }
    if (!this.conn) {
      const now = Date.now();
      if (this._lastConnectAttempt && now - this._lastConnectAttempt < 10000) {
        this.log('Delaying reconnect after recent failure');
        if (throwOnError) throw new Error('Delaying reconnect after recent failure');
        return false;
      }
      this.conn = Connection.getPooledConnection(address, port, 5000);
      try {
        await this.conn.connect();
        if (lifecycle !== this.lifecycle) return cancelled();
      } catch (error) {
        if (lifecycle !== this.lifecycle) return cancelled();
        this._lastConnectAttempt = now;
        this.log('Error connecting to device:', error);
        this.conn = null;
        if (throwOnError) throw error;
        this.setUnavailable(`Could not connect to device at ${this.getStoreValue('address')}:${this.getStoreValue('port')}`);
        return false;
      }
    }
    return true;
  }

  validatePolling({ changedKeys, newSettings }) {
    if (!changedKeys.includes('polling_interval')) return;
    const max = this.driver?.id === 'energy-optimizer' ? 60 : 300;
    if (!Number.isInteger(newSettings.polling_interval) || newSettings.polling_interval < 10
      || newSettings.polling_interval > max) throw new Error('Invalid polling interval: 10–' + max + ' s');
  }

  applyPollingSetting(settings) {
    this.validatePolling(settings);
    if (!settings.changedKeys.includes('polling_interval') || !this.pollingInterval || this.deleted) return;
    const seconds = settings.newSettings.polling_interval;
    if (seconds * 1000 !== this.powerInterval) this.startPolling(seconds, false);
  }

  startPolling(seconds = this.getSetting('polling_interval') || 60, immediate = true) {
    if (this.deleted) return;
    const { lifecycle } = this;
    const max = this.driver?.id === 'energy-optimizer' ? 60 : 300;
    const interval = (Number.isInteger(seconds) ? Math.min(max, Math.max(10, seconds)) : 60) * 1000;
    this.powerInterval = interval;
    this.stopPolling();

    // Give slow telemetry one extra interval before superseding it.
    // Never delay optimizer ticks or let a stuck read disable polling.
    const telemetry = ['grid-meter', 'solar-panel', 'rct-power-storage-dc'].includes(this.driver?.id);
    let active;
    let timer;
    const tick = () => {
      if (lifecycle !== this.lifecycle || this.pollingInterval !== timer) return;
      if (telemetry && active && !active.skipped) {
        active.skipped = true;
        return;
      }
      const run = {};
      active = run;
      this.updateDeviceData().then(() => {
        if (active === run) active = null;
      }, (err) => {
        if (active === run) active = null;
        this.error('Update failed:', err);
      });
    };
    timer = setInterval(tick, interval);
    this.pollingInterval = timer;
    if (immediate) tick();
  }

  stopPolling() {
    if (this.pollingInterval) {
      clearInterval(this.pollingInterval);
      this.pollingInterval = null;
    }
  }

  // To be overridden by subclasses
  async updateDeviceData() {
    this.log('updateDeviceData() not implemented in subclass');
  }

}

module.exports = RCTDevice;
