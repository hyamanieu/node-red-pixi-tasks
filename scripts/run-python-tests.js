#!/usr/bin/env node
/**
 * Runs the pure-Python unit tests in python/tests with the stdlib unittest
 * runner — no extra dependencies (pytest is deliberately not required).
 *
 * The interpreter comes from test/helpers/python-interpreter.js: the pixi
 * environment pinned by test/pixi.toml (Python 3.14 by default), so the suite runs
 * on the same Python everywhere instead of on whatever `python3` is on PATH.
 * NRPYRUN_TEST_PYTHON_ENV=py312 selects another environment, and
 * NRPYRUN_TEST_PYTHON=<interpreter> bypasses pixi.
 *
 * Skips gracefully (exit 0) when the interpreter is unavailable, mirroring the
 * self-skip convention of test/lib/worker_modes_spec.js, so `npm test` still
 * works on a host without pixi.
 *
 * Wired into `npm test` after the mocha suite in package.json.
 */
'use strict';

const { spawnSync } = require('child_process');
const path = require('path');

const python = require('../test/helpers/python-interpreter');

const prep = python.prepare();
if (!prep.available) {
    if (prep.fatal) {
        console.error(`python/tests cannot run - ${prep.reason}`);
        process.exit(1);
    }
    console.log(`python/tests skipped - ${prep.reason}`);
    console.log('Set NRPYRUN_TEST_PYTHON=<interpreter> to run them on another Python.');
    process.exit(0);
}

const root = path.join(__dirname, '..');
const invocation = python.pythonInvocation([
    '-m', 'unittest', 'discover',
    '-s', path.join(python.PYTHON_DIR, 'tests'),
    '-p', 'test_*.py',
    '-v'
]);

console.log(`python/tests on ${prep.version} via ${prep.label}`);
const result = spawnSync(invocation.file, invocation.args, {
    cwd: root,
    env: python.pythonEnv(),
    stdio: 'inherit'
});

if (result.error) {
    console.error(`failed to start ${prep.label}:`, result.error.message);
    process.exit(1);
}
process.exit(result.status === null ? 1 : result.status);
