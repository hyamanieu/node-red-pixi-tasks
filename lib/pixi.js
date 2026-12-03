// lib/pixi.js - resolve the pixi executable wherever it was installed

const fs = require('fs');
const path = require('path');
const os = require('os');

/**
 * How to get pixi onto a host, phrased so an operator can act on it
 *
 * The likeliest reason for pixi to be missing is specific to this package:
 * npm only runs the `preinstall` bootstrap when install scripts are allowed,
 * so an install can succeed while the environment manager it needs was never
 * installed. A bare `spawn pixi ENOENT` gives the user nothing to act on.
 */
const INSTALL_HINT = 'Install it with "curl -fsSL https://pixi.sh/install.sh | sh" '
    + '(it lands in ~/.pixi/bin/pixi), set PIXI_HOME to an existing installation, '
    + "or let npm run this package's install script: "
    + 'npm install-scripts approve @hyamanieu/node-red-pixi-tasks && npm rebuild';

/**
 * Resolve the pixi executable to run.
 *
 * Order: `PIXI_HOME` when set (the development container and CI set it
 * explicitly), then the default install location of the bootstrap script run by
 * the package's `preinstall` step (`~/.pixi`), then bare `pixi` so a host that
 * installed it on PATH keeps working.
 *
 * @returns {string} path to the pixi executable, or 'pixi' to let PATH resolve it
 */
function resolvePixiPath() {
    if (process.env.PIXI_HOME) {
        return path.join(process.env.PIXI_HOME, 'bin', 'pixi');
    }

    const homeInstall = path.join(os.homedir(), '.pixi', 'bin', 'pixi');
    if (fs.existsSync(homeInstall)) {
        return homeInstall;
    }

    return 'pixi';
}

/**
 * Whether pixi can actually be run
 *
 * `resolvePixiPath()` returns a bare 'pixi' both when PATH will find it and
 * when nothing is installed at all, so this looks PATH up rather than guessing.
 *
 * @returns {boolean}
 */
function isPixiAvailable() {
    const resolved = resolvePixiPath();
    if (resolved !== 'pixi') {
        return fs.existsSync(resolved);
    }

    const names = process.platform === 'win32' ? ['pixi.exe', 'pixi.cmd'] : ['pixi'];
    const dirs = String(process.env.PATH || '').split(path.delimiter).filter(dir => dir.length > 0);
    for (const dir of dirs) {
        for (const name of names) {
            try {
                fs.accessSync(path.join(dir, name), fs.constants.X_OK);
                return true;
            } catch (err) {
                // not in this directory, keep looking
            }
        }
    }
    return false;
}

/**
 * Explain that pixi could not be run, with the command that fixes it
 *
 * @param {string} [attemptedPath] - what was spawned, e.g. the result of
 *   `resolvePixiPath()`
 * @returns {string}
 */
function missingPixiMessage(attemptedPath) {
    const where = !attemptedPath || attemptedPath === 'pixi'
        ? 'pixi was not found (no PIXI_HOME, no ~/.pixi/bin/pixi, nothing on PATH)'
        : `pixi was not found at "${attemptedPath}"`;
    return `${where}: ${INSTALL_HINT}`;
}

/**
 * Whether a spawn error means the executable is not there
 *
 * @param {Error} err - error from a child process 'error' event
 * @returns {boolean}
 */
function isMissingExecutable(err) {
    return Boolean(err && err.code === 'ENOENT');
}

module.exports = { resolvePixiPath, isPixiAvailable, missingPixiMessage, isMissingExecutable };
