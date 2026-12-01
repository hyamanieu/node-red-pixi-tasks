// End-to-end: a Rust environment that has no Python in it, driven through
// pixi-run exactly as the README describes.
//
//   pixi-workspace (TOML mode, rust = "*", worker mode deactivated)
//   -> the environment is installed and no worker is spawned
//   -> pixi-run "cargo run --release" compiles the crate and returns its stdout
//
// Costs a real pixi install (tens of seconds, needs network) and a cargo build,
// so it only runs when NRPYRUN_TEST_RUST=1. CI sets that in a single job
// (Node-RED 5, debian image); everywhere else the suite stays Python-only.

const path = require('path');
const os = require('os');
const fs = require('fs');

const chai = require('chai');
const expect = chai.expect;

const helper = require('node-red-node-test-helper');
helper.init(require.resolve('node-red'));

const workspaceNodeModule = require('../../nodes/pixi-workspace');
const runNodeModule = require('../../nodes/pixi-run');

const RUN_RUST = process.env.NRPYRUN_TEST_RUST === '1';

const MANIFEST = [
    '[workspace]',
    'name = "rust-task-test"',
    'channels = ["conda-forge"]',
    'platforms = ["linux-64"]',
    '',
    '[dependencies]',
    'rust = "*"',
    ''
].join('\n');

// Dependency-free crate: no crates.io access is needed, only the rust toolchain
// that pixi installs
const CARGO_TOML = [
    '[package]',
    'name = "rust_task_test"',
    'version = "0.1.0"',
    'edition = "2021"',
    ''
].join('\n');

const MAIN_RS = [
    'fn main() {',
    '    let arg = std::env::args().nth(1).unwrap_or_default();',
    '    println!("rust saw: {}", arg);',
    '}',
    ''
].join('\n');

describe('Rust environment through pixi-run (NRPYRUN_TEST_RUST=1)', function() {
    this.timeout(600000);

    let rootDir;
    let savedEnvDir;

    before(function() {
        if (!RUN_RUST) {
            this.skip();
        }
    });

    beforeEach(function(done) {
        rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rust-task-test-'));
        savedEnvDir = process.env.NODE_RED_PIXI_ENV_DIR;
        process.env.NODE_RED_PIXI_ENV_DIR = rootDir;
        helper.startServer(done);
    });

    afterEach(async function() {
        await helper.unload();
        await new Promise(resolve => helper.stopServer(resolve));
        if (savedEnvDir === undefined) {
            delete process.env.NODE_RED_PIXI_ENV_DIR;
        } else {
            process.env.NODE_RED_PIXI_ENV_DIR = savedEnvDir;
        }
        if (rootDir) {
            fs.rmSync(rootDir, { recursive: true, force: true });
        }
    });

    // The program comes from the node itself: nothing is placed on disk before
    // the deploy, which is the property this spec exists to protect
    it('installs the environment, spawns no worker, and runs the program the node carries', async function() {
        const dir = path.join(rootDir, 'rust-env');

        const flow = [
            {
                id: 'ws-rust',
                type: 'pixi-workspace',
                name: 'rust-env',
                definitionMode: 'toml',
                manifest: MANIFEST,
                dependencies: 'rust',
                environment: 'default',
                startupTimeout: 300000,
                workerMode: 'deactivated',
                files: [
                    { path: 'Cargo.toml', content: CARGO_TOML },
                    { path: 'src/main.rs', content: MAIN_RS }
                ]
            },
            {
                id: 'run-rust',
                type: 'pixi-run',
                z: 'tab',
                workspace: 'ws-rust',
                command: 'cargo',
                args: 'run,--release',
                timeout: 300000,
                wires: [['out']]
            },
            { id: 'out', type: 'helper' }
        ];

        await helper.load([workspaceNodeModule, runNodeModule], flow);

        const workspaceNode = helper.getNode('ws-rust');
        const runNode = helper.getNode('run-rust');

        // the install runs at deploy; wait for the environment to settle
        const deadline = Date.now() + 300000;
        while (['ready', 'error'].indexOf(workspaceNode.workerStatus) === -1 && Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 200));
        }
        expect(workspaceNode.workerStatus, workspaceNode.lastError).to.equal('ready');

        // no Python in this environment, so no worker process may exist
        expect(workspaceNode.getWorkerManager()).to.be.null;
        expect(fs.readFileSync(path.join(dir, 'pixi.toml'), 'utf8')).to.contain('rust = "*"');
        // the node wrote its project files into the workspace
        expect(fs.readFileSync(path.join(dir, 'Cargo.toml'), 'utf8')).to.equal(CARGO_TOML);
        expect(fs.readFileSync(path.join(dir, 'src', 'main.rs'), 'utf8')).to.equal(MAIN_RS);

        const out = await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('timed out waiting for the run node output')), 300000);
            helper.getNode('out').on('input', msg => {
                clearTimeout(timer);
                resolve(msg.payload);
            });
            runNode.receive({ payload: 'hello' });
        });

        expect(out).to.contain('rust saw: hello');
    });
});
