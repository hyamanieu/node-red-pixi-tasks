// Test suite for nodes/pixi-workspace.js

const chai = require('chai');
const expect = chai.expect;
const path = require('path');
const fs = require('fs');
const os = require('os');

const ProjectManager = require('../../lib/project-manager');
const WorkerManager = require('../../lib/worker');
const workspaceNodeModule = require('../../nodes/pixi-workspace');

describe('pixi-workspace node', function() {
    let rootDir;
    let savedEnvDir;
    let constructors;
    let routes;
    let RED;

    // Stubs installed per-test so the node never spawns pixi in unit tests
    const originalCreateProject = ProjectManager.createProject;
    const originalStart = WorkerManager.prototype.start;

    function createMockRED(settings) {
        constructors = {};
        routes = {};
        return {
            nodes: {
                createNode: function(node, config) {
                    node.id = config.id || 'test-node-' + Date.now();
                    node.log = function() {};
                    node.warn = function() {};
                    node.error = function(err) {
                        node.lastError = err && err.message ? err.message : String(err);
                    };
                    node.debug = function() {};
                    node.trace = function() {};
                    node.send = function(msg) {
                        node.lastSent = msg;
                    };
                    node.status = function(status) {
                        node.lastStatus = status;
                    };
                    node.on = function() {};
                    return node;
                },
                getNode: function() {
                    return null;
                },
                registerType: function(type, constructor) {
                    constructors[type] = constructor;
                }
            },
            // The editor asks for the manifest over the admin API
            httpAdmin: {
                get: function(route, ...handlers) {
                    routes[route] = handlers[handlers.length - 1];
                }
            },
            auth: {
                needsPermission: function() {
                    return function(req, res, next) { if (next) { next(); } };
                }
            },
            settings: settings || {},
            _: function(key) {
                return key;
            },
            log: {
                info: function() {},
                warn: function() {},
                error: function() {}
            }
        };
    }

    // Call an admin route the way Express would, resolving with the response
    function callRoute(route, query) {
        return new Promise(function(resolve) {
            const res = {
                statusCode: 200,
                status: function(code) {
                    this.statusCode = code;
                    return this;
                },
                json: function(body) {
                    resolve({ statusCode: this.statusCode, body: body });
                }
            };
            routes[route]({ query: query }, res);
        });
    }

    // Stub createProject so no pixi command runs; returns a workspace dir
    function stubCreateProject(calls) {
        ProjectManager.createProject = async function(name, deps, options) {
            calls.push({ name, deps, options });
            const dir = path.join(rootDir, ProjectManager.getWorkspaceName(name, deps));
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(path.join(dir, 'pixi.toml'), '[project]\n');
            return dir;
        };
    }

    function stubWorkerStart() {
        WorkerManager.prototype.start = async function() {
            this.status = 'ready';
            this.notifyListeners('ready');
        };
    }

    async function settle(node) {
        // let the node's async validateConfig -> createWorkerManager -> start chain finish
        for (let i = 0; i < 200; i++) {
            await new Promise(resolve => setTimeout(resolve, 5));
            if (node.workerStatus === 'ready' || node.workerStatus === 'error' || node.workerStatus === 'stopped') {
                return;
            }
        }
    }

    beforeEach(function() {
        rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-node-test-'));
        savedEnvDir = process.env.NODE_RED_PIXI_ENV_DIR;
        process.env.NODE_RED_PIXI_ENV_DIR = rootDir;
    });

    afterEach(function() {
        ProjectManager.createProject = originalCreateProject;
        WorkerManager.prototype.start = originalStart;
        if (savedEnvDir === undefined) {
            delete process.env.NODE_RED_PIXI_ENV_DIR;
        } else {
            process.env.NODE_RED_PIXI_ENV_DIR = savedEnvDir;
        }
        fs.rmSync(rootDir, { recursive: true, force: true });
    });

    describe('deactivated worker mode', function() {
        // A workspace with no Python interpreter (a Rust-only environment)
        // must install its environment and never spawn a worker, otherwise the
        // failed spawn puts the node in an error/restart loop and pixi-run
        // nodes refuse to run anything in it
        it('should install the environment without starting a worker', async function() {
            const calls = [];
            stubCreateProject(calls);
            let startCount = 0;
            WorkerManager.prototype.start = async function() {
                startCount++;
                this.status = 'ready';
                this.notifyListeners('ready');
            };

            RED = createMockRED({});
            workspaceNodeModule(RED);
            const node = new constructors['pixi-workspace']({
                id: 'node-rust',
                name: 'Rust env',
                definitionMode: 'toml',
                manifest: '[workspace]\nname = "rust-env"\nchannels = ["conda-forge"]\nplatforms = ["linux-64"]\n\n[dependencies]\nrust = "*"\n',
                environment: 'default',
                workerMode: 'deactivated'
            });
            await settle(node);

            expect(startCount).to.equal(0);
            expect(node.workerManager).to.be.null;
            expect(node.workerStatus).to.equal('ready');
            // still a valid workspace: pixi-run nodes work in it
            expect(node.isValid()).to.be.true;
            expect(node.projectDir).to.equal(path.join(rootDir, 'Rust-env'));
            expect(calls[0].options.manifest).to.contain('rust = "*"');
            expect(ProjectManager.readWorkspaceMeta(node.projectDir).workerMode).to.equal('deactivated');
            expect(node.lastStatus.text).to.equal('Environment ready (no worker)');
        });
    });

    describe('workspace creation', function() {
        it('should write the project files the node carries into the workspace', async function() {
            const calls = [];
            stubCreateProject(calls);
            stubWorkerStart();

            RED = createMockRED({});
            workspaceNodeModule(RED);
            const node = new constructors['pixi-workspace']({
                id: 'node-rust',
                name: 'Rust env',
                definitionMode: 'toml',
                manifest: '[workspace]\nname = "rust-env"\nplatforms = ["linux-64"]\n\n[dependencies]\nrust = "*"\n',
                workerMode: 'deactivated',
                files: [
                    { path: 'Cargo.toml', content: '[package]\nname = "demo"\n' },
                    { path: 'src/main.rs', content: 'fn main() {}\n' }
                ]
            });
            await settle(node);

            const dir = path.join(rootDir, 'Rust-env');
            expect(fs.readFileSync(path.join(dir, 'Cargo.toml'), 'utf8')).to.equal('[package]\nname = "demo"\n');
            expect(fs.readFileSync(path.join(dir, 'src', 'main.rs'), 'utf8')).to.equal('fn main() {}\n');
            // recorded in the metadata so the node comes back with its program
            expect(ProjectManager.readWorkspaceMeta(dir).files).to.have.lengthOf(2);
        });

        it('should fail loudly when a project file path escapes the workspace', async function() {
            const calls = [];
            stubCreateProject(calls);
            stubWorkerStart();

            RED = createMockRED({});
            workspaceNodeModule(RED);
            const node = new constructors['pixi-workspace']({
                id: 'node-escape',
                name: 'Escape env',
                definitionMode: 'toml',
                manifest: '[workspace]\nname = "escape"\n',
                workerMode: 'deactivated',
                files: [{ path: '../escape.rs', content: 'x' }]
            });
            await settle(node);

            expect(node.workerStatus).to.equal('error');
            expect(node.lastError).to.contain('workspace folder');
            expect(fs.existsSync(path.join(rootDir, 'escape.rs'))).to.be.false;
        });

        it('should name the workspace folder after the user-given name and record metadata', async function() {
            const calls = [];
            stubCreateProject(calls);
            stubWorkerStart();

            RED = createMockRED({});
            workspaceNodeModule(RED);
            const node = new constructors['pixi-workspace']({
                id: 'node-abc',
                name: 'My Env',
                dependencies: 'python=3.12\nnumpy',
                environment: 'default',
                startupTimeout: 120000
            });
            await settle(node);

            expect(calls).to.have.lengthOf(1);
            expect(calls[0].name).to.equal('My Env');
            expect(calls[0].deps).to.deep.equal(['python=3.12', 'numpy']);
            // the node id is passed so createProject can rename the folder on rename
            expect(calls[0].options).to.deep.equal({ nodeId: 'node-abc' });
            expect(node.projectDir).to.equal(path.join(rootDir, 'My-Env'));
            expect(node.isValid()).to.be.true;

            const meta = ProjectManager.readWorkspaceMeta(node.projectDir);
            expect(meta.id).to.equal('node-abc');
            expect(meta.name).to.equal('My Env');
            expect(meta.dependencies).to.deep.equal(['python=3.12', 'numpy']);
            expect(meta.environment).to.equal('default');
        });

        it('should reject empty dependencies without creating a workspace', async function() {
            const calls = [];
            stubCreateProject(calls);
            stubWorkerStart();

            RED = createMockRED({});
            workspaceNodeModule(RED);
            const node = new constructors['pixi-workspace']({
                id: 'node-empty',
                name: 'Empty',
                dependencies: '  \n ',
                environment: 'default'
            });
            await settle(node);

            expect(calls).to.have.lengthOf(0);
            expect(node.isValid()).to.be.false;
            expect(node.workerStatus).to.equal('error');
        });
    });

    describe('TOML definition mode', function() {
        const MANIFEST = [
            '[workspace]',
            'name = "Toml Env"',
            'channels = ["conda-forge"]',
            'platforms = ["linux-64"]',
            '',
            '[dependencies]',
            'python = "3.12.*"',
            'numpy = ">=2.0"',
            ''
        ].join('\n');

        async function makeNode(config) {
            stubCreateProject([]);
            stubWorkerStart();
            RED = createMockRED({});
            workspaceNodeModule(RED);
            const node = new constructors['pixi-workspace'](Object.assign({
                id: 'node-toml',
                name: 'Toml Env',
                environment: 'default'
            }, config));
            await settle(node);
            return node;
        }

        it('should hand the manifest to createProject and record the mode', async function() {
            const calls = [];
            stubCreateProject(calls);
            stubWorkerStart();
            RED = createMockRED({});
            workspaceNodeModule(RED);

            const node = new constructors['pixi-workspace']({
                id: 'node-toml',
                name: 'Toml Env',
                definitionMode: 'toml',
                manifest: MANIFEST,
                dependencies: '',
                environment: 'default'
            });
            await settle(node);

            expect(calls).to.have.lengthOf(1);
            // no dependency list: the manifest defines what gets installed, the
            // node name is what names the workspace folder
            expect(calls[0].deps).to.deep.equal([]);
            expect(calls[0].options).to.deep.equal({ nodeId: 'node-toml', manifest: MANIFEST });
            expect(node.projectDir).to.equal(path.join(rootDir, 'Toml-Env'));
            expect(node.isValid()).to.be.true;

            const meta = ProjectManager.readWorkspaceMeta(node.projectDir);
            expect(meta.definitionMode).to.equal('toml');
            expect(meta.name).to.equal('Toml Env');
        });

        it('should reject an empty manifest without creating a workspace', async function() {
            const calls = [];
            stubCreateProject(calls);
            stubWorkerStart();
            RED = createMockRED({});
            workspaceNodeModule(RED);

            const node = new constructors['pixi-workspace']({
                id: 'node-blank-toml',
                name: 'Blank',
                definitionMode: 'toml',
                manifest: '   \n  ',
                // a dependency list must not rescue a manifest-mode node
                dependencies: 'python=3.12',
                environment: 'default'
            });
            await settle(node);

            expect(calls).to.have.lengthOf(0);
            expect(node.workerStatus).to.equal('error');
            expect(node.lastError).to.match(/manifest/i);
        });

        it('should keep using the dependency list in the default simple mode', async function() {
            const node = await makeNode({ dependencies: 'python=3.12\nnumpy' });

            expect(node.definitionMode).to.equal('simple');
            const meta = ProjectManager.readWorkspaceMeta(node.projectDir);
            expect(meta.definitionMode).to.equal('simple');
            expect(meta.dependencies).to.deep.equal(['python=3.12', 'numpy']);
        });

        it('should restore a manifest-defined workspace into the flow file with its manifest', function() {
            const wsDir = path.join(rootDir, 'Toml-Env');
            fs.mkdirSync(wsDir, { recursive: true });
            fs.writeFileSync(path.join(wsDir, 'pixi.toml'), MANIFEST);
            fs.writeFileSync(ProjectManager.getWorkspaceMetaPath(wsDir), JSON.stringify({
                id: 'node-toml-kept',
                name: 'Toml Env',
                dependencies: [],
                definitionMode: 'toml'
            }));

            const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nr-userdir-'));
            const flowsPath = path.join(userDir, 'test-flows.json');
            fs.writeFileSync(flowsPath, JSON.stringify([]));

            try {
                RED = createMockRED({ userDir, flowFile: 'test-flows.json' });
                workspaceNodeModule(RED);

                const flows = JSON.parse(fs.readFileSync(flowsPath, 'utf8'));
                const nodes = flows.filter(n => n.type === 'pixi-workspace');
                expect(nodes).to.have.lengthOf(1);
                expect(nodes[0].definitionMode).to.equal('toml');
                // the manifest comes from the workspace itself, which stays the
                // source of truth, not from a copy in the metadata file
                expect(nodes[0].manifest).to.equal(MANIFEST);
            } finally {
                fs.rmSync(userDir, { recursive: true, force: true });
            }
        });
    });

    describe('manifest endpoint', function() {
        const ROUTE = '/pixi-workspaces/manifest';

        it('should return the manifest the workspace already has', async function() {
            const manifest = '[workspace]\nname = "Toml Env"\n\n[dependencies]\npython = "3.12.*"\n';
            const wsDir = path.join(rootDir, 'Toml-Env');
            fs.mkdirSync(wsDir, { recursive: true });
            fs.writeFileSync(path.join(wsDir, 'pixi.toml'), manifest);
            fs.writeFileSync(ProjectManager.getWorkspaceMetaPath(wsDir), JSON.stringify({ id: 'node-toml', name: 'Toml Env' }));

            RED = createMockRED({});
            workspaceNodeModule(RED);

            const response = await callRoute(ROUTE, { nodeId: 'node-toml', name: 'Toml Env' });

            expect(response.statusCode).to.equal(200);
            expect(response.body).to.deep.equal({ source: 'workspace', manifest: manifest });
        });

        it('should return a starter manifest when the workspace does not exist yet', async function() {
            RED = createMockRED({});
            workspaceNodeModule(RED);

            const response = await callRoute(ROUTE, { nodeId: 'never-deployed', name: 'Fresh Env', dependencies: 'numpy>=2.0' });

            expect(response.statusCode).to.equal(200);
            expect(response.body.source).to.equal('template');
            expect(response.body.manifest).to.contain('[workspace]');
            expect(response.body.manifest).to.contain('numpy = ">=2.0"');
            expect(response.body.manifest).to.contain('python = "*"');
        });
    });

    describe('worker mode', function() {
        async function makeReadyNode(config) {
            stubCreateProject([]);
            stubWorkerStart();
            RED = createMockRED({});
            workspaceNodeModule(RED);
            const node = new constructors['pixi-workspace'](Object.assign({
                id: 'node-mode',
                name: 'Mode Env',
                dependencies: 'python=3.13',
                environment: 'default'
            }, config));
            await settle(node);
            return node;
        }

        it('should default to auto and pass it to the worker manager', async function() {
            const node = await makeReadyNode({});
            expect(node.workerStatus).to.equal('ready');
            expect(node.workerMode).to.equal('auto');
            expect(node.workerManager.options.workerMode).to.equal('auto');

            const meta = ProjectManager.readWorkspaceMeta(node.projectDir);
            expect(meta.workerMode).to.equal('auto');
        });

        it('should accept an explicit mode, pass it to the worker manager and record it in the metadata', async function() {
            const node = await makeReadyNode({ workerMode: 'sequential' });
            expect(node.workerMode).to.equal('sequential');
            expect(node.workerManager.options.workerMode).to.equal('sequential');

            const meta = ProjectManager.readWorkspaceMeta(node.projectDir);
            expect(meta.workerMode).to.equal('sequential');
        });

        it('should fall back to auto for an unknown mode', async function() {
            const node = await makeReadyNode({ workerMode: 'bogus' });
            expect(node.workerMode).to.equal('auto');
            expect(node.workerManager.options.workerMode).to.equal('auto');
        });

        it('should restore the worker mode when reconciling a workspace into the flow file', function() {
            const wsDir = path.join(rootDir, 'mode-env');
            fs.mkdirSync(wsDir, { recursive: true });
            fs.writeFileSync(path.join(wsDir, 'pixi.toml'), '[project]\n');
            fs.writeFileSync(ProjectManager.getWorkspaceMetaPath(wsDir), JSON.stringify({
                id: 'node-mode-old',
                name: 'mode-env',
                dependencies: ['python=3.13'],
                workerMode: 'processes'
            }));

            const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nr-userdir-'));
            const flowsPath = path.join(userDir, 'test-flows.json');
            fs.writeFileSync(flowsPath, JSON.stringify([{ id: 'tab-1', type: 'tab', label: 'Flow 1' }]));

            try {
                RED = createMockRED({ userDir, flowFile: 'test-flows.json' });
                workspaceNodeModule(RED);

                const flows = JSON.parse(fs.readFileSync(flowsPath, 'utf8'));
                const nodes = flows.filter(n => n.type === 'pixi-workspace');
                expect(nodes).to.have.lengthOf(1);
                expect(nodes[0].workerMode).to.equal('processes');
            } finally {
                fs.rmSync(userDir, { recursive: true, force: true });
            }
        });

        it('should default the restored worker mode to auto when the metadata has none', function() {
            const wsDir = path.join(rootDir, 'nomode-env');
            fs.mkdirSync(wsDir, { recursive: true });
            fs.writeFileSync(path.join(wsDir, 'pixi.toml'), '[project]\n');
            fs.writeFileSync(ProjectManager.getWorkspaceMetaPath(wsDir), JSON.stringify({
                id: 'node-nomode-old',
                name: 'nomode-env',
                dependencies: ['python=3.13']
            }));

            const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nr-userdir-'));
            const flowsPath = path.join(userDir, 'test-flows.json');
            fs.writeFileSync(flowsPath, JSON.stringify([]));

            try {
                RED = createMockRED({ userDir, flowFile: 'test-flows.json' });
                workspaceNodeModule(RED);

                const flows = JSON.parse(fs.readFileSync(flowsPath, 'utf8'));
                const nodes = flows.filter(n => n.type === 'pixi-workspace');
                expect(nodes).to.have.lengthOf(1);
                expect(nodes[0].workerMode).to.equal('auto');
            } finally {
                fs.rmSync(userDir, { recursive: true, force: true });
            }
        });
    });

    describe('startup reconciliation', function() {
        it('should represent each on-disk workspace exactly once as a config node in the flow file', function() {
            // A workspace that exists on disk (created before a host restart),
            // with its metadata file, but missing from the flow file
            const wsDir = path.join(rootDir, 'restored-env');
            fs.mkdirSync(wsDir, { recursive: true });
            fs.writeFileSync(path.join(wsDir, 'pixi.toml'), '[project]\n');
            fs.writeFileSync(ProjectManager.getWorkspaceMetaPath(wsDir), JSON.stringify({
                id: 'node-old',
                name: 'restored-env',
                dependencies: ['numpy']
            }));

            const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nr-userdir-'));
            const flowsPath = path.join(userDir, 'test-flows.json');
            fs.writeFileSync(flowsPath, JSON.stringify([{ id: 'tab-1', type: 'tab', label: 'Flow 1' }]));

            try {
                RED = createMockRED({ userDir, flowFile: 'test-flows.json' });
                // loading the node module is what triggers the reconciliation
                workspaceNodeModule(RED);

                let flows = JSON.parse(fs.readFileSync(flowsPath, 'utf8'));
                let nodes = flows.filter(n => n.type === 'pixi-workspace');
                expect(nodes).to.have.lengthOf(1);
                expect(nodes[0].id).to.equal('node-old');
                expect(nodes[0].name).to.equal('restored-env');
                expect(nodes[0].dependencies).to.equal('numpy');

                // loading again must not duplicate the config node
                workspaceNodeModule(RED);
                flows = JSON.parse(fs.readFileSync(flowsPath, 'utf8'));
                nodes = flows.filter(n => n.type === 'pixi-workspace');
                expect(nodes).to.have.lengthOf(1);
            } finally {
                fs.rmSync(userDir, { recursive: true, force: true });
            }
        });

        it('should leave the flow file alone when every workspace is already represented', function() {
            const wsDir = path.join(rootDir, 'my-env');
            fs.mkdirSync(wsDir, { recursive: true });
            fs.writeFileSync(path.join(wsDir, 'pixi.toml'), '[project]\n');
            fs.writeFileSync(ProjectManager.getWorkspaceMetaPath(wsDir), JSON.stringify({
                id: 'node-1',
                name: 'my-env',
                dependencies: ['numpy']
            }));

            const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nr-userdir-'));
            const flowsPath = path.join(userDir, 'test-flows.json');
            const original = [
                { id: 'tab-1', type: 'tab', label: 'Flow 1' },
                { id: 'node-1', type: 'pixi-workspace', name: 'my-env', dependencies: 'numpy' }
            ];
            fs.writeFileSync(flowsPath, JSON.stringify(original));

            try {
                RED = createMockRED({ userDir, flowFile: 'test-flows.json' });
                workspaceNodeModule(RED);

                const flows = JSON.parse(fs.readFileSync(flowsPath, 'utf8'));
                expect(flows).to.deep.equal(original);
            } finally {
                fs.rmSync(userDir, { recursive: true, force: true });
            }
        });
    });

    describe('cleanup', function() {
        function makeNode(id, name) {
            RED = createMockRED({});
            workspaceNodeModule(RED);
            return new constructors['pixi-workspace']({
                id: id,
                name: name,
                dependencies: 'numpy',
                environment: 'default'
            });
        }

        it('should call done callback on cleanup and keep the workspace on redeploy (removed=false)', async function() {
            stubCreateProject([]);
            stubWorkerStart();
            const node = makeNode('node-cleanup', 'Cleanup Env');
            await settle(node);
            const dir = node.projectDir;
            expect(fs.existsSync(dir)).to.be.true;

            await new Promise(function(resolve) {
                node.cleanup(false, resolve);
            });
            expect(node.workerStatus).to.equal('stopped');
            // redeploy keeps the environment folder
            expect(fs.existsSync(dir)).to.be.true;
        });

        it('should delete the workspace folder when the node is removed (removed=true)', async function() {
            stubCreateProject([]);
            stubWorkerStart();
            const node = makeNode('node-delete', 'Delete Env');
            await settle(node);
            const dir = node.projectDir;
            expect(fs.existsSync(dir)).to.be.true;

            await new Promise(function(resolve) {
                node.cleanup(true, resolve);
            });
            expect(node.workerStatus).to.equal('stopped');
            // definitive removal: the environment folder is gone, so startup
            // reconciliation will not recreate the config node
            expect(fs.existsSync(dir)).to.be.false;
        });

        it('should keep the folder when another config node owns the workspace', async function() {
            stubCreateProject([]);
            stubWorkerStart();
            const node = makeNode('node-notowner', 'Shared Env');
            await settle(node);
            const dir = node.projectDir;
            // the workspace metadata belongs to a different node id
            fs.writeFileSync(ProjectManager.getWorkspaceMetaPath(dir),
                JSON.stringify({ id: 'some-other-node', name: 'Shared Env', dependencies: ['numpy'] }));

            await new Promise(function(resolve) {
                node.cleanup(true, resolve);
            });
            expect(fs.existsSync(dir)).to.be.true;
        });

        it('should delete the workspace if the node is removed while it is still being created', async function() {
            this.timeout(10000);
            let resolveCreate;
            ProjectManager.createProject = function() {
                return new Promise(function(resolve) { resolveCreate = resolve; });
            };
            stubWorkerStart();
            const node = makeNode('node-race', 'Race Env');

            // user deletes the node while createProject is still in flight
            await new Promise(function(resolve) {
                node.cleanup(true, resolve);
            });
            expect(node.removed).to.be.true;

            // the workspace creation completes afterwards
            const dir = path.join(rootDir, 'Race-Env');
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(path.join(dir, 'pixi.toml'), '[project]\n');
            resolveCreate(dir);

            const gone = await (async function() {
                const deadline = Date.now() + 8000;
                while (fs.existsSync(dir) && Date.now() < deadline) {
                    await new Promise(resolve => setTimeout(resolve, 25));
                }
                return !fs.existsSync(dir);
            })();
            expect(gone).to.be.true;
            expect(node.projectDir).to.be.null;
        });
    });
});
