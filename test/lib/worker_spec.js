// Test suite for lib/worker.js

const WorkerManager = require('../../lib/worker');
const chai = require('chai');
const expect = chai.expect;
const path = require('path');
const fs = require('fs');
const os = require('os');

describe('WorkerManager', function() {
    const testProjectDir = path.join(__dirname, '..', 'fixtures', 'pixi-project');

    before(function() {
        // Ensure test fixtures directory exists
        if (!fs.existsSync(testProjectDir)) {
            fs.mkdirSync(testProjectDir, { recursive: true });
        }
        
        // Create a minimal pixi.toml if it doesn't exist
        const pixiTomlPath = path.join(testProjectDir, 'pixi.toml');
        if (!fs.existsSync(pixiTomlPath)) {
            fs.writeFileSync(pixiTomlPath, `
[project]
name = "node-red-python-test"
version = "0.1.0"
description = "Test project"
authors = []
channels = ["conda-forge"]
platforms = ["linux-64"]

[environments]
default = []

[tool.pixi.simple]
pm = "pip"
`);
        }
    });

    describe('constructor', function() {
        it('should create a worker manager with options', function() {
            const manager = new WorkerManager({
                projectDir: testProjectDir,
                environment: 'test',
                startupTimeout: 5000
            });

            expect(manager.options.projectDir).to.equal(testProjectDir);
            expect(manager.options.environment).to.equal('test');
            expect(manager.options.startupTimeout).to.equal(5000);
            expect(manager.status).to.equal('stopped');
        });

        it('should use default values', function() {
            const manager = new WorkerManager({
                projectDir: testProjectDir
            });

            expect(manager.options.environment).to.equal('default');
            expect(manager.options.startupTimeout).to.equal(120000);
            expect(manager.options.workerMode).to.equal('auto');
        });

        it('should store an explicit workerMode', function() {
            const manager = new WorkerManager({
                projectDir: testProjectDir,
                workerMode: 'sequential'
            });

            expect(manager.options.workerMode).to.equal('sequential');
        });
    });

    describe('buildWorkerEnv', function() {
        let savedMode;

        beforeEach(function() {
            savedMode = process.env.NRPYRUN_WORKER_MODE;
            delete process.env.NRPYRUN_WORKER_MODE;
        });

        afterEach(function() {
            if (savedMode === undefined) {
                delete process.env.NRPYRUN_WORKER_MODE;
            } else {
                process.env.NRPYRUN_WORKER_MODE = savedMode;
            }
        });

        it('should set PYTHONPATH to the package python directory', function() {
            const manager = new WorkerManager({ projectDir: testProjectDir });
            const env = manager.buildWorkerEnv();

            expect(env.PYTHONPATH).to.equal(path.join(__dirname, '..', '..', 'python'));
        });

        it('should not set NRPYRUN_WORKER_MODE for auto (the worker picks from the interpreter)', function() {
            const manager = new WorkerManager({ projectDir: testProjectDir, workerMode: 'auto' });
            expect(manager.buildWorkerEnv()).to.not.have.property('NRPYRUN_WORKER_MODE');

            const defaultManager = new WorkerManager({ projectDir: testProjectDir });
            expect(defaultManager.buildWorkerEnv()).to.not.have.property('NRPYRUN_WORKER_MODE');
        });

        it('should forward an explicit worker mode as NRPYRUN_WORKER_MODE', function() {
            for (const mode of ['threads', 'processes', 'sequential']) {
                const manager = new WorkerManager({ projectDir: testProjectDir, workerMode: mode });
                expect(manager.buildWorkerEnv().NRPYRUN_WORKER_MODE).to.equal(mode);
            }
        });
    });

    describe('buildWorkerArgs', function() {
        it('should put the python -m after the executable, not pixi flags before it', function() {
            const manager = new WorkerManager({ projectDir: testProjectDir, environment: 'default' });

            // pixi run -e <env> python -m nrpyrun_worker:
            // '-m' before the command would be pixi's --manifest-path and fail
            // with "unable to canonicalize 'python'"
            expect(manager.buildWorkerArgs()).to.deep.equal(
                ['run', '-e', 'default', 'python', '-m', 'nrpyrun_worker']
            );
        });

        it('should use the configured environment and python path', function() {
            const manager = new WorkerManager({ projectDir: testProjectDir, environment: 'gpu', pythonPath: 'python3' });

            expect(manager.buildWorkerArgs()).to.deep.equal(
                ['run', '-e', 'gpu', 'python3', '-m', 'nrpyrun_worker']
            );
        });
    });

    describe('status management', function() {
        it('should start with stopped status', function() {
            const manager = new WorkerManager({ projectDir: testProjectDir });
            expect(manager.getStatus()).to.equal('stopped');
        });

        it('should report isReady correctly', function() {
            const manager = new WorkerManager({ projectDir: testProjectDir });
            expect(manager.isReady()).to.be.false;
        });
    });

    describe('createRequest and formatMessage', function() {
        it('should create properly formatted request messages', function() {
            const manager = new WorkerManager({ projectDir: testProjectDir });
            
            const message = manager.protocol.createRequest('define', {
                function_id: 'test_func',
                source: 'return payload * 2',
                imports: ['numpy']
            });

            const parsed = JSON.parse(message.trim());
            expect(parsed).to.have.property('id');
            expect(parsed).to.have.property('op', 'define');
            expect(parsed).to.have.property('function_id', 'test_func');
        });

        it('should format messages with newline', function() {
            const manager = new WorkerManager({ projectDir: testProjectDir });
            const formatted = manager.protocol.formatMessage({ id: '123', op: 'ping' });
            expect(formatted).to.match(/\n$/);
        });
    });

    describe('listeners', function() {
        it('should add and notify listeners', function(done) {
            const manager = new WorkerManager({ projectDir: testProjectDir });
            
            manager.addListener((event, ...args) => {
                expect(event).to.equal('test-event');
                expect(args).to.deep.equal(['arg1', 'arg2']);
                done();
            });

            manager.notifyListeners('test-event', 'arg1', 'arg2');
        });

        it('should handle listener errors without crashing', function() {
            const manager = new WorkerManager({ projectDir: testProjectDir });
            
            manager.addListener(() => {
                throw new Error('Listener error');
            });

            // Should not throw
            manager.notifyListeners('test-event');
        });
    });

    describe('stop during startup (deleted config node)', function() {
        // Regression: deleting a pixi-workspace config node runs close() ->
        // stop() while start() is still awaiting the pixi install check. The
        // in-flight start() must not spawn afterwards, and the resulting
        // spawn ENOENT (the workspace folder is already deleted) must not
        // schedule a restart loop.
        const missingDir = path.join(__dirname, '..', 'fixtures', 'does-not-exist');

        it('should not spawn or schedule restarts when stop() is called while start() is in flight', async function() {
            const manager = new WorkerManager({ projectDir: missingDir, startupTimeout: 5000 });

            const startPromise = manager.start();
            await manager.stop();
            await startPromise;

            // give any stray error/backoff events time to fire
            await new Promise(resolve => setTimeout(resolve, 300));

            expect(manager.status).to.equal('stopped');
            expect(manager.workerProcess).to.be.null;
            expect(manager.backoffTimer).to.be.null;
            expect(manager.restartCount).to.equal(0);
        });

        it('should ignore process error/exit events that arrive after stop()', async function() {
            const manager = new WorkerManager({ projectDir: missingDir, startupTimeout: 5000 });
            manager.status = 'starting';
            await manager.stop();

            manager.handleProcessError(new Error('spawn ENOENT'));
            manager.handleProcessExit(null);

            await new Promise(resolve => setTimeout(resolve, 300));

            expect(manager.status).to.equal('stopped');
            expect(manager.backoffTimer).to.be.null;
            expect(manager.restartCount).to.equal(0);
        });

        it('should not fire a pending backoff restart after stop()', async function() {
            const manager = new WorkerManager({ projectDir: missingDir, startupTimeout: 5000 });
            manager.status = 'error';
            manager.scheduleRestart();
            expect(manager.backoffTimer).to.not.be.null;

            await manager.stop();
            await new Promise(resolve => setTimeout(resolve, 300)); // backoff was 200ms

            expect(manager.backoffTimer).to.be.null;
            expect(manager.restartCount).to.equal(1); // no second restart was scheduled
            expect(manager.status).to.equal('stopped');
        });
    });

    describe('processIncoming', function() {
        it('should process ready messages', function(done) {
            const manager = new WorkerManager({ projectDir: testProjectDir });
            
            // a once listener gets its own event's arguments, not the event name
            manager.once('ready', (message) => {
                expect(message).to.deep.equal({
                    op: 'ready',
                    protocol: 1,
                    python: '3.12.3'
                });
                done();
            });

            manager.protocol.processIncoming('{"op":"ready","protocol":1,"python":"3.12.3"}\n');
        });

        it('should not fire a once listener for another event', function() {
            const manager = new WorkerManager({ projectDir: testProjectDir });
            let called = 0;

            manager.once('ready', () => {
                called++;
            });
            manager.notifyListeners('error', new Error('spawn failed'));

            expect(called).to.equal(0);
        });

        it('should process error responses', function(done) {
            const manager = new WorkerManager({ projectDir: testProjectDir });
            
            // Create a request first
            const message = manager.protocol.createRequest('call', {
                function_id: 'test_func',
                payload: { test: 'data' }
            });
            const request = JSON.parse(message.trim());
            const requestId = request.id;

            manager.protocol.waitForResponse(requestId, 100).catch((err) => {
                expect(err).to.be.instanceOf(Error);
                expect(err.message).to.equal('test error');
                done();
            });

            // Process error response
            const errorResponse = `{"id":"${requestId}","ok":false,"error":{"type":"ValueError","message":"test error","traceback":"..."}}\n`;
            manager.protocol.processIncoming(errorResponse);
        });

        it('should process success responses', function(done) {
            const manager = new WorkerManager({ projectDir: testProjectDir });
            
            // Create a request first
            const message = manager.protocol.createRequest('call', {
                function_id: 'test_func',
                payload: { test: 'data' }
            });
            const request = JSON.parse(message.trim());
            const requestId = request.id;

            manager.protocol.waitForResponse(requestId, 100).then((response) => {
                expect(response.ok).to.be.true;
                expect(response.result).to.deep.equal({ output: 'result' });
                done();
            }).catch(done);

            // Process success response
            const successResponse = `{"id":"${requestId}","ok":true,"result":{"output":"result"}}\n`;
            manager.protocol.processIncoming(successResponse);
        });
    });

    describe('missing pixi', function() {
        // npm does not always run the package's install script (npm 12 blocks
        // dependency scripts unless allowlisted), so a host can have the nodes
        // and no pixi. That is a permanent condition: retrying with backoff
        // would loop for the lifetime of a gateway.
        let emptyHome;
        let emptyBin;
        let savedHome;
        let savedPixiHome;
        let savedPath;

        beforeEach(function() {
            emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-no-pixi-home-'));
            emptyBin = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-no-pixi-bin-'));
            savedHome = process.env.HOME;
            savedPixiHome = process.env.PIXI_HOME;
            savedPath = process.env.PATH;
            process.env.HOME = emptyHome;
            delete process.env.PIXI_HOME;
            process.env.PATH = emptyBin;
        });

        afterEach(function() {
            if (savedHome === undefined) {
                delete process.env.HOME;
            } else {
                process.env.HOME = savedHome;
            }
            if (savedPixiHome === undefined) {
                delete process.env.PIXI_HOME;
            } else {
                process.env.PIXI_HOME = savedPixiHome;
            }
            if (savedPath === undefined) {
                delete process.env.PATH;
            } else {
                process.env.PATH = savedPath;
            }
            fs.rmSync(emptyHome, { recursive: true, force: true });
            fs.rmSync(emptyBin, { recursive: true, force: true });
        });

        it('reports how to install pixi instead of scheduling restarts', function() {
            const manager = new WorkerManager({ projectDir: testProjectDir, startupTimeout: 5000 });
            manager.status = 'starting';

            const err = new Error('spawn pixi ENOENT');
            err.code = 'ENOENT';
            manager.handleProcessError(err);

            expect(manager.status).to.equal('error');
            expect(manager.backoffTimer).to.be.null;
            expect(manager.restartCount).to.equal(0);
            expect(manager.error.message).to.include('pixi.sh/install.sh');
        });

        it('rejects start() with the install instruction', async function() {
            const manager = new WorkerManager({ projectDir: testProjectDir, startupTimeout: 5000 });

            let rejected = null;
            try {
                await manager.start();
            } catch (err) {
                rejected = err;
            }

            expect(rejected).to.not.be.null;
            expect(rejected.message).to.include('pixi was not found');
            expect(manager.status).to.equal('error');

            await manager.stop();
        });

        it('still schedules a restart for errors that are not a missing pixi', async function() {
            const manager = new WorkerManager({ projectDir: testProjectDir, startupTimeout: 5000 });
            manager.status = 'starting';

            manager.handleProcessError(new Error('spawn pixi EACCES'));

            expect(manager.status).to.equal('error');
            expect(manager.backoffTimer).to.not.be.null;
            expect(manager.restartCount).to.equal(1);

            await manager.stop();
        });
    });
});
