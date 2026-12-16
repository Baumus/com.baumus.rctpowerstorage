/* eslint-env jest */

'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');
const checkRuntime = require('../tools/check-runtime');

test('both pinned runtime dependencies load from this checkout', function() {
  checkRuntime(path.resolve(__dirname, '..'));
});

test.each(['lib/rctjavalib/connection.js', 'lib/javascript-lp-solver/src/main.js'])(
  'rejects a package missing %s even with complete checkout dependencies', (missing) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'homey-runtime-'));
    try {
      for (const file of ['lib/rctjavalib/connection.js', 'lib/javascript-lp-solver/src/main.js']) {
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        if (file !== missing) fs.writeFileSync(path.join(root, file), 'module.exports = {};');
      }
      expect(() => checkRuntime(root)).toThrow(missing);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
