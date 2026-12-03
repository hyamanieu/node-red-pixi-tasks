// End-to-end: a Rust environment that has no Python in it, driven the way the
// pixi documentation drives it.
//
//   pixi init            -> the workspace node creates the folder and pixi.toml
//   pixi add rust        -> the workspace node installs the toolchain
//   pixi run cargo init  -> the crate grows its Cargo.toml and src/main.rs
//   write the sources    -> pixi code -> pixi source files, twice
//   pixi run cargo build -> the sources compile
//   pixi run cargo run   -> the binary prints what it was given
//
// Nothing is seeded on disk beforehand: the flow itself describes the files.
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
const codeNodeModule = require('../../nodes/pixi-code');
const sourceFilesNodeModule = require('../../nodes/pixi-source-files');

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

// Two files, one calling the other: the crate only builds if both landed
const MAIN_RS = [
    'mod utils;',
    '',
    'fn main() {',
    '    let arg = std::env::args().nth(1).unwrap_or_default();',
    '    println!("rust saw: {}", utils::shout(&arg));',
    '}',
    ''
].join('\n');

const UTILS_RS = [
    'pub fn shout(text: &str) -> String {',
    '    text.to_uppercase()',
    '}',
    ''
].join('\n');

describe('Rust environment through the documented pixi commands (NRPYRUN_TEST_RUST=1)', function() {
    this.timeout(900000);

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

    /**
     * Send a message into a node and resolve with what its wired helper received
     * @param {string} targetId - node to send into
     * @param {string} outId - helper node to listen on
     * @param {object} msg - the message
     * @returns {Promise<object>} - the message that came out
     */
    function sendAndWait(targetId, outId, msg) {
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`timed out waiting for ${outId}`)), 300000);
            helper.getNode(outId).once('input', function(out) {
                clearTimeout(timer);
                resolve(out);
            });
            helper.getNode(targetId).receive(msg);
        });
    }

    it('creates the crate with cargo init, writes its sources, builds and runs it', async function() {
        const dir = path.join(rootDir, 'rust-env');

        const flow = [
            { id: 'tab', type: 'tab', label: 'rust' },
            {
                id: 'ws-rust',
                type: 'pixi-workspace',
                name: 'rust-env',
                definitionMode: 'toml',
                manifest: MANIFEST,
                dependencies: 'rust',
                environment: 'default',
                startupTimeout: 300000,
                workerMode: 'deactivated'
            },
            // 1. pixi run cargo init
            { id: 'cargo-init', type: 'pixi-run', z: 'tab', x: 100, y: 100, workspace: 'ws-rust', command: 'cargo', args: 'init', payloadMode: 'ignore', timeout: 300000, wires: [['out-init']] },
            // 2. the sources, one code file per file, each written by a source files node
            { id: 'code-main', type: 'pixi-code', z: 'tab', x: 200, y: 200, filename: 'main.rs', language: 'rust', code: MAIN_RS, wires: [['files-main']] },
            { id: 'files-main', type: 'pixi-source-files', z: 'tab', x: 300, y: 200, workspace: 'ws-rust', wires: [['code-utils']] },
            { id: 'code-utils', type: 'pixi-code', z: 'tab', x: 400, y: 200, filename: 'utils.rs', language: 'rust', code: UTILS_RS, wires: [['files-utils']] },
            { id: 'files-utils', type: 'pixi-source-files', z: 'tab', x: 500, y: 200, workspace: 'ws-rust', wires: [['cargo-build', 'out-files']] },
            // 3. pixi run cargo build
            { id: 'cargo-build', type: 'pixi-run', z: 'tab', x: 600, y: 200, workspace: 'ws-rust', command: 'cargo', args: 'build', payloadMode: 'ignore', timeout: 300000, wires: [['out-build']] },
            // 4. pixi run cargo run
            { id: 'cargo-run', type: 'pixi-run', z: 'tab', x: 700, y: 300, workspace: 'ws-rust', command: 'cargo', args: 'run', timeout: 300000, wires: [['out-run']] },
            { id: 'out-init', type: 'helper', z: 'tab', x: 800, y: 100, wires: [[]] },
            { id: 'out-build', type: 'helper', z: 'tab', x: 800, y: 200, wires: [[]] },
            { id: 'out-files', type: 'helper', z: 'tab', x: 800, y: 250, wires: [[]] },
            { id: 'out-run', type: 'helper', z: 'tab', x: 800, y: 300, wires: [[]] }
        ];

        await helper.load([workspaceNodeModule, runNodeModule, codeNodeModule, sourceFilesNodeModule], flow);

        const workspaceNode = helper.getNode('ws-rust');

        // the install runs at deploy; wait for the environment to settle
        const deadline = Date.now() + 300000;
        while (['ready', 'error'].indexOf(workspaceNode.workerStatus) === -1 && Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 200));
        }
        expect(workspaceNode.workerStatus, workspaceNode.lastError).to.equal('ready');

        // no Python in this environment, so no worker process may exist
        expect(workspaceNode.getWorkerManager()).to.be.null;
        expect(fs.readFileSync(path.join(dir, 'pixi.toml'), 'utf8')).to.contain('rust = "*"');

        // 1. the crate comes from cargo, not from the flow
        await sendAndWait('cargo-init', 'out-init', {});
        expect(fs.existsSync(path.join(dir, 'Cargo.toml')), 'cargo init should have created Cargo.toml').to.be.true;
        expect(fs.existsSync(path.join(dir, 'src', 'main.rs')), 'cargo init should have created src/main.rs').to.be.true;

        // 2. and 3. the sources replace what cargo generated, then compile
        let listing = null;
        helper.getNode('out-files').once('input', function(msg) {
            listing = msg;
        });
        await sendAndWait('code-main', 'out-build', { payload: '' });
        expect(fs.readFileSync(path.join(dir, 'src', 'main.rs'), 'utf8')).to.equal(MAIN_RS);
        expect(fs.readFileSync(path.join(dir, 'src', 'utils.rs'), 'utf8')).to.equal(UTILS_RS);

        // the listing the last source files node reported
        expect(listing, 'the source files node should have reported its folder').to.not.be.null;
        expect(listing.payload.workspace).to.equal('rust-env');
        expect(listing.payload.files.map(file => file.filename)).to.deep.equal(['main.rs', 'utils.rs']);

        // 4. the binary the flow wrote and built prints what it was given
        const out = await sendAndWait('cargo-run', 'out-run', { payload: 'hello' });
        expect(out.payload).to.contain('rust saw: HELLO');
    });
});
