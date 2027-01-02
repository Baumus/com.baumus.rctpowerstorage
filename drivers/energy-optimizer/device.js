'use strict';

const { Identifier, BatteryStatus } = require('../../lib/rctjavalib/datagram');
const policy = require('../../lib/settings-policy');

const { slotStart } = require('./price-recovery-core');
const readDecisionInputs = require('./services/decision-inputs');
const delivery = require('./services/slot-delivery');
const modeControl = require('../rct-power-storage-dc/mode-control');
const RCTDevice = require('../../lib/rct-device');
const {
  getIntervalOfDay,
  getPriceAtTime,
} = require('./time-scheduling-core');
const {
  INTERVAL_MINUTES,
  DEFAULT_CHARGE_POWER_KW,
  DEFAULT_TARGET_SOC,
  DEFAULT_MIN_SOC_THRESHOLD,
  DEFAULT_EFFICIENCY_LOSS_PERCENT,
  SOLAR_FEED_IN_TARIFF_EUR_PER_KWH,
  DEFAULT_FORECAST_DAYS,
} = require('./constants');

const { fetchWithRetry } = require('./services/http-client');
const storeWriteQueue = require('./services/store-write-queue');
const capabilityUtils = require('./services/capability-utils');
const tibberPrices = require('./services/tibber-prices');
const batteryTracking = require('./services/battery-tracking');
const dataCollection = require('./services/data-collection');
const gridPowerService = require('./services/grid-power');
const reserve = require('./services/reserve');
const strategyExecutionService = require('./services/strategy-execution');
const batteryModeService = require('./services/battery-mode');
const strategyCalculationService = require('./services/strategy-calculation');
const batteryCostService = require('./services/battery-cost');
const batteryStatusService = require('./services/battery-status');
const batteryEnergyCostService = require('./services/battery-energy-cost');
const dashboardSummaryService = require('./services/dashboard-summary');
const savingsHistoryService = require('./services/savings-history');
const timelineService = require('./services/timeline');
const deviceLookupCache = require('./services/device-lookup-cache');
const deviceUtils = require('./services/device-utils');

// Match the optimizer's numeric controls in driver.compose.json.
const optimizerRanges = policy.ranges;

function validateSettings(settings, changedKeys) {
  for (const key of Object.keys(optimizerRanges)) {
    if (settings[key] === undefined && !changedKeys.includes(key)) continue;
    policy.validate(key, settings[key]);
  }
  if (changedKeys.includes('pv_kickstart') && typeof settings.pv_kickstart !== 'boolean') {
    throw new Error('Invalid setting: pv_kickstart');
  }
  for (const key of ['battery_device_id', 'tibber_token', 'tibber_home_id', 'grid_device_id', 'solar_device_id']) {
    const value = settings[key];
    if (value === undefined && !changedKeys.includes(key)) continue;
    const optional = key === 'grid_device_id' || key === 'solar_device_id';
    if (typeof value !== 'string' || (!optional && !value.trim())) throw new Error(`Invalid setting: ${key}`);
  }
}

class EnergyOptimizerDevice extends RCTDevice {

  // Homey exposes availability as a boolean, not the current reason.
  // Any subsequent unavailable report supersedes our configuration error.
  setUnavailable(message) {
    this.configUnavailable = false;
    this.modeUnavailable = false;
    return super.setUnavailable(message);
  }

  sanitizeSettingsForLog(settings = {}) {
    const sensitiveKeys = new Set([
      'tibber_token',
      'tibber_home_id',
    ]);

    return Object.entries(settings).reduce((result, [key, value]) => {
      if (sensitiveKeys.has(key)) {
        result[key] = value ? '[redacted]' : value;
        return result;
      }

      result[key] = value;
      return result;
    }, {});
  }

  _sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async _fetchWithRetry(url, options, retryOptions) {
    return fetchWithRetry(this, url, options, retryOptions);
  }

  /**
   * Queue store writes and flush them in a throttled batch.
   * Reduces flash/IO churn from frequent setStoreValue() calls.
   */
  queueStoreValue(key, value, { immediate = false } = {}) {
    return storeWriteQueue.queueStoreValue(this, key, value, { immediate });
  }

  _scheduleStoreFlush() {
    storeWriteQueue.scheduleStoreFlush(this);
  }

  async flushStoreWrites() {
    await storeWriteQueue.flushStoreWrites(this);
  }

  /**
   * onInit is called when the device is initialized.
   */
  // Override: Virtual device needs no physical connection
  async ensureConnection() {
    // No physical connection needed for optimizer
    return true;
  }

  /**
   * Helper: Get setting with fallback default value
   */
  getSettingOrDefault(key, fallback) {
    let value;
    if (typeof this.getSetting === 'function') {
      value = this.getSetting(key);
    } else if (typeof this.getSettings === 'function') {
      const settings = this.getSettings() || {};
      value = settings[key];
    }
    return (value === null || value === undefined || value === '') ? fallback : value;
  }

  /**
   * Invalidate device/driver caches (call when devices change or on error)
   */
  _invalidateDeviceCache(driverId = null, deviceId = null) {
    return deviceLookupCache.invalidateDeviceCache(this, driverId, deviceId);
  }

  /**
   * Helper: Safely get a driver by ID (with TTL cache)
   */
  getDriverSafe(id) {
    return deviceLookupCache.getDriverSafe(this, id);
  }

  /**
   * Helper: Get device by driver and device ID (with TTL cache)
   */
  getDeviceById(driverId, deviceId) {
    return deviceLookupCache.getDeviceById(this, driverId, deviceId);
  }

  /**
   * Helper: Safely get capability value from a device
   */
  getCapabilitySafe(device, capabilityId) {
    return deviceUtils.getCapabilitySafe(this, device, capabilityId);
  }

  /**
   * Helper: Format date/time in localized format with timezone
   */
  formatLocalizedTime(date) {
    return deviceUtils.formatLocalizedTime(this, date);
  }

  /**
   * Helper: Check if debug logging is enabled
   */
  isDebugEnabled() {
    return !!this.getSetting('debug_logging');
  }

  /**
   * Helper: Log only when debug is enabled
   */
  debug(...args) {
    if (this.isDebugEnabled()) this.log(...args);
  }

  /**
   * Helper: Rate-limited logging per category (max once per N ms)
   */
  logThrottled(category, intervalMs, ...args) {
    capabilityUtils.logThrottled(this, category, intervalMs, ...args);
  }

  /**
   * Helper: Set capability value only if it actually changed.
   * Reduces event spam and CPU usage.
   */
  async setCapabilityValueIfChanged(capabilityId, nextValue, { tolerance = null } = {}) {
    return capabilityUtils.setCapabilityValueIfChanged(this, capabilityId, nextValue, { tolerance });
  }

  /**
   * Normalize and validate numeric settings
   */
  normalizeNumericSettings(settings) {
    const read = (key, fallback) => (settings ? settings[key] ?? fallback : this.getSettingOrDefault(key, fallback));
    const targetSoc = Number(read('target_soc', DEFAULT_TARGET_SOC));
    this.normalizedTargetSoc = Math.min(100, Math.max(0, targetSoc)) / 100;

    const chargePowerKW = Number(read('charge_power_kw', DEFAULT_CHARGE_POWER_KW));
    this.normalizedChargePowerKW = Number.isFinite(chargePowerKW) && chargePowerKW >= 1 ? Math.min(6, chargePowerKW) : DEFAULT_CHARGE_POWER_KW;

    const tariff = read('solar_feed_in_cent_per_kwh', null);
    this.solarTariffEurPerKWh = Number.isFinite(tariff) && tariff >= 0 && tariff <= 100 ? tariff / 100 : SOLAR_FEED_IN_TARIFF_EUR_PER_KWH;
    const efficiencyLoss = Number(read('battery_efficiency_loss', DEFAULT_EFFICIENCY_LOSS_PERCENT));
    this.normalizedEfficiencyLoss = Math.min(50, Math.max(0, efficiencyLoss)) / 100;
  }

  async onInit() {
    const lifecycle = this.beginLifecycle();
    this.cancelControl();
    this.recoveryEvents = [];
    this.batteryPause = null;
    this.controlledBattery = null;
    this.releasePending = false;
    // Homey retains device warnings across upgrades, unlike releasePending.
    this.confirmWarningAfterBoot = true;
    this.reconciling = false;
    this.cleanup = null;
    this.log('Energy Optimizer Device has been initialized');

    // Initialize tracking variables for time-based checks
    this.priceSession = null;
    this.refreshPriceSettings = false;
    this.lastOptimizationSlot = null;
    this.lastDataSlot = null;
    this.lastBatteryMode = null;

    // Initialize capabilities if missing
    await this.initializeCapabilities();
    if (this.lifecycle !== lifecycle) return;

    this.controlStopped = this.getStoreValue('optimizer_enabled') === false;
    this.controlledId = this.getStoreValue('controlled_battery');
    // Set initial capability values
    await this.setCapabilityValueIfChanged('onoff', !this.controlStopped);
    if (this.lifecycle !== lifecycle) return;
    await this.setCapabilityValueIfChanged('optimizer_status', this.homey.__('status.initializing'));
    if (this.lifecycle !== lifecycle) return;
    await this.setCapabilityValueIfChanged('next_charge_start', this.homey.__('status.not_scheduled'));
    if (this.lifecycle !== lifecycle) return;
    await this.setCapabilityValueIfChanged('estimated_savings', 0);
    if (this.lifecycle !== lifecycle) return;

    // Initialize data structures
    this.productionHistory = this.getStoreValue('production_history') || {};
    // Signed net grid power history (+import, -export)
    this.consumptionHistory = this.getStoreValue('consumption_history') || {};
    this.batteryHistory = this.getStoreValue('battery_history') || {};
    this.houseLoadHistory = this.getStoreValue('house_load_history') || {};
    this.batteryChargeLog = this.getStoreValue('battery_charge_log') || [];
    this.savingsHistory = this.getStoreValue('savings_history') || {};
    this.liveEnergyState = null;
    this.priceCache = [];
    this.currentStrategy = null;
    this.isDeleting = false;

    if (!Object.keys(this.savingsHistory).length && this.batteryChargeLog.length > 0) {
      this.savingsHistory = this.rebuildSavingsHistoryFromChargeLog(this.batteryChargeLog);
    }

    // Prevent overlapping ticks + throttle store writes
    this._updateDeviceDataRunning = false;
    this._pendingStoreWrites = new Map();
    this._storeWriteTimer = null;
    this._storeWriteDelayMs = 2000;

    // Device/driver lookup cache (TTL-based)
    this._driverCache = new Map();
    this._deviceCache = new Map();
    this._driverCacheTtlMs = 60000; // 60s
    this._deviceCacheTtlMs = 60000; // 60s
    this._negativeCacheTtlMs = 5000; // 5s for not-found

    // Normalize and cache numeric settings
    const migration = {};
    if (this.getSetting('charge_power_kw') > 6) migration.charge_power_kw = 6;
    if (!this.getStoreValue('reserve_migrated')) {
      const legacy = this.getSetting('min_soc_threshold');
      if (legacy > 10 && legacy <= 20 && Number.isInteger(legacy)
        && (this.getSetting('reserve_soc') ?? 10) === 10) migration.reserve_soc = legacy;
    }
    if (Object.keys(migration).length) await this.setSettings(migration);
    if (!this.getStoreValue('reserve_migrated')) await this.setStoreValue('reserve_migrated', true);
    if (this.lifecycle !== lifecycle) return;
    this.normalizeNumericSettings();

    // Prune histories to remove stale/invalid entries
    const forecastDays = this.getSettingOrDefault('forecast_days', DEFAULT_FORECAST_DAYS);
    this.pruneHistories(forecastDays);

    // Log current settings for debugging
    this.log('Current settings:', this.sanitizeSettingsForLog(this.getSettings()));

    this.registerCapabilityListener('onoff', (value) => {
      if (lifecycle !== this.lifecycle) return false;
      // Acknowledge persisted intent, not completion of inverter I/O or planning.
      this.switchTask = this.onCapabilityOnoff(value);
      this.switchTask.catch((error) => this.error('Optimizer transition failed', error));
      return this.switchWrite?.then(() => true) ?? true;
    });
    // Start optimizer if enabled
    if (this.getCapabilityValue('onoff')) {
      await this.startOptimizer();
      if (this.lifecycle !== lifecycle) return;
    } else {
      await this.releaseOverride(true);
      if (this.lifecycle !== lifecycle) return;
      await this.showStopped();
      if (this.lifecycle !== lifecycle) return;
    }

    // Call parent's onInit to start polling (no connection needed)
    await super.onInit(lifecycle, { markAvailable: !this.modeUnavailable && !this.configUnavailable && !this.releasePending });
  }

  /**
   * Initialize capabilities if they don't exist
   */
  async initializeCapabilities() {
    const capabilities = ['onoff', 'optimizer_status', 'next_charge_start', 'estimated_savings'];

    for (const capability of capabilities) {
      if (!this.hasCapability(capability)) {
        this.log(`Adding missing capability: ${capability}`);
        await this.addCapability(capability);
      }
    }
  }

  /**
   * Handle onoff capability changes
   */
  async onCapabilityOnoff(value) {
    this.log('Optimizer toggled:', value);

    const wasRunning = !this.controlStopped;
    if (value && wasRunning && (this._updateDeviceDataRunning || this.delivery?.charge || this.startingControl
      || this.lastOptimizationSlot === slotStart(Date.now()))) return true;
    // Keep OFF valid through readback, dispatch and owner cleanup.
    // Persist newer intent independently; only the latest ON may restart.
    const stopping = this.handover?.epoch === this.controlEpoch ? this.handover : null;
    if (stopping && !value && stopping.write === this.switchWrite) {
      await stopping.done;
      return true;
    }
    const epoch = stopping ? stopping.epoch : this.cancelControl();
    const { lifecycle } = this;
    // Persist the pending battery before acknowledging OFF, even without
    // an override record (e.g. Flow drift while running defaults).
    if (!value && wasRunning && !this.controlledId) this.controlledId = this.getSetting?.('battery_device_id');
    const pending = !value && !stopping && this.controlledId;
    const persist = async () => {
      if (lifecycle !== this.lifecycle) return;
      if (pending) await this.setStoreValue('controlled_battery', pending);
      if (lifecycle === this.lifecycle) await this.setStoreValue('optimizer_enabled', value);
    };
    const write = (this.switchWrite || Promise.resolve()).then(persist, persist);
    this.switchWrite = write;
    if (stopping) {
      if (!value) stopping.write = write;
      await Promise.all([write, stopping.done]);
    } else if (!value) {
      const handover = {
        epoch,
        write,
        done: write.then(() => epoch === this.controlEpoch && !this.deleted && this.stopOptimizer(true)),
      };
      this.handover = handover;
      try {
        // A failed store write must not remove the release barrier early.
        await handover.done;
        await write;
      } finally {
        if (this.handover === handover) this.handover = null;
      }
    } else {
      await write;
    }
    if (value && write === this.switchWrite && epoch === this.controlEpoch && !this.deleted) {
      await this.startOptimizer();
    }
    return true;
  }

  /**
   * Start the Energy Optimizer
   */
  recordRecovery(stage, start = Date.now(), outcome = 'failed') {
    this.recoveryEvents = [...(this.recoveryEvents || []).slice(-63), {
      stage, at: Date.now(), elapsedMs: Date.now() - start, outcome,
    }];
  }

  async startOptimizer() {
    const slot = slotStart(Date.now());
    if (this.deleted || this.startingControl || this.lastOptimizationSlot === slot) return undefined;
    this.startingControl = true;
    this.controlStopped = false;
    const epoch = this.controlEpoch;
    this.log('Starting Energy Optimizer...');
    const started = Date.now();
    this.startingSince = started;
    // Observe slow startup, never break the mutex or race an unresolved write.
    const watch = setTimeout(() => {
      if (epoch !== this.controlEpoch || !this.startingControl) return;
      this.recordRecovery('startup', started, 'slow');
      this.scheduleRecheck();
    }, 90000);

    try {
      // Reconcile a persisted attempt before waiting on prices after restart.
      if (this.batteryPause || (this.controlledId && this.getStoreValue('grid_attempt_until') && !this.delivery)) {
        // Handback may finish in a later poll, before any price session exists.
        this.refreshPriceSettings = !this.priceSession;
        await this.releaseOverride(true);
        if (epoch !== this.controlEpoch || this.releasePending) return undefined;
      }
      await this.setCapabilityValueIfChanged('optimizer_status', this.homey.__('status.starting'));

      // Validate configuration
      const config = this.validateConfiguration();
      if (epoch !== this.controlEpoch) return undefined;
      if (!config.valid) {
        await this.releaseOverride(true);
        await this.setCapabilityValueIfChanged('optimizer_status', this.homey.__('status.error_config'));
        this.error('Invalid configuration:', config.message);
        if (epoch !== this.controlEpoch || this.controlStopped || this.deleted) return undefined;
        if (this.configUnavailable || this.getAvailable?.() !== false) {
          const pending = this.setUnavailable(config.message);
          this.configUnavailable = true;
          await pending;
        }
        return undefined;
      }

      // Run initial price fetch, optimization and data collection
      const fetched = await this.fetchPricesFromTibber();
      if (epoch !== this.controlEpoch) return undefined;
      const prices = tibberPrices.coverage(this);
      if (prices?.complete && prices.start !== slot) {
        await this.invalidPlan(epoch);
        if (epoch === this.controlEpoch && !this.releasePending) {
          await this.setCapabilityValueIfChanged('optimizer_status', this.homey.__('status.prices_ready'));
        }
        return undefined;
      }
      if (fetched === false) {
        if (this.priceSession) this.priceSession.degraded = true;
        this.currentStrategy = null;
        await this.invalidPlan(epoch);
        return undefined;
      }
      if (slotStart(Date.now()) !== slot) return undefined;
      const applied = await this.decideSlot(epoch, slot, true);
      if (epoch !== this.controlEpoch || slotStart(Date.now()) !== slot || !applied) return undefined;
      await this.setAvailable();
      if (epoch !== this.controlEpoch || slotStart(Date.now()) !== slot) return undefined;
      this.configUnavailable = false;
      this.modeUnavailable = false;
      await this.setCapabilityValueIfChanged('optimizer_status', this.homey.__('status.active'));

      if (epoch !== this.controlEpoch) return undefined;
      this.log('✓ Energy Optimizer started successfully');
      this.log('  Polling is handled by RCTDevice.startPolling()');
    } catch (error) {
      if (epoch !== this.controlEpoch) return undefined;
      if (this.batteryPause) return this.showBatteryPause();
      this.error('Error starting optimizer:', error);
      this.scheduleRecheck();
      if (epoch !== this.controlEpoch) return undefined;
      await this.setCapabilityValueIfChanged('optimizer_status', `${this.homey.__('status.error')}: ${error.message}`);
      if (epoch === this.controlEpoch) {
        const pending = this.setUnavailable(error.message);
        this.modeUnavailable = Boolean(error.modeResult || error.cause?.modeResult);
        await pending;
      }
    } finally {
      clearTimeout(watch);
      if (epoch === this.controlEpoch) {
        this.startingControl = false;
        this.startingSince = null;
        this.recordRecovery('startup', started, this.currentStrategy ? 'planned' : 'no-plan');
        if (!this.currentStrategy && !this.configUnavailable && !this.controlStopped
          && Date.now() - started >= 90000) this.scheduleRecheck();
      }
    }
    return undefined;
  }

  async decisionInputs() {
    if (!tibberPrices.coverage(this)?.complete || this.priceSession.degraded) return null;
    return readDecisionInputs(this);
  }

  async decideSlot(epoch, slot, starting = false) {
    const current = () => epoch === this.controlEpoch && !this.controlStopped && !this.deleted
      && slotStart(Date.now()) === slot;
    if (!current() || this.releasePending || this.delivery?.charge) return false;
    this.currentStrategy = null;
    this._lastStrategyInputHash = null;
    const inputs = await this.decisionInputs();
    if (!current()) return false;
    if (!inputs || !inputs.current()) return this.invalidPlan(epoch);
    await this.calculateOptimalStrategy({ force: true, measuredSoc: inputs.soc, measuredCapacity: inputs.capacity });
    if (!current() || !this.currentStrategy || this.currentStrategy.invalid) {
      if (epoch === this.controlEpoch && !current()) this.currentStrategy = null;
      return false;
    }
    const plan = this.currentStrategy;
    if (starting) {
      this.lastDataSlot = slot;
      await this.collectCurrentData();
    }
    if (!current() || plan !== this.currentStrategy) {
      if (epoch === this.controlEpoch && plan === this.currentStrategy) this.currentStrategy = null;
      return false;
    }
    if (!inputs.current()) return this.invalidPlan(epoch);
    // Reserve only at execution. Never retry a potentially dispatched write.
    this.lastOptimizationSlot = slot;
    try {
      return await this.executeOptimizationStrategy(slot, inputs);
    } catch (error) {
      if (current() && !this.delivery?.running) {
        this.currentStrategy = null;
        if (error.code === 'BATTERY_NOT_NORMAL' && error.modeResult?.outcome === 'blocked'
          && error.modeResult.verified === 0) this.lastOptimizationSlot = null;
      }
      throw error;
    }
  }

  /**
   * Stop the Energy Optimizer
   */
  clearRecheck() {
    if (this.recheckTimer != null) this.homey.clearTimeout(this.recheckTimer);
    this.recheckTimer = null;
    this.recheckIndex = 0;
  }

  scheduleRecheck() {
    if (this.deleted || this.batteryPause || this.recheckTimer != null) return;
    const epoch = this.controlEpoch;
    // Offsets from failure: 2, 10, 30 and 60 seconds, then bounded backoff.
    const delays = [2, 8, 20, 30, 60, 120, 240, 300];
    const index = this.recheckIndex || 0;
    this.recheckIndex = Math.min(index + 1, delays.length - 1);
    this.recheckTimer = this.homey.setTimeout(async () => {
      if (this.deleted || epoch !== this.controlEpoch) return;
      this.recheckTimer = null;
      try {
        await this.updateDeviceData();
      } catch (error) {
        this.error('Inverter recheck failed', error);
      } finally {
        if (epoch === this.controlEpoch && this.recheckIndex) this.scheduleRecheck();
      }
    }, delays[index] * 1000);
  }

  cancelControl() {
    this.clearRecheck();
    strategyExecutionService.cancelKickstart(this);
    delivery.stop(this);
    this.controlEpoch = (this.controlEpoch || 0) + 1;
    this.configUnavailable = false;
    this.controlStopped = true;
    this.startingControl = false;
    this._updateDeviceDataRunning = false;
    this.lastOptimizationSlot = null;
    this.priceSession = null;
    this.pendingSettings = null;
    this.refreshPriceSettings = false;
    this.priceCache = [];
    this.currentStrategy = null;
    this._lastStrategyInputHash = null;
    return this.controlEpoch;
  }

  async showStopped() {
    if (this.batteryPause) return this.showBatteryPause();
    const key = this.releasePending ? 'status.release_pending' : 'status.stopped';
    await this.setCapabilityValueIfChanged('optimizer_status', this.homey.__(key));
    return undefined;
  }

  async releaseOverride(writable) {
    strategyExecutionService.cancelKickstart(this);
    delivery.stop(this);
    const epoch = this.controlEpoch;
    this.lastBatteryMode = null;
    // The inverter queue ends before Homey's asynchronous owner cleanup.
    // Keep that cleanup inside the release barrier too, but never queue a
    // release behind an apply that may itself need to release another device.
    const previous = this.ownerRelease;
    if (previous && previous.epoch === epoch) {
      await previous.done;
      return;
    }
    const run = () => this.clearOverride(writable, epoch);
    const task = { epoch, done: previous ? previous.done.then(run) : run() };
    this.ownerRelease = task;
    try {
      await task.done;
    } finally {
      if (this.ownerRelease === task) this.ownerRelease = null;
    }
  }

  noteCalibration(error) {
    // v2.0.1 carries the decoded phase only in the exception text.
    if (error.code !== 'BATTERY_NOT_NORMAL' || error.modeResult?.outcome !== 'blocked'
      || error.modeResult.verified !== 0 || !this.controlledId) return false;
    const code = [8, 1024].find((n) => error.message?.endsWith(`Current status: ${BatteryStatus.decode(n)}`));
    if (!code) return false;
    this.batteryPause = { id: this.controlledId, code, at: Date.now() };
    this.releasePending = true;
    this.clearRecheck();
    return true;
  }

  async showBatteryPause() {
    const code = this.batteryPause?.code;
    const fallback = code == null ? 'unknown' : 'protected';
    const key = [8, 1024].includes(code) ? code : fallback;
    const message = this.homey.__(`status.battery_${key}`);
    try {
      await this.setCapabilityValueIfChanged('optimizer_status', message);
    } catch (error) {
      this.error('Battery status display failed', error);
    }
  }

  async clearOverride(writable, epoch) {
    if (epoch !== this.controlEpoch) return;
    // Running defaults are authoritative even without an ownership record.
    if (!this.controlledId && writable && !this.controlStopped) {
      this.controlledId = this.getSetting?.('battery_device_id');
    }
    if (!this.controlledId) return;
    const started = Date.now();
    try {
      const battery = this.controlledBattery || this.getDeviceById('rct-power-storage-dc', this.controlledId);
      if (!battery || battery.deleted || battery.getData().id !== this.controlledId) {
        throw new Error(this.homey.__('error.battery_not_found'));
      }
      const { lifecycle } = this;
      if (this.batteryPause?.id === this.controlledId) {
        if (!writable || this.deleted || Date.now() - this.batteryPause.at < 60000) return;
        let code = null;
        try {
          await battery.ensureConnection({ throwOnError: true });
          if (epoch !== this.controlEpoch || this.deleted || battery.deleted) return;
          const value = await battery.conn.query(Identifier.BATTERY_STATUS);
          if (Number.isInteger(value) && value >= 0) code = value;
        } catch (error) {
          this.error('Battery status unavailable', error);
        }
        if (epoch !== this.controlEpoch || this.deleted || battery.deleted) return;
        this.recordRecovery('battery-status', started, String(code ?? 'unknown'));
        if (code !== 0) {
          this.batteryPause = { id: this.controlledId, code, at: Date.now() };
          await this.showBatteryPause();
          return;
        }
        // Zero only permits reconciliation. The library still guards every write.
        this.batteryPause = null;
      }
      await modeControl.release(battery, this.getData().id, () => writable && epoch === this.controlEpoch,
        () => lifecycle === this.lifecycle, (stage) => this.recordRecovery(stage));
      if (epoch !== this.controlEpoch) return;
      this.recordRecovery('release', started, 'confirmed');
    } catch (error) {
      if (epoch !== this.controlEpoch) return;
      this.recordRecovery('release', started, error.modeResult?.outcome || 'unconfirmed');
      if (this.noteCalibration(error)) {
        if (!this.isDeleting) await this.showBatteryPause();
        return;
      }
      this.releasePending = true;
      this.scheduleRecheck();
      this.error('Inverter release not confirmed', error);
      if (!this.isDeleting) {
        try {
          await this.setWarning(this.homey.__('status.release_pending'));
        } catch (warningError) {
          this.error('Cannot display release warning', warningError);
        }
      }
      return;
    }
    const warn = this.releasePending || this.confirmWarningAfterBoot;
    this.controlledId = null;
    this.controlledBattery = null;
    this.releasePending = false;
    this.clearRecheck();
    if (this.isDeleting) return;
    try {
      if (this.getStoreValue('controlled_battery')) await this.unsetStoreValue('controlled_battery');
    } catch (error) {
      this.recordRecovery('owner-store');
      this.error('Confirmed release: owner cleanup failed', error);
      if (epoch !== this.controlEpoch) return;
      if (this.ownerRelease?.epoch === epoch) this.ownerRelease.cleanupFailed = true;
      try {
        await this.unsetStoreValue('controlled_battery');
      } catch (retryError) {
        if (epoch !== this.controlEpoch) return;
        try {
          await this.setStoreValue('controlled_battery', null);
        } catch (failure) {
          this.recordRecovery('owner-fallback');
          this.error('Confirmed release: stale owner may survive reboot', failure);
        }
      }
    }
    if (epoch === this.controlEpoch && warn) await this.clearControlWarning(epoch);
  }

  async clearControlWarning(epoch) {
    try {
      await this.unsetWarning();
      if (epoch === this.controlEpoch) this.confirmWarningAfterBoot = false;
    } catch (error) {
      this.recordRecovery('optimizer-warning');
      this.error('Cannot clear optimizer warning', error);
      if (epoch === this.controlEpoch) this.confirmWarningAfterBoot = true;
    }
  }

  async invalidPlan(epoch, interruptionReason = 'Invalid plan') {
    if (epoch !== this.controlEpoch || this.controlStopped) return false;
    this._lastStrategyInputHash = null;
    if (!this.currentStrategy?.invalid) this.currentStrategy = null;
    const interrupted = this.delivery;
    // Release first: this detaches the slot synchronously, even if handback is pending.
    const release = this.releaseOverride(true);
    if (interrupted?.charge && interrupted.running) {
      try {
        delivery.record(this, interrupted, interruptionReason);
      } catch (error) {
        this.error('Invalid plan accounting failed', error);
      }
    }
    await release;
    if (epoch === this.controlEpoch) {
      const coverage = tibberPrices.coverage(this);
      const missing = coverage?.complete === false;
      const hasPrice = Number.isFinite(getPriceAtTime(new Date(), this.priceCache, INTERVAL_MINUTES));
      const fallback = hasPrice || this.currentStrategy?.invalid ? 'dashboard.current_reason.invalid_plan' : 'status.no_data';
      const waiting = (coverage?.complete || hasPrice) && !this.currentStrategy;
      let reason = waiting ? 'status.plan_waiting' : fallback;
      if (missing) reason = 'status.prices_incomplete';
      const key = this.releasePending ? 'status.release_pending' : reason;
      await this.setCapabilityValueIfChanged('optimizer_status', this.homey.__(key));
    }
    return false;
  }

  async stopOptimizer(writable = !this.controlStopped) {
    if (!this.controlStopped) this.cancelControl();
    const { lifecycle } = this;
    await this.releaseOverride(writable);
    if (lifecycle !== this.lifecycle) return;
    if (!this.isDeleting && this.controlStopped) {
      await this.showStopped();
      await this.setCapabilityValueIfChanged('next_charge_start', this.homey.__('status.not_scheduled'));
      await this.saveHistoricalData();
    }
    await this.flushStoreWrites();
  }

  // Deletion can hand back a confirmed override once. Destruction alone
  // is not permission to issue a fresh inverter command.
  teardownOptimizer(deleting) {
    if (this.cleanup) return this.cleanup;
    this.teardown();
    this.isDeleting = deleting;
    const writable = !this.controlStopped;
    this.cancelControl();
    this.cleanup = deleting ? this.stopOptimizer(writable) : this.flushStoreWrites();
    return this.cleanup;
  }

  async onUninit() {
    await this.teardownOptimizer(false);
  }

  async onDeleted() {
    await this.teardownOptimizer(true);
  }

  // Never reuse a recovered forecast as permission to dispatch in a reserved slot.
  displayStrategy() {
    if (this.currentStrategy) return this.currentStrategy;
    const p = this.planPreview;
    if (!p || p.epoch !== this.controlEpoch || p.slot !== slotStart(Date.now())
      || this.controlStopped || this.deleted || this.releasePending || this.pendingSettings
      || !this.getCapabilityValue('onoff') || !tibberPrices.coverage(this)?.complete
      || this.priceSession.degraded) return null;
    return p.plan;
  }

  async recoverReservedSlot(epoch, slot) {
    const prior = this.currentStrategy;
    const current = () => epoch === this.controlEpoch && !this.controlStopped && !this.deleted
      && prior === this.currentStrategy && !prior?.invalid && !prior?.previewOnly
      && !this.startingControl && !this.controlledId && !this.delivery?.running
      && !this.ownerRelease && !this.releasePending && !this.pendingSettings
      && this.lastOptimizationSlot === slot && slotStart(Date.now()) === slot
      && this.getCapabilityValue('onoff') && tibberPrices.coverage(this)?.complete && !this.priceSession.degraded;
    if (!current()) return;
    const inputs = await this.decisionInputs();
    if (!current() || !inputs?.current()) return;

    // A reserved decision is not necessarily a grid attempt. Never dispatch
    // the preview or replay the economic decision. Rebuild a fresh plan only
    // for the existing reserve-only path, including its durable grid lock.
    // A previous grid attempt blocks charging, not protection against
    // observed discharge. Keep the existing preview on noise or stale data.
    const refill = () => !(this.getStoreValue('grid_attempt_until') > Date.now())
      && inputs.soc <= policy.floor(this) - 1;
    const draining = Number.isFinite(inputs.chargeW)
      && inputs.chargeW < -Math.max(1, this.getSettingOrDefault('grid_tolerance_w', 50));
    const eligible = () => !this.delivery && !this.reservingGrid && !this.pvKickstart
      && inputs.battery && inputs.battery === this.getDeviceById('rct-power-storage-dc', this.getSetting('battery_device_id'))
      && inputs.soc > reserve.CUTOFF && inputs.soc <= policy.floor(this) && (refill() || draining)
      && Number.isFinite(inputs.capacity) && inputs.capacity > 0;
    // A handback clears the mode but may leave a valid plan. Only
    // restore reserve protection; never repeat the economic decision.
    if (prior) {
      if (eligible()) await this.executeOptimizationStrategy(slot, { ...inputs, reserveOnly: true });
      return;
    }
    if (eligible()) {
      await this.calculateOptimalStrategy({ force: true, measuredSoc: inputs.soc, measuredCapacity: inputs.capacity });
      if (epoch !== this.controlEpoch || this.controlStopped || this.deleted) return;
      if (!this.currentStrategy || this.currentStrategy.invalid) return;
      if (!inputs.current() || !eligible() || this.pendingSettings || this.releasePending || this.ownerRelease
        || this.controlledId || this.lastOptimizationSlot !== slot || slotStart(Date.now()) !== slot
        || !this.getCapabilityValue('onoff') || !tibberPrices.coverage(this)?.complete || this.priceSession.degraded) {
        this.currentStrategy = null;
        return;
      }
      await this.executeOptimizationStrategy(slot, { ...inputs, reserveOnly: true });
      return;
    }
    if (this.displayStrategy()) return;
    const plan = await strategyCalculationService.calculateOptimalStrategy(this, {
      force: true, measuredSoc: inputs.soc, measuredCapacity: inputs.capacity, previewAfter: slot,
    });
    if (!plan || !current() || !inputs.current()) return;
    this.planPreview = { epoch, slot, plan };
    await this.setCapabilityValueIfChanged('optimizer_status', this.homey.__('status.plan_preview'));
  }

  async reconcileSlot(epoch, slot) {
    const plan = this.currentStrategy;
    const active = this.delivery;
    let mode = active?.charge && active.running ? 'CHARGE' : this.lastBatteryMode;
    const current = () => !this.deleted && !this.controlStopped && this.getCapabilityValue('onoff')
      && !this.startingControl && !this.pendingSettings && !this.releasePending && !this.ownerRelease
      && epoch === this.controlEpoch && plan === this.currentStrategy && active === this.delivery
      && this.lastOptimizationSlot === slot && slotStart(Date.now()) === slot;
    if (!current()) return;
    if (!mode || this.pvKickstart) return;
    if (!plan || plan.invalid) {
      await this.invalidPlan(epoch);
      return;
    }
    const battery = this.getDeviceById('rct-power-storage-dc', this.getSetting('battery_device_id'));
    const inputs = await this.decisionInputs();
    if (!current()) return;
    if (!battery || !inputs?.current() || (inputs.battery && inputs.battery !== battery)) {
      await this.invalidPlan(epoch);
      return;
    }
    const { value, expires } = await strategyExecutionService.sampleSoc(this, battery, false, active);
    if (!current()) return;
    if (value === null || !inputs.current()) {
      await this.invalidPlan(epoch, value === null ? 'Unknown SoC' : 'Decision inputs changed');
      return;
    }
    const releaseAndRecord = async (reason) => {
      // Start the protective release first; it synchronously detaches the slot.
      const release = this.releaseOverride(true);
      if (active?.charge && active.running) {
        try {
          delivery.record(this, active, reason);
        } catch (error) {
          this.error('Reconciliation accounting failed', error);
        }
      }
      await release;
    };
    if (value <= reserve.CUTOFF || (mode === 'CHARGE' && (!strategyExecutionService.belowGridTarget(this, value)
      || (active?.reserve && value >= policy.floor(this))))) {
      await releaseAndRecord('Reconcile SoC boundary');
      return;
    }
    const surplus = mode !== 'CHARGE' && reserve.solarSurplus(this, inputs);
    if (surplus) mode = 'NORMAL';
    if (!surplus && mode !== 'CHARGE' && value <= policy.floor(this) && (mode !== 'CONSTANT'
      || (value <= policy.floor(this) - 1 && !(this.getStoreValue('grid_attempt_until') > Date.now())))) {
      await this.executeOptimizationStrategy(slot, { ...inputs, reserveOnly: true });
      return;
    }
    // Never reserve another delivery, reset accounting or extend a deadline.
    const withinBudget = () => !active?.charge || (active.running && Date.now() < active.deadline
      && active.battery === battery && active.grid < active.budget
      && battery.getSetting('max_grid_charge_power') >= active.watts);
    if (!withinBudget()) {
      await releaseAndRecord('Reconcile delivery limit');
      return;
    }
    if (active?.charge && active.gap) return;
    const applied = await this.applyBatteryMode(battery, {
      mode,
      inputs: { ...inputs, current: () => current() && inputs.current() && withinBudget() },
      dispatchSlot: slot,
      socExpires: expires,
      watts: active?.watts,
    }, epoch);
    if (applied && current() && mode !== 'CHARGE') {
      this.lastBatteryMode = mode;
      this.updateLiveEnergyState?.({
        decisionMode: mode,
        gridPowerW: inputs.grid,
        solarPowerW: inputs.solar,
        batteryPowerW: inputs.chargeW,
        source: 'strategy-execution',
      });
    }
    if (!applied && current()) this.scheduleRecheck();
  }

  async updateDeviceData() {
    const epoch = this.controlEpoch;
    if (this.controlStopped || !this.getCapabilityValue('onoff')) {
      if (this.releasePending && !this.deleted && !this.reconciling) {
        this.reconciling = true;
        try {
          await this.releaseOverride(true);
        } finally {
          this.reconciling = false;
        }
        if (this.controlStopped) await this.showStopped();
      }
      return undefined; // Skip if optimizer is disabled
    }

    // Mutex: avoid overlapping ticks if a previous tick is still running
    if (this.startingControl || this._updateDeviceDataRunning) {
      this.debug('⏭️ Skipping update tick (previous still running)');
      return undefined;
    }
    this._updateDeviceDataRunning = true;
    this.tickSince = Date.now();

    const now = new Date();
    const slot = slotStart(now.getTime());
    const current = () => epoch === this.controlEpoch && !this.controlStopped && !this.deleted
      && slotStart(Date.now()) === slot;

    try {
      // Do not assume when Homey getters reflect accepted callbacks.
      if (this.pendingSettings) {
        const changes = Object.entries(this.pendingSettings.changes);
        if (changes.some(([key, value]) => this.getSetting(key) !== value)) return undefined;
        this.pendingSettings = null;
      }
      if (this.refreshPriceSettings && !this.validateConfiguration().valid) {
        await this.setCapabilityValueIfChanged('optimizer_status', this.homey.__('status.error_config'));
        return undefined;
      }
      if (this.releasePending) {
        await this.releaseOverride(true);
        if (this.releasePending || !current()) return undefined;
      }
      const wasControlled = this.controlledId;
      const prices = tibberPrices.coverage(this);
      this.refreshPriceSettings = false;
      const recovering = prices && (!prices.complete || this.priceSession.degraded);
      if (recovering) {
        await this.recoverPrices(epoch, prices);
        if (epoch !== this.controlEpoch) return undefined;
      } else {
        if (this.controlledId && (!this.currentStrategy || this.currentStrategy.invalid
          || !Number.isFinite(getPriceAtTime(now, this.priceCache, INTERVAL_MINUTES)))) {
          await this.invalidPlan(epoch);
          if (epoch !== this.controlEpoch) return undefined;
        }
        if (this.controlledId || this.releasePending) {
          if (!await strategyExecutionService.checkActiveSoc(this, epoch) || epoch !== this.controlEpoch) return undefined;
        }
      }

      // Check for data collection (every 15 minutes: 0, 15, 30, 45)
      if (!current()) return undefined;
      const isQuarterHour = now.getTime() - slot < 60000;
      if (isQuarterHour && this.lastDataSlot !== slot) {
        this.log(`📊 Data collection triggered at ${now.toLocaleTimeString('de-DE')}`);
        this.lastDataSlot = slot;
        await this.collectCurrentData();
      }

      if (recovering || !current()) return undefined;
      if (this.lastOptimizationSlot == null || slot > this.lastOptimizationSlot) {
        const applied = await this.decideSlot(epoch, slot);
        if (!current()) return undefined;
        const plan = this.currentStrategy;
        if (applied === true && (this.configUnavailable || this.modeUnavailable) && epoch === this.controlEpoch
          && !this.controlStopped && !this.deleted && !this.releasePending && this.getCapabilityValue('onoff')
          && plan && !plan.invalid && plan === this.currentStrategy && prices?.complete
          && tibberPrices.coverage(this)?.start === prices.start && !this.priceSession.degraded) {
          if (!this.getAvailable()) await this.setAvailable();
          if (epoch === this.controlEpoch) {
            this.configUnavailable = false;
            this.modeUnavailable = false;
          }
        }
      } else if (this.lastOptimizationSlot === slot && (!wasControlled || this.controlledId)) {
        if ((!this.currentStrategy || !this.lastBatteryMode) && !this.controlledId && !this.delivery?.running && prices?.complete) {
          await this.recoverReservedSlot(epoch, slot);
        } else {
          await this.reconcileSlot(epoch, slot);
        }
      }
    } catch (error) {
      if (current() && this.batteryPause) return this.showBatteryPause();
      if (current()) this.scheduleRecheck();
      this.error('Error in updateDeviceData:', error);
    } finally {
      if (epoch === this.controlEpoch) this._updateDeviceDataRunning = false;
    }
    return undefined;
  }

  async recoverPrices(epoch, prices) {
    // Release before network I/O; no planning or economic writes in this tick.
    if (this.currentStrategy || this.controlledId || this.releasePending) {
      await this.invalidPlan(epoch);
      if (epoch !== this.controlEpoch || this.releasePending) return;
    }
    if (prices.fetchDue) await this.fetchPricesFromTibber();
    if (epoch !== this.controlEpoch || this.releasePending) return;
    const state = tibberPrices.coverage(this);
    if (!state) return;
    this.priceSession.degraded = !state.complete;
    const key = state.complete ? 'status.prices_ready' : 'status.prices_incomplete';
    await this.setCapabilityValueIfChanged('optimizer_status', this.homey.__(key));
  }

  /**
   * Validate configuration
   */
  validateConfiguration() {
    const tibberToken = this.getSetting('tibber_token');
    const tibberHomeId = this.getSetting('tibber_home_id');
    const batteryDeviceId = this.getSetting('battery_device_id');

    // Debug logging
    this.log('Validating configuration:', {
      hasToken: !!tibberToken,
      hasHomeId: !!tibberHomeId,
      hasBatteryId: !!batteryDeviceId,
    });

    if (!tibberToken || tibberToken.trim() === '') {
      return { valid: false, message: this.homey.__('error.missing_token') };
    }

    if (!tibberHomeId || tibberHomeId.trim() === '') {
      return { valid: false, message: this.homey.__('error.missing_home_id') };
    }

    if (!batteryDeviceId || batteryDeviceId.trim() === '') {
      return { valid: false, message: this.homey.__('error.missing_battery_id') };
    }

    return { valid: true };
  }

  /**
   * Fetch missing Tibber coverage subject to per-run backoff
   */
  async fetchPricesFromTibber() {
    return tibberPrices.fetchPricesFromTibber(this);
  }

  /**
   * Calculate a simple hash of strategy inputs to detect changes
   */
  _getStrategyInputHash() {
    return strategyCalculationService.getStrategyInputHash(this);
  }

  /**
   * Calculate optimal charging strategy based on price data
   * Uses cached price data - does NOT fetch from API
   */
  async calculateOptimalStrategy({ force = false, measuredSoc, measuredCapacity } = {}) {
    const epoch = this.controlEpoch;
    try {
      if (tibberPrices.coverage(this)?.complete === false) {
        await this.invalidPlan(epoch);
        return;
      }
      await strategyCalculationService.calculateOptimalStrategy(this, { force, measuredSoc, measuredCapacity });
    } catch (error) {
      if (epoch === this.controlEpoch) {
        this.currentStrategy = null;
        await this.invalidPlan(epoch);
      }
      throw error;
    }
    if (epoch === this.controlEpoch && (!this.currentStrategy || this.currentStrategy.invalid)) {
      await this.invalidPlan(epoch);
    }
  }

  /**
   * Group consecutive expensive intervals into blocks
   */
  groupIntoBlocks(intervals) {
    if (!intervals.length) return [];

    const blocks = [];
    let currentBlock = { intervals: [intervals[0]] };

    for (let i = 1; i < intervals.length; i++) {
      // Check if this interval is consecutive to the previous one
      if (intervals[i].index === intervals[i - 1].index + 1) {
        currentBlock.intervals.push(intervals[i]);
      } else {
        // Non-consecutive, start a new block
        blocks.push(currentBlock);
        currentBlock = { intervals: [intervals[i]] };
      }
    }

    // Add the last block
    blocks.push(currentBlock);

    return blocks;
  }

  /**
   * Get interval of day (0-95) from date
   * Delegates to pure function for testability
   */
  getIntervalOfDay(date) {
    return getIntervalOfDay(date, INTERVAL_MINUTES, policy.zone(this));
  }

  /**
   * Check if optimization plan should be recalculated due to significant battery SoC change
   */
  async shouldRecalculatePlan() {
    try {
      const batteryDeviceId = this.getSettingOrDefault('battery_device_id', '');
      const batteryDevice = this.getDeviceById('rct-power-storage-dc', batteryDeviceId);

      if (!batteryDevice) return false;

      const socValue = this.getCapabilitySafe(batteryDevice, 'measure_battery');
      if (socValue === null) return false;

      const currentSoc = socValue / 100;

      // Store last SoC if not set
      if (this.lastOptimizationSoC === undefined) {
        this.lastOptimizationSoC = currentSoc;
        return false;
      }

      // Recalculate if SoC changed by more than threshold
      const socChange = Math.abs(currentSoc - this.lastOptimizationSoC);
      const minSocThreshold = DEFAULT_MIN_SOC_THRESHOLD / 100;
      if (socChange > minSocThreshold) {
        this.lastOptimizationSoC = currentSoc;
        return true;
      }

      return false;
    } catch (error) {
      return false;
    }
  }

  /**
   * Execute the current optimization strategy
   */
  async executeOptimizationStrategy(slot = slotStart(Date.now()), inputs, attempt) {
    if (tibberPrices.coverage(this)?.complete === false) return this.invalidPlan(this.controlEpoch);
    return strategyExecutionService.executeOptimizationStrategy(this, this.controlEpoch, slot, inputs, attempt);
  }

  /**
   * Collect current grid power from grid meter device
   * @returns {number} Grid power in Watts (negative = solar export, positive = consumption)
   */
  async collectGridPower() {
    return gridPowerService.collectGridPower(this);
  }

  /**
   * Apply the decided battery mode to the battery device
   * @param {Object} batteryDevice - Battery device instance
   * @param {Object} decision - Decision object from decideBatteryMode
   */
  async applyBatteryMode(batteryDevice, decision, epoch = this.controlEpoch) {
    const plan = this.currentStrategy;
    const current = () => !this.ownerRelease && !this.controlStopped && !this.deleted && epoch === this.controlEpoch
      && (decision.dispatchSlot == null || slotStart(Date.now()) === decision.dispatchSlot)
      && (!decision.slot?.charge || (this.delivery === decision.slot && Date.now() < decision.slot.deadline))
      && Boolean(plan) && plan === this.currentStrategy && !plan.invalid
      && (!decision.inputs || decision.inputs.current())
      && (decision.mode === 'NORMAL' || (Date.now() < decision.socExpires
        && tibberPrices.coverage(this)?.complete !== false));
    if (!current()) return false;
    const { id } = batteryDevice.getData();
    if (this.controlledId && this.controlledId !== id) {
      await this.releaseOverride(true);
      if (this.releasePending || !current()) return false;
    }
    if (!this.controlledId) {
      await this.setStoreValue('controlled_battery', id);
      if (!current()) return false;
      this.controlledId = id;
    }
    this.controlledBattery = batteryDevice;
    const control = {
      owner: this.getData().id,
      current,
      override: decision.mode !== 'NORMAL',
      watts: decision.watts,
      onVerified: decision.slot?.charge ? decision.slot.verified : undefined,
    };
    const started = Date.now();
    let applied;
    try {
      applied = await batteryModeService.applyBatteryMode(this, batteryDevice, decision, control);
      if (!applied || Date.now() - started >= 5000) {
        this.recordRecovery?.('apply', started, applied ? 'slow' : 'interrupted');
      }
    } catch (error) {
      if (epoch === this.controlEpoch) this.noteCalibration?.(error);
      this.recordRecovery?.('apply', started, error.modeResult?.outcome || error.cause?.modeResult?.outcome || 'failed');
      throw error;
    }
    if (applied && current()) this.clearRecheck();
    if (applied && current() && (this.releasePending || this.confirmWarningAfterBoot)) {
      await this.clearControlWarning(this.controlEpoch);
    }
    return applied && current();
  }

  /**
   * Log battery mode changes to Homey timeline
   */
  async logBatteryModeChange(mode, details = '') {
    return timelineService.logBatteryModeChange(this, mode, details);
  }

  /**
   * Collect current production and consumption data for forecasting
   */
  async collectCurrentData() {
    await dataCollection.collectCurrentData(this);
  }

  /**
   * Prune history objects: trim arrays to max days, remove empty/invalid keys
   */
  pruneHistories(maxDays) {
    const historyObjects = [
      { name: 'productionHistory', obj: this.productionHistory },
      { name: 'consumptionHistory', obj: this.consumptionHistory },
      { name: 'batteryHistory', obj: this.batteryHistory },
      { name: 'houseLoadHistory', obj: this.houseLoadHistory },
    ];

    historyObjects.forEach(({ name, obj }) => {
      if (!obj || typeof obj !== 'object') return;
      const keys = Object.keys(obj);
      keys.forEach((key) => {
        const arr = obj[key];
        if (!Array.isArray(arr)) {
          delete obj[key];
          return;
        }
        if (arr.length === 0) {
          delete obj[key];
          return;
        }
        // Trim to maxDays
        if (arr.length > maxDays) {
          obj[key] = arr.slice(-maxDays);
        }
      });
    });
  }

  /**
   * Save historical data to device store
   */
  async saveHistoricalData() {
    try {
      // Prune before saving to keep store bounded
      const forecastDays = this.getSettingOrDefault('forecast_days', DEFAULT_FORECAST_DAYS);
      this.pruneHistories(forecastDays);

      this.queueStoreValue('production_history', this.productionHistory);
      this.queueStoreValue('consumption_history', this.consumptionHistory);
      this.queueStoreValue('battery_history', this.batteryHistory);
      this.queueStoreValue('house_load_history', this.houseLoadHistory);
      this.queueStoreValue('battery_charge_log', this.batteryChargeLog);
      this.queueStoreValue('savings_history', this.savingsHistory);
      await this.flushStoreWrites();
      this.log('Historical data saved');
    } catch (error) {
      this.error('Error saving historical data:', error);
    }
  }

  /**
   * Track battery charging and discharging events with prices
   * Uses FIFO (First In, First Out) to track actual energy remaining in battery
   */
  async trackBatteryCharging(batteryPower) {
    await batteryTracking.trackBatteryCharging(this, batteryPower);
  }

  /**
   * Get current interval price from cache
   * Delegates to pure function for testability
   */
  getCurrentIntervalPrice(timestamp) {
    return getPriceAtTime(timestamp, this.priceCache, INTERVAL_MINUTES);
  }

  /**
   * Calculate average cost and total amount of energy currently stored in battery
   * Delegates to pure function for testability
   */
  calculateBatteryEnergyCost() {
    return batteryEnergyCostService.calculateBatteryEnergyCost(this);
  }

  /**
   * Estimate battery energy cost when charge log is unavailable
   * Uses default price based on current price data or planned charge intervals
   *
   * @param {number} currentSoc - Current state of charge (0-1)
   * @param {number} batteryCapacity - Battery capacity in kWh
   * @returns {Object|null} Estimated energy cost breakdown
   */
  estimateBatteryEnergyCost(currentSoc, batteryCapacity) {
    return batteryCostService.estimateBatteryEnergyCost(this, currentSoc, batteryCapacity);
  }

  /**
   * Combine tracked and unknown battery energy costs
   * This ensures we always account for the full battery content based on SoC
   *
   * @param {Object|null} tracked - Tracked energy from charge log
   * @param {number} totalKWh - Total energy in battery from SoC
   * @param {number} batteryCapacity - Battery capacity in kWh
   * @returns {Object|null} Combined energy cost with tracked + unknown portions
   */
  combineBatteryCost(tracked, totalKWh, batteryCapacity) {
    return batteryCostService.combineBatteryCost(this, tracked, totalKWh, batteryCapacity);
  }

  /**
   * Update battery status in current strategy with latest data
   * This ensures energyCost is always current even when strategy doesn't change
   */
  async updateBatteryStatus(batteryDevice) {
    return batteryStatusService.updateBatteryStatus(this, batteryDevice);
  }

  /**
   * Build a UI-oriented dashboard summary from the current optimizer state.
   */
  buildDashboardSummary(strategyOverride = null) {
    return dashboardSummaryService.buildDashboardSummary(this, strategyOverride);
  }

  updateLiveEnergyState(nextState = {}) {
    this.liveEnergyState = {
      ...(this.liveEnergyState || {}),
      ...nextState,
      updatedAt: nextState.updatedAt || new Date().toISOString(),
    };
    return this.liveEnergyState;
  }

  rebuildSavingsHistoryFromChargeLog(chargeLog = this.batteryChargeLog) {
    return savingsHistoryService.rebuildSavingsHistoryFromChargeLog(chargeLog, policy.zone(this));
  }

  getSavingsHistorySummary(now = new Date()) {
    return savingsHistoryService.summarizeSavingsHistory(this.savingsHistory, now, policy.zone(this));
  }

  /**
   * onAdded is called when the user adds the device
   */
  async onAdded() {
    this.log('Energy Optimizer Device has been added');
    this.log('Initial settings:', this.sanitizeSettingsForLog(this.getSettings()));
  }

  /**
   * onSettings is called when the user updates the device's settings
   */
  async onSettings(settings) {
    const { lifecycle } = this;
    this.validatePolling(settings);
    await this.applyOptimizerSettings(settings);
    if (this.lifecycle === lifecycle) this.applyPollingSetting(settings);
  }

  async applyOptimizerSettings({ oldSettings, newSettings, changedKeys }) {
    // Overlapping callbacks can carry stale values for unchanged keys.
    const pending = this.pendingSettings;
    const changes = { ...pending?.changes };
    const priceChange = changedKeys.some((key) => ['tibber_home_id', 'tibber_token', 'daily_fetch_hour'].includes(key));
    const sourceChange = changedKeys.some((key) => ['battery_device_id', 'grid_device_id', 'solar_device_id'].includes(key));
    if (!priceChange && !sourceChange && !changedKeys.some((key) => key === 'pv_kickstart' || Object.keys(optimizerRanges).includes(key))) return;

    for (const key of changedKeys) {
      if (!(key in newSettings)) throw new Error(`Missing setting: ${key}`);
      changes[key] = newSettings[key];
    }
    const settings = { ...(oldSettings || this.getSettings?.()), ...newSettings, ...changes };
    validateSettings(settings, changedKeys);
    this.normalizeNumericSettings(settings);
    if (sourceChange) {
      this._invalidateDeviceCache();
      this.lastMeterReading = null;
      this.liveEnergyState = null;
      this.lastOptimizationSoC = undefined;
    }

    if (pending && this.controlStopped) {
      // Join the in-flight release. A tariff change vetoes reuse permanently.
      pending.changes = changes;
      if (priceChange) pending.prices = null;
      return;
    }
    if (this.controlStopped || !this.getCapabilityValue('onoff')) {
      this.currentStrategy = null;
      this._lastStrategyInputHash = null;
      return;
    }

    // Invalidate outstanding decisions and release the old owner before
    // sampling the new sources. Keep only settled, unaffected price data.
    const transition = {
      changes,
      prices: !priceChange && !this._updateDeviceDataRunning && !this.startingControl && this.priceSession,
    };
    const cache = this.priceCache;
    const repairConfig = this.configUnavailable;
    let stopping;
    if (priceChange) {
      stopping = this.stopOptimizer();
    } else {
      this.cancelControl();
      stopping = this.releaseOverride(true);
    }
    this.configUnavailable = repairConfig;
    this.pendingSettings = transition;
    try {
      await stopping;
    } catch (error) {
      if (this.pendingSettings === transition) this.pendingSettings = null;
      throw error;
    }
    // OFF cancels the transition; deletion must never resume control.
    if (this.pendingSettings !== transition || this.deleted) return;
    const { prices } = transition;
    if (prices) {
      // Meter accounting uses session identity to join elapsed tariffs.
      prices.epoch = this.controlEpoch;
      this.priceSession = prices;
      this.priceCache = cache;
    }
    // The next poll owns the single replan, including fresh measured capacity
    // and SoC. Price changes still require a recovery-only tick first.
    this.refreshPriceSettings = !prices;
    this.controlStopped = false;
  }

  /**
   * onRenamed is called when the user updates the device's name
   */
  async onRenamed(name) {
    this.log('Energy Optimizer Device was renamed to:', name);
  }

}

module.exports = EnergyOptimizerDevice;
