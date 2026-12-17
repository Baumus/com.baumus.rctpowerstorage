'use strict';

const messages = require('./migration-messages.json');

const noticeKey = 'rct_legacy_flow_notice_v1';
const pendingKey = 'rct_legacy_flow_pending_v1';
const sending = new WeakMap();

async function notify(homey) {
  if (homey.settings.get(noticeKey)) return;
  if (!sending.has(homey)) {
    const language = homey.i18n.getLanguage();
    const excerpt = messages[language] || messages.en;
    const delivery = homey.notifications.createNotification({ excerpt })
      .then(() => homey.settings.set(noticeKey, true))
      .finally(() => sending.delete(homey));
    sending.set(homey, delivery);
  }
  await sending.get(homey);
}

function validPort(value) {
  return /^\d+$/.test(String(value)) && Number(value) >= 1 && Number(value) <= 65535;
}

async function migrate(device, lifecycle) {
  const active = () => device.lifecycle === lifecycle;
  const host = device.getStoreValue('address');
  const port = device.getStoreValue('port');
  const oldHost = String(device.getSetting('DeviceIP') || '').trim();
  const oldPort = device.getSetting('DevicePort');
  const needHost = typeof host !== 'string' || !host.trim();
  const needPort = !validPort(port);
  const legacyClass = device.getClass() === 'solarpanel';

  // Do not combine parts of two different endpoints.
  if ((needHost || needPort) && (!oldHost || /\s/.test(oldHost) || !validPort(oldPort)
    || (!needHost && host !== oldHost) || (!needPort && Number(port) !== Number(oldPort)))) {
    throw new Error('Check RCT IP address and port');
  }
  // Persist before the first change so an interrupted upgrade can resume.
  if ((legacyClass || needHost || needPort) && !device.getStoreValue(pendingKey)) {
    await device.setStoreValue(pendingKey, true);
    if (!active()) return;
  }
  if (needHost) await device.setStoreValue('address', oldHost);
  if (!active()) return;
  if (needPort) await device.setStoreValue('port', oldPort);
  if (!active()) return;
  if (device.getClass() !== 'battery') await device.setClass('battery');
  if (!active()) return;

  // A combined historic counter cannot tell us the direction. Keep it intact.
  for (const key of ['meter_power.charged', 'meter_power.discharged']) {
    if (!device.hasCapability(key)) await device.addCapability(key);
    if (!active()) return;
    if (device.getCapabilityValue(key) == null) await device.setCapabilityValue(key, 0);
    if (!active()) return;
  }
  if (!device.hasCapability('soc_strategy')) await device.addCapability('soc_strategy');
  if (!active() || !device.getStoreValue(pendingKey)) return;

  try {
    await notify(device.homey);
    if (active()) await device.setStoreValue(pendingKey, false);
  } catch (error) {
    // Retry on the next init; Timeline outages must not prevent monitoring.
    device.error('RCT migration notice pending', error);
  }
}

module.exports = migrate;
