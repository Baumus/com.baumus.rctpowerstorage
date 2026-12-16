/* eslint-env jest */

'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const html = fs.readFileSync(path.join(__dirname, '../settings/index.html'), 'utf8');
const script = html.split('<script>')[1].split('</script>')[0];
const { windowsFor } = vm.runInNewContext(`${script}\n({ windowsFor });`);
const start = Date.parse('2026-12-16T22:45:00Z');

function slot(index, grid, solar) {
  return {
    startsAt: new Date(start + index * 900000).toISOString(),
    plannedGridEnergyKWh: grid,
    plannedSolarEnergyKWh: solar,
    plannedEnergyKWh: grid + solar,
  };
}

test('joins adjacent quarters across midnight but keeps source changes and gaps', function() {
  const rows = windowsFor([slot(1, 1, 0), slot(0, 1, 0), slot(2, 1, 1), slot(4, 1, 1)], start + 1);
  expect(rows.map((row) => [row.source, row.energy])).toEqual([['grid', 2], ['mixed', 2], ['mixed', 2]]);
  expect(rows[0].end).toBe(start + 1800000);
});

test('excludes expired windows and honors explicit end times', function() {
  const item = { ...slot(0, 0, 1), endsAt: new Date(start + 3600000).toISOString() };
  expect(windowsFor([item], start + 1800000)[0].source).toBe('solar');
  expect(windowsFor([item], start + 3600000)).toEqual([]);
});

test('missing energy and source are not silently reported as zero or grid', function() {
  const [row] = windowsFor([{ startsAt: new Date(start).toISOString() }], start);
  expect(row.source).toBe('unknown');
  expect(row.energy).toBeNaN();
});

test('loads the settings bridge in the head and resolves Homey translations', function() {
  expect(html.split('</head>')[0]).toContain('src="/homey.js" data-origin="settings"');
  for (const lang of ['en', 'de']) {
    const dict = JSON.parse(fs.readFileSync(path.join(__dirname, '../locales', lang + '.json'), 'utf8'));
    for (const [, key] of html.matchAll(/data-i18n="([^"]+)"/g)) {
      expect(key.split('.').reduce((obj, part) => obj[part], dict)).toBeTruthy();
    }
  }
});

test('callback-only settings bridge allows retry after discovery failure', async function() {
  const elements = {};
  const document = {
    documentElement: {},
    getElementById(id) {
      if (!elements[id]) elements[id] = {
        classList: { toggle: jest.fn() }, setAttribute: jest.fn(), replaceChildren: jest.fn(),
      };
      return elements[id];
    },
  };
  const ready = jest.fn();
  const api = jest.fn().mockImplementationOnce((method, url, body, cb) => cb(new Error('offline')))
    .mockImplementationOnce((method, url, body, cb) => cb(null, { devices: [] }));
  vm.runInNewContext(script + '\nonHomeyReady(Homey);', {
    document, Homey: { api, ready, __: (key) => 'translated:' + key },
  });
  await new Promise((resolve) => setImmediate(resolve));
  expect(ready).toHaveBeenCalledTimes(1);
  expect(api).toHaveBeenCalledWith('GET', '/devices', null, expect.any(Function));
  expect(elements.refreshBtn.disabled).toBe(false);
  expect(elements.loading.textContent).toContain('overview.failed');
  await elements.refreshBtn.onclick();
  expect(elements.loading.textContent).toContain('device_list.empty_detail');
});

test('energy chart compares whole windows, including mixed sources, without inventing missing values', function() {
  const chart = vm.runInNewContext(script + '\nenergyChart;');
  const render = (rows) => chart(rows, String, String, (v) => Number.isFinite(v) ? v : '—');
  const rows = windowsFor([slot(0, 1, 1), slot(1, 1, 0), { startsAt: slot(2).startsAt }], start);
  expect(render(rows)).toContain('energy-fill mixed" style="width:100%"');
  expect(render(rows)).toContain('energy-fill grid" style="width:50%"');
  expect(render(rows)).not.toContain('NaN');
  expect(render(rows.slice(2))).toBe('');
  expect(render([])).toBe('');
});
