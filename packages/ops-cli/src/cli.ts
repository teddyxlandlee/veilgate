#!/usr/bin/env node
/** Node entry point for `veilgate-ops`. */

import { run } from './commands.js';

run(process.argv.slice(2)).then((code) => {
  process.exitCode = code;
});
