'use strict';

const path = require('path');

// Resolve relative to the candidate, never the developer's checkout.
function checkRuntime(root) {
  const missing = [];
  for (const modulePath of ['lib/rctjavalib/connection.js', 'lib/javascript-lp-solver/src/main.js']) {
    try {
      // Load transitive dependencies too. Neither module starts a connection or a solve.
      // eslint-disable-next-line global-require, import/no-dynamic-require
      require(path.resolve(root, modulePath));
    } catch (error) {
      missing.push(`${modulePath}: ${error.message}`);
    }
  }
  if (missing.length) {
    throw new Error(`Incomplete Homey runtime in ${root}. Run git submodule update --init --recursive and rebuild.\n${missing.join('\n')}`);
  }
}

if (require.main === module) checkRuntime(process.argv[2] || process.cwd());

module.exports = checkRuntime;
