// Test suite for lib/pixi.js

const { resolvePixiPath, isPixiAvailable, missingPixiMessage, isMissingExecutable } = require('../../lib/pixi');
const chai = require('chai');
const expect = chai.expect;
const path = require('path');
const fs = require('fs');
const os = require('os');

function restoreEnv(name, value) {
    if (value === undefined) {
        delete process.env[name];
    } else {
        process.env[name] = value;
    }
}

describe('pixi path resolution', function() {
    let homeDir;
    let savedHome;
    let savedPixiHome;

    beforeEach(function() {
        // A throwaway HOME so the ~/.pixi check can be exercised both ways
        homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pixi-path-test-'));
        savedHome = process.env.HOME;
        savedPixiHome = process.env.PIXI_HOME;
        process.env.HOME = homeDir;
        delete process.env.PIXI_HOME;
    });

    afterEach(function() {
        restoreEnv('HOME', savedHome);
        restoreEnv('PIXI_HOME', savedPixiHome);
        fs.rmSync(homeDir, { recursive: true, force: true });
    });

    function installIntoHome() {
        const dir = path.join(homeDir, '.pixi', 'bin');
        fs.mkdirSync(dir, { recursive: true });
        const executable = path.join(dir, 'pixi');
        fs.writeFileSync(executable, '#!/bin/sh\n');
        return executable;
    }

    it('uses PIXI_HOME when the environment sets it', function() {
        installIntoHome();
        process.env.PIXI_HOME = '/opt/pixi';

        expect(resolvePixiPath()).to.equal(path.join('/opt/pixi', 'bin', 'pixi'));
    });

    it('uses the preinstall location in the home directory', function() {
        const executable = installIntoHome();

        expect(resolvePixiPath()).to.equal(executable);
    });

    it('falls back to pixi on PATH when nothing is installed', function() {
        expect(resolvePixiPath()).to.equal('pixi');
    });
});

describe('pixi availability', function() {
    let emptyHome;
    let binDir;
    let savedHome;
    let savedPixiHome;
    let savedPath;

    beforeEach(function() {
        // A HOME with no ~/.pixi and a PATH with nothing on it: this is the
        // state npm leaves behind when it does not run the install script
        emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pixi-avail-home-'));
        binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pixi-avail-bin-'));
        savedHome = process.env.HOME;
        savedPixiHome = process.env.PIXI_HOME;
        savedPath = process.env.PATH;
        process.env.HOME = emptyHome;
        delete process.env.PIXI_HOME;
        process.env.PATH = binDir;
    });

    afterEach(function() {
        restoreEnv('HOME', savedHome);
        restoreEnv('PIXI_HOME', savedPixiHome);
        restoreEnv('PATH', savedPath);
        fs.rmSync(emptyHome, { recursive: true, force: true });
        fs.rmSync(binDir, { recursive: true, force: true });
    });

    function putPixiIn(dir) {
        const executable = path.join(dir, 'pixi');
        fs.writeFileSync(executable, '#!/bin/sh\n', { mode: 0o755 });
        return executable;
    }

    it('reports pixi as unavailable when none is installed', function() {
        expect(isPixiAvailable()).to.equal(false);
    });

    it('reports pixi as available when it is on PATH', function() {
        putPixiIn(binDir);

        expect(isPixiAvailable()).to.equal(true);
    });

    it('reports pixi as available when PIXI_HOME points at one', function() {
        process.env.PIXI_HOME = binDir;
        fs.mkdirSync(path.join(binDir, 'bin'), { recursive: true });
        putPixiIn(path.join(binDir, 'bin'));

        expect(isPixiAvailable()).to.equal(true);
    });

    it('reports pixi as unavailable when PIXI_HOME points at nothing', function() {
        process.env.PIXI_HOME = path.join(binDir, 'missing');

        expect(isPixiAvailable()).to.equal(false);
    });

    it('names the path, the install command and the npm allowlist step', function() {
        const message = missingPixiMessage('/opt/pixi/bin/pixi');

        expect(message).to.include('/opt/pixi/bin/pixi');
        expect(message).to.include('pixi.sh/install.sh');
        expect(message).to.include('PIXI_HOME');
        expect(message).to.include('install-scripts approve @hyamanieu/node-red-pixi-tasks');
    });

    it('says where it looked when pixi was resolved from PATH', function() {
        const message = missingPixiMessage('pixi');

        expect(message).to.include('nothing on PATH');
        expect(message).to.not.include('"pixi"');
    });
});

describe('isMissingExecutable', function() {
    it('recognises a spawn ENOENT', function() {
        const err = new Error('spawn pixi ENOENT');
        err.code = 'ENOENT';

        expect(isMissingExecutable(err)).to.equal(true);
    });

    it('ignores errors that are not a missing executable', function() {
        expect(isMissingExecutable(new Error('spawn ENOENT'))).to.equal(false);
        expect(isMissingExecutable(null)).to.equal(false);
    });
});
