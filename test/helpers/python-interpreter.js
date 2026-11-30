/**
 * Resolve how the tests run Python.
 *
 * The worker's behaviour depends on the interpreter (execution mode, pool type,
 * free-threading), so the suite must not run on whatever `python3` happens to be
 * on PATH. Tests run inside a pixi environment pinned by test/pixi.toml instead:
 * `pixi run -e py314 python` (Python 3.14) by default.
 *
 * Overrides:
 *   NRPYRUN_TEST_PYTHON_ENV   pixi environment to use (py312 | py314 | py315)
 *   NRPYRUN_TEST_PYTHON       interpreter to run directly, bypassing pixi
 *
 * Callers call prepare() first and skip their tests when it reports the
 * interpreter as unavailable, so `npm test` still works on a host without pixi.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const MANIFEST = path.join(ROOT, 'test', 'pixi.toml');
const PYTHON_DIR = path.join(ROOT, 'python');
const DEFAULT_ENV = 'py314';

// First solve of an environment downloads Python, so allow it to take a while
const PREPARE_TIMEOUT_MS = 300000;

let prepared = null;

/**
 * The command that runs Python for the tests
 * @returns {object} - { file, args, label } where args precede the python arguments
 */
function pythonCommand() {
    const override = process.env.NRPYRUN_TEST_PYTHON;
    if (override) {
        return { file: override, args: [], label: override };
    }
    const env = process.env.NRPYRUN_TEST_PYTHON_ENV || DEFAULT_ENV;
    return {
        file: 'pixi',
        args: ['run', '--manifest-path', MANIFEST, '-e', env, 'python'],
        label: `pixi run -e ${env} python`
    };
}

/**
 * Build the argv for a Python invocation
 * @param {string[]} pythonArgs - arguments after the interpreter, e.g. ['-m', 'nrpyrun_worker']
 * @returns {object} - { file, args } ready for spawn() or execFileSync()
 */
function pythonInvocation(pythonArgs) {
    const command = pythonCommand();
    return { file: command.file, args: command.args.concat(pythonArgs) };
}

/**
 * Environment for a Python invocation: whatever is given, plus PYTHONPATH so
 * `nrpyrun_worker` is importable (pool processes inherit it too)
 * @param {object} [baseEnv] - environment to extend (default: process.env)
 * @returns {object} - environment for spawn() or execFileSync()
 */
function pythonEnv(baseEnv) {
    const env = Object.assign({}, baseEnv || process.env);
    const existing = env.PYTHONPATH;
    if (!existing) {
        env.PYTHONPATH = PYTHON_DIR;
    } else if (!existing.split(path.delimiter).includes(PYTHON_DIR)) {
        env.PYTHONPATH = PYTHON_DIR + path.delimiter + existing;
    }
    return env;
}

/**
 * Check that the interpreter can run, resolving the pixi environment on first
 * call (which downloads Python) so later spawns start cleanly. Cached per process.
 *
 * An interpreter that was explicitly requested (NRPYRUN_TEST_PYTHON_ENV or
 * NRPYRUN_TEST_PYTHON) is not optional: the result is then marked `fatal` so
 * callers fail instead of skipping, which keeps a broken matrix leg red in CI.
 * @returns {object} - { available, fatal, version, label, reason }
 */
function prepare() {
    if (prepared) {
        return prepared;
    }
    const command = pythonCommand();
    const requested = Boolean(process.env.NRPYRUN_TEST_PYTHON || process.env.NRPYRUN_TEST_PYTHON_ENV);
    if (!process.env.NRPYRUN_TEST_PYTHON && !fs.existsSync(MANIFEST)) {
        prepared = {
            available: false,
            fatal: requested,
            reason: `no test/pixi.toml at ${MANIFEST} and NRPYRUN_TEST_PYTHON is not set`,
            label: command.label
        };
        return prepared;
    }
    try {
        const version = execFileSync(command.file, command.args.concat(['--version']), {
            encoding: 'utf8',
            timeout: PREPARE_TIMEOUT_MS,
            stdio: ['ignore', 'pipe', 'pipe']
        }).trim();
        prepared = { available: true, fatal: false, version, label: command.label };
    } catch (err) {
        const detail = (err.stderr || err.message || '').toString().trim().split('\n')[0];
        prepared = {
            available: false,
            fatal: requested,
            reason: `${command.label} failed: ${detail}`,
            label: command.label
        };
    }
    return prepared;
}

module.exports = { prepare, pythonCommand, pythonInvocation, pythonEnv, PYTHON_DIR, DEFAULT_ENV };
