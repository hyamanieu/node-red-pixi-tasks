// Test suite for lib/pixi.js

const { resolvePixiPath } = require('../../lib/pixi');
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
