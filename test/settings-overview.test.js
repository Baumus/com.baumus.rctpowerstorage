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
