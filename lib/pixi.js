// lib/pixi.js - resolve the pixi executable wherever it was installed

const fs = require('fs');
const path = require('path');
const os = require('os');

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

module.exports = { resolvePixiPath };
