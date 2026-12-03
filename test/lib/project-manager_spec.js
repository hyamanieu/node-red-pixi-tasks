// Test suite for lib/project-manager.js

const ProjectManager = require('../../lib/project-manager');
const chai = require('chai');
const expect = chai.expect;
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFileSync } = require('child_process');

// Integration tests drive the real pixi CLI; skip them when it is unavailable
let pixiAvailable = false;
try {
    execFileSync(ProjectManager.getPixiPath(), ['--version'], { stdio: 'ignore' });
    pixiAvailable = true;
} catch (err) {
    pixiAvailable = false;
}

describe('ProjectManager', function() {
    let rootDir;
    let savedEnvDir;

    beforeEach(function() {
        // Give each test its own pixi root so workspaces are isolated
        rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-manager-test-'));
        savedEnvDir = process.env.NODE_RED_PIXI_ENV_DIR;
        process.env.NODE_RED_PIXI_ENV_DIR = rootDir;
    });

    afterEach(function() {
        if (savedEnvDir === undefined) {
            delete process.env.NODE_RED_PIXI_ENV_DIR;
        } else {
            process.env.NODE_RED_PIXI_ENV_DIR = savedEnvDir;
        }
        fs.rmSync(rootDir, { recursive: true, force: true });
    });

    describe('pixi root directory', function() {
        it('should use NODE_RED_PIXI_ENV_DIR when set', function() {
            expect(ProjectManager.getPixiRootDir()).to.equal(rootDir);
        });

        it('should default to a persistent folder in the home dir when unset', function() {
            delete process.env.NODE_RED_PIXI_ENV_DIR;
            expect(ProjectManager.getPixiRootDir())
                .to.equal(path.join(os.homedir(), '.node-red-pixi', 'workspaces'));
        });
    });

    describe('workspace naming', function() {
        it('should name a workspace folder after the name given by the user', function() {
            expect(ProjectManager.getWorkspaceName('env-1', ['numpy']))
                .to.equal('env-1');
        });

        it('should map the same environment to the same workspace name', function() {
            expect(ProjectManager.getWorkspaceName('env-1', ['numpy']))
                .to.equal(ProjectManager.getWorkspaceName('env-1', ['numpy', 'pandas']));
        });

        it('should map different environments to different workspace names', function() {
            expect(ProjectManager.getWorkspaceName('env-1'))
                .to.not.equal(ProjectManager.getWorkspaceName('env-2'));
        });

        it('should sanitize characters that are unsafe in a folder name', function() {
            expect(ProjectManager.getWorkspaceName('a/b c'))
                .to.equal('a-b-c');
        });

        it('should fall back to a dependency hash without a usable name', function() {
            expect(ProjectManager.getWorkspaceName('', ['numpy']))
                .to.match(/^node-red-pixi-workspace-[0-9a-f]{16}$/);
        });

        it('should fall back to a dependency hash for names that are unsafe as folder names', function() {
            expect(ProjectManager.getWorkspaceName('..', ['numpy']))
                .to.match(/^node-red-pixi-workspace-[0-9a-f]{16}$/);
            expect(ProjectManager.getWorkspaceName('.', ['numpy']))
                .to.match(/^node-red-pixi-workspace-[0-9a-f]{16}$/);
            expect(ProjectManager.getWorkspaceName('.hidden', ['numpy']))
                .to.match(/^node-red-pixi-workspace-[0-9a-f]{16}$/);
        });
    });

    describe('createProject reuse', function() {
        it('should reuse an existing workspace without invoking pixi when no dependencies are given', async function() {
            const workspaceDir = path.join(rootDir, ProjectManager.getWorkspaceName('env-1'));
            fs.mkdirSync(workspaceDir);
            fs.writeFileSync(path.join(workspaceDir, 'pixi.toml'), '[project]\n');

            // pixi is never invoked here, so this passes without pixi installed
            const projectDir = await ProjectManager.createProject('env-1', []);

            expect(projectDir).to.equal(workspaceDir);
            expect(fs.readFileSync(path.join(workspaceDir, 'pixi.toml'), 'utf8'))
                .to.equal('[project]\n');
        });
    });

    describe('createProject from a TOML manifest', function() {
        // Never invoke the real pixi CLI here: record what would run instead
        let originalRunPixi;
        let pixiCalls;

        const MANIFEST = [
            '[workspace]',
            'name = "toml-env"',
            'channels = ["conda-forge"]',
            'platforms = ["linux-64"]',
            '',
            '[dependencies]',
            'python = "3.12.*"',
            'numpy = ">=2.0"',
            ''
        ].join('\n');

        beforeEach(function() {
            originalRunPixi = ProjectManager.runPixi;
            pixiCalls = [];
            ProjectManager.runPixi = async function(args, cwd) {
                pixiCalls.push({ args: args, cwd: cwd });
            };
        });

        afterEach(function() {
            ProjectManager.runPixi = originalRunPixi;
        });

        it('should write the manifest and install it, without running pixi add', async function() {
            const projectDir = await ProjectManager.createProject('toml-env', [], { manifest: MANIFEST });

            expect(projectDir).to.equal(path.join(rootDir, 'toml-env'));
            expect(fs.readFileSync(path.join(projectDir, 'pixi.toml'), 'utf8')).to.equal(MANIFEST);
            // one install of the manifest, no init and no add: both would
            // rewrite the manifest the user is editing
            expect(pixiCalls.map(c => c.args)).to.deep.equal([['install']]);
            expect(pixiCalls[0].cwd).to.equal(projectDir);
        });

        it('should overwrite a manifest the workspace already had', async function() {
            const projectDir = path.join(rootDir, 'toml-env');
            fs.mkdirSync(projectDir, { recursive: true });
            fs.writeFileSync(path.join(projectDir, 'pixi.toml'), '[project]\nname = "generated"\n');

            await ProjectManager.createProject('toml-env', [], { manifest: MANIFEST });

            expect(fs.readFileSync(path.join(projectDir, 'pixi.toml'), 'utf8')).to.equal(MANIFEST);
        });

        it('should install again without rewriting a manifest that did not change', async function() {
            await ProjectManager.createProject('toml-env', [], { manifest: MANIFEST });
            const manifestPath = path.join(rootDir, 'toml-env', 'pixi.toml');
            const firstWrite = fs.statSync(manifestPath).mtimeMs;

            await ProjectManager.createProject('toml-env', [], { manifest: MANIFEST });

            expect(fs.statSync(manifestPath).mtimeMs).to.equal(firstWrite);
            // the install still runs, so a lost lockfile is regenerated
            expect(pixiCalls.map(c => c.args[0])).to.deep.equal(['install', 'install']);
        });

        it('should keep the plain dependency list path when no manifest is given', async function() {
            // the simple mode is unchanged: pixi init creates the workspace,
            // pixi add records the dependencies
            await ProjectManager.createProject('simple-env', ['numpy']);

            expect(pixiCalls.map(c => c.args)).to.deep.equal([['init', 'simple-env'], ['add', 'numpy']]);
        });

        it('should remove a half-built workspace when installing a new manifest fails', async function() {
            ProjectManager.runPixi = async function() {
                throw new Error('pixi install exited with code 1: invalid manifest');
            };

            let rejected = null;
            try {
                await ProjectManager.createProject('bad-toml', [], { manifest: MANIFEST });
            } catch (err) {
                rejected = err;
            }

            expect(rejected).to.not.be.null;
            expect(rejected.message).to.match(/pixi install/);
            expect(fs.readdirSync(rootDir)).to.have.lengthOf(0);
        });

        it('should keep an existing workspace when installing its new manifest fails', async function() {
            const projectDir = path.join(rootDir, 'toml-env');
            fs.mkdirSync(projectDir, { recursive: true });
            fs.writeFileSync(path.join(projectDir, 'pixi.toml'), MANIFEST);
            ProjectManager.runPixi = async function() {
                throw new Error('pixi install exited with code 1: invalid manifest');
            };

            let rejected = null;
            try {
                await ProjectManager.createProject('toml-env', [], { manifest: MANIFEST });
            } catch (err) {
                rejected = err;
            }

            // the failure is reported to the node, and the manifest the user
            // saved stays on disk so the error is not silently undone
            expect(rejected).to.not.be.null;
            expect(fs.existsSync(projectDir)).to.be.true;
            expect(fs.readFileSync(path.join(projectDir, 'pixi.toml'), 'utf8')).to.equal(MANIFEST);
        });

        it('should normalise line endings before writing the manifest', async function() {
            const projectDir = await ProjectManager.createProject('toml-env', [], {
                manifest: MANIFEST.replace(/\n/g, '\r\n')
            });

            expect(fs.readFileSync(path.join(projectDir, 'pixi.toml'), 'utf8')).to.equal(MANIFEST);
        });
    });

    describe('manifest helpers', function() {
        it('should read the manifest of a workspace, whichever format it uses', function() {
            const tomlDir = path.join(rootDir, 'with-pixi-toml');
            fs.mkdirSync(tomlDir, { recursive: true });
            fs.writeFileSync(path.join(tomlDir, 'pixi.toml'), '[workspace]\n');

            const pyprojectDir = path.join(rootDir, 'with-pyproject');
            fs.mkdirSync(pyprojectDir, { recursive: true });
            fs.writeFileSync(path.join(pyprojectDir, 'pyproject.toml'), '[project]\n');

            const emptyDir = path.join(rootDir, 'no-manifest');
            fs.mkdirSync(emptyDir, { recursive: true });

            expect(ProjectManager.getManifestPath(tomlDir)).to.equal(path.join(tomlDir, 'pixi.toml'));
            expect(ProjectManager.readManifest(tomlDir)).to.equal('[workspace]\n');
            expect(ProjectManager.readManifest(pyprojectDir)).to.equal('[project]\n');
            expect(ProjectManager.getManifestPath(emptyDir)).to.be.null;
            expect(ProjectManager.readManifest(emptyDir)).to.be.null;
            expect(ProjectManager.readManifest(null)).to.be.null;
        });

        it('should render a starter manifest from the dependency list', function() {
            const manifest = ProjectManager.renderManifest('My Env', ['python=3.12', 'numpy>=2.0,<3', 'pandas']);

            expect(manifest).to.contain('[workspace]');
            expect(manifest).to.contain('name = "My Env"');
            expect(manifest).to.contain('channels = ["conda-forge"]');
            expect(manifest).to.contain(`platforms = ["${ProjectManager.getHostPlatform()}"]`);
            expect(manifest).to.contain('[dependencies]');
            expect(manifest).to.contain('python = "3.12"');
            expect(manifest).to.contain('numpy = ">=2.0,<3"');
            expect(manifest).to.contain('pandas = "*"');
        });

        it('should add python to a starter manifest that has no interpreter', function() {
            // the worker runs inside this environment, so it needs an interpreter
            expect(ProjectManager.renderManifest('env', ['numpy'])).to.contain('python = "*"');
            expect(ProjectManager.renderManifest('env', [])).to.contain('python = "*"');
            // ... unless the list already pins one
            expect(ProjectManager.renderManifest('env', ['python-freethreading=3.15']))
                .to.contain('python-freethreading = "3.15"');
            expect(ProjectManager.renderManifest('env', ['python-freethreading=3.15']))
                .to.not.contain('python = "*"');
        });

        it('should find the workspace folder of a config node by id, then by name', function() {
            const wsDir = path.join(rootDir, 'found-env');
            fs.mkdirSync(wsDir, { recursive: true });
            fs.writeFileSync(path.join(wsDir, 'pixi.toml'), '[workspace]\n');
            fs.writeFileSync(ProjectManager.getWorkspaceMetaPath(wsDir), JSON.stringify({ id: 'node-7', name: 'found-env' }));

            // ownership metadata wins, even when the node was renamed in the editor
            expect(ProjectManager.findWorkspaceDirFor({ nodeId: 'node-7', name: 'renamed', dependencies: [] }))
                .to.equal(wsDir);
            // a node that was never deployed is matched by the folder name
            expect(ProjectManager.findWorkspaceDirFor({ nodeId: 'never-deployed', name: 'found-env', dependencies: [] }))
                .to.equal(wsDir);
            // nothing on disk yet
            expect(ProjectManager.findWorkspaceDirFor({ name: 'brand-new', dependencies: ['numpy'] }))
                .to.be.null;
        });
    });

    describe('createProject rename (config node renamed)', function() {
        // Never invoke the real pixi CLI in these tests
        let originalRunPixi;
        beforeEach(function() {
            originalRunPixi = ProjectManager.runPixi;
            ProjectManager.runPixi = async function() {};
        });
        afterEach(function() {
            ProjectManager.runPixi = originalRunPixi;
        });

        function makeWorkspace(name, meta) {
            const dir = path.join(rootDir, name);
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(path.join(dir, 'pixi.toml'), '[project]\n');
            if (meta) {
                fs.writeFileSync(ProjectManager.getWorkspaceMetaPath(dir), JSON.stringify(meta));
            }
            return dir;
        }

        it('should rename the existing workspace folder when the node name changes', async function() {
            const oldDir = makeWorkspace('old-name', { id: 'node-1', name: 'old-name', dependencies: [] });

            const projectDir = await ProjectManager.createProject('new-name', [], { nodeId: 'node-1' });

            expect(projectDir).to.equal(path.join(rootDir, 'new-name'));
            expect(fs.existsSync(oldDir)).to.be.false;
            // the manifest and the metadata travel with the folder
            expect(ProjectManager.hasManifest(projectDir)).to.be.true;
            expect(ProjectManager.readWorkspaceMeta(projectDir).id).to.equal('node-1');
        });

        it('should rename a legacy node-id-named folder too', async function() {
            const legacy = makeWorkspace('node-red-pixi-workspace-node-9', null);

            const projectDir = await ProjectManager.createProject('renamed', [], { nodeId: 'node-9' });

            expect(projectDir).to.equal(path.join(rootDir, 'renamed'));
            expect(fs.existsSync(legacy)).to.be.false;
            expect(ProjectManager.hasManifest(projectDir)).to.be.true;
        });

        it('should rename the hash-named folder when the deps of an unnamed environment change', async function() {
            const depsV1 = ['python=3.13'];
            const oldDir = makeWorkspace(ProjectManager.getWorkspaceName('', depsV1), { id: 'node-1', name: '' });

            const depsV2 = ['python=3.13', 'numpy'];
            const projectDir = await ProjectManager.createProject('', depsV2, { nodeId: 'node-1' });

            expect(projectDir).to.equal(path.join(rootDir, ProjectManager.getWorkspaceName('', depsV2)));
            expect(fs.existsSync(oldDir)).to.be.false;
            expect(ProjectManager.hasManifest(projectDir)).to.be.true;
        });

        it('should leave everything alone when the name did not change', async function() {
            const dir = makeWorkspace('same-name', { id: 'node-1', name: 'same-name' });

            const projectDir = await ProjectManager.createProject('same-name', [], { nodeId: 'node-1' });

            expect(projectDir).to.equal(dir);
            expect(fs.existsSync(dir)).to.be.true;
            expect(fs.readdirSync(rootDir)).to.deep.equal(['same-name']);
        });

        it('should not touch any folder when no nodeId is given', async function() {
            const oldDir = makeWorkspace('old-name', { id: 'node-1', name: 'old-name' });
            makeWorkspace('new-name', null); // pre-existing, so pixi init is not needed

            const projectDir = await ProjectManager.createProject('new-name', []);

            expect(projectDir).to.equal(path.join(rootDir, 'new-name'));
            expect(fs.existsSync(oldDir)).to.be.true;
        });

        it('should remove the old folder instead of clobbering when the new folder already exists', async function() {
            const oldDir = makeWorkspace('old-name', { id: 'node-1', name: 'old-name' });
            const newDir = makeWorkspace('new-name', { id: 'node-2', name: 'new-name' });

            const projectDir = await ProjectManager.createProject('new-name', [], { nodeId: 'node-1' });

            expect(projectDir).to.equal(newDir);
            expect(fs.existsSync(oldDir)).to.be.false;
            expect(fs.existsSync(newDir)).to.be.true;
            // the other node's metadata is untouched
            expect(ProjectManager.readWorkspaceMeta(newDir).id).to.equal('node-2');
        });

        it('should not resurrect the old folder as a config node after the rename', async function() {
            makeWorkspace('old-name', { id: 'node-1', name: 'old-name', dependencies: ['numpy'] });
            await ProjectManager.createProject('new-name', [], { nodeId: 'node-1' });

            // startup reconciliation: the renamed folder is represented exactly
            // once, by the node that owns it
            const flows = [{ id: 'node-1', type: 'pixi-workspace', name: 'new-name', dependencies: 'numpy' }];
            const result = ProjectManager.reconcileFlows(flows, ProjectManager.listWorkspaces());

            expect(result.filter(n => n.type === 'pixi-workspace')).to.have.lengthOf(1);
            expect(result.find(n => n.type === 'pixi-workspace').id).to.equal('node-1');
        });
    });

    describe('workspace metadata', function() {
        it('should round-trip workspace metadata inside the workspace folder', async function() {
            const workspaceDir = path.join(rootDir, 'my-env');
            fs.mkdirSync(workspaceDir, { recursive: true });

            await ProjectManager.saveWorkspaceMeta(workspaceDir, {
                id: 'abc123',
                name: 'my-env',
                dependencies: ['numpy'],
                environment: 'default',
                startupTimeout: 120000
            });

            const meta = ProjectManager.readWorkspaceMeta(workspaceDir);
            expect(meta.id).to.equal('abc123');
            expect(meta.name).to.equal('my-env');
            expect(meta.dependencies).to.deep.equal(['numpy']);
            expect(meta.environment).to.equal('default');
            expect(meta.updatedAt).to.be.a('string');
        });

        it('should return null for a missing or malformed metadata file', function() {
            const workspaceDir = path.join(rootDir, 'no-meta');
            fs.mkdirSync(workspaceDir, { recursive: true });
            expect(ProjectManager.readWorkspaceMeta(workspaceDir)).to.be.null;

            fs.writeFileSync(ProjectManager.getWorkspaceMetaPath(workspaceDir), 'not json{');
            expect(ProjectManager.readWorkspaceMeta(workspaceDir)).to.be.null;
        });
    });

    describe('source files', function() {
        let workspaceDir;

        beforeEach(function() {
            workspaceDir = path.join(rootDir, 'src-env');
            fs.mkdirSync(workspaceDir, { recursive: true });
            fs.writeFileSync(path.join(workspaceDir, 'pixi.toml'), '[workspace]\nname = "src-env"\n');
        });

        it('should write a file into src and report it as created', async function() {
            const status = await ProjectManager.writeSourceFile(workspaceDir, 'main.rs', 'fn main() {}\n');

            expect(status).to.equal('created');
            expect(fs.readFileSync(path.join(workspaceDir, 'src', 'main.rs'), 'utf8')).to.equal('fn main() {}\n');
        });

        it('should report a rewritten file as modified and an identical one as unchanged', async function() {
            await ProjectManager.writeSourceFile(workspaceDir, 'main.py', 'v1');
            expect(await ProjectManager.writeSourceFile(workspaceDir, 'main.py', 'v2')).to.equal('modified');

            const target = path.join(workspaceDir, 'src', 'main.py');
            const firstWrite = fs.statSync(target).mtimeMs;
            await new Promise(resolve => setTimeout(resolve, 20));

            expect(await ProjectManager.writeSourceFile(workspaceDir, 'main.py', 'v2')).to.equal('unchanged');
            // an untouched mtime is what keeps a build behind this incremental
            expect(fs.statSync(target).mtimeMs).to.equal(firstWrite);
        });

        it('should write a Buffer byte for byte', async function() {
            await ProjectManager.writeSourceFile(workspaceDir, 'blob.bin', Buffer.from([0x00, 0xff]));

            expect(fs.readFileSync(path.join(workspaceDir, 'src', 'blob.bin'))).to.deep.equal(Buffer.from([0x00, 0xff]));
        });

        it('should keep src flat by refusing every name that is a path', async function() {
            for (const unsafe of ['sub/main.rs', '../main.rs', '/etc/passwd', '..', '.', '']) {
                expect(ProjectManager.resolveSourceFile(workspaceDir, unsafe), unsafe).to.be.null;

                let error = null;
                try {
                    await ProjectManager.writeSourceFile(workspaceDir, unsafe, 'x');
                } catch (err) {
                    error = err;
                }
                expect(error, unsafe).to.be.an('error');
                expect(error.message).to.contain('plain file names');
            }
            expect(fs.existsSync(path.join(workspaceDir, 'src', 'main.rs'))).to.be.false;
        });

        it('should delete a file, and say whether there was one', async function() {
            await ProjectManager.writeSourceFile(workspaceDir, 'old.rs', 'x');

            expect(await ProjectManager.deleteSourceFile(workspaceDir, 'old.rs')).to.be.true;
            expect(await ProjectManager.deleteSourceFile(workspaceDir, 'old.rs')).to.be.false;
            expect(fs.existsSync(path.join(workspaceDir, 'src', 'old.rs'))).to.be.false;
        });

        it('should list src sorted by name, without directories', async function() {
            await ProjectManager.writeSourceFile(workspaceDir, 'b.py', 'b');
            await ProjectManager.writeSourceFile(workspaceDir, 'a.py', 'a');
            fs.mkdirSync(path.join(workspaceDir, 'src', 'pkg'));

            const files = await ProjectManager.listSourceFiles(workspaceDir);

            expect(files.map(file => file.filename)).to.deep.equal(['a.py', 'b.py']);
            expect(files[0].modified).to.match(/^\d{4}-\d{2}-\d{2}T/);
            // birth time is not recorded by every filesystem: null, not a lie
            expect(files[0].created === null || /^\d{4}-\d{2}-\d{2}T/.test(files[0].created)).to.be.true;
        });

        it('should list nothing when src does not exist yet', async function() {
            expect(await ProjectManager.listSourceFiles(workspaceDir)).to.deep.equal([]);
        });
    });

    describe('listWorkspaces', function() {
        it('should list every workspace folder with a manifest, sorted by name', function() {
            const wsA = path.join(rootDir, 'ws-a');
            const wsB = path.join(rootDir, 'ws-b');
            fs.mkdirSync(wsA, { recursive: true });
            fs.writeFileSync(path.join(wsA, 'pixi.toml'), '[project]\n');
            fs.mkdirSync(wsB, { recursive: true });
            fs.writeFileSync(path.join(wsB, 'pyproject.toml'), '[project]\n');
            // not a workspace: no manifest, a plain file, a hidden folder
            fs.mkdirSync(path.join(rootDir, 'not-a-workspace'), { recursive: true });
            fs.writeFileSync(path.join(rootDir, 'a-file.txt'), 'x');
            fs.mkdirSync(path.join(rootDir, '.hidden'), { recursive: true });
            fs.writeFileSync(path.join(rootDir, '.hidden', 'pixi.toml'), '[project]\n');

            const workspaces = ProjectManager.listWorkspaces();

            expect(workspaces.map(w => w.name)).to.deep.equal(['ws-a', 'ws-b']);
            expect(workspaces[0].dir).to.equal(wsA);
            expect(workspaces[0].meta).to.be.null;
        });

        it('should read the metadata of each listed workspace', function() {
            const ws = path.join(rootDir, 'ws-meta');
            fs.mkdirSync(ws, { recursive: true });
            fs.writeFileSync(path.join(ws, 'pixi.toml'), '[project]\n');
            fs.writeFileSync(ProjectManager.getWorkspaceMetaPath(ws),
                JSON.stringify({ id: 'node-1', name: 'ws-meta', dependencies: ['numpy'] }));

            const workspaces = ProjectManager.listWorkspaces();
            expect(workspaces).to.have.lengthOf(1);
            expect(workspaces[0].meta.id).to.equal('node-1');
        });

        it('should return an empty list when the pixi root does not exist', function() {
            expect(ProjectManager.listWorkspaces()).to.deep.equal([]);
        });
    });

    describe('parseDependenciesFromManifest', function() {
        it('should recover dependency specs from the pixi manifest', function() {
            const ws = path.join(rootDir, 'ws-deps');
            fs.mkdirSync(ws, { recursive: true });
            fs.writeFileSync(path.join(ws, 'pixi.toml'), [
                '[project]',
                'name = "ws-deps"',
                '',
                '[dependencies]',
                'python = "3.12.*"',
                'numpy = ">=2.0,<3"',
                'pandas = { version = ">=2.0", channel = "conda-forge" }',
                '',
                '[feature.cuda.dependencies]',
                'ignored = "1.0"',
                ''
            ].join('\n'));

            expect(ProjectManager.parseDependenciesFromManifest(ws))
                .to.deep.equal(['python=3.12.*', 'numpy>=2.0,<3', 'pandas>=2.0']);
        });

        it('should return an empty list without a pixi.toml', function() {
            const ws = path.join(rootDir, 'ws-nodeps');
            fs.mkdirSync(ws, { recursive: true });
            expect(ProjectManager.parseDependenciesFromManifest(ws)).to.deep.equal([]);
        });
    });

    describe('reconcileFlows', function() {
        function makeWorkspace(name, meta, manifest) {
            const dir = path.join(rootDir, name);
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(path.join(dir, 'pixi.toml'), manifest || '[project]\n');
            if (meta) {
                fs.writeFileSync(ProjectManager.getWorkspaceMetaPath(dir), JSON.stringify(meta));
            }
            return { name, dir, meta: meta || null };
        }

        it('should add exactly one config node for a workspace missing from the flows', function() {
            const ws = makeWorkspace('my-env', { id: 'node-1', name: 'my-env', dependencies: ['python=3.12', 'numpy'], environment: 'default' });
            const flows = [{ id: 'tab-1', type: 'tab', label: 'Flow 1' }];

            const result = ProjectManager.reconcileFlows(flows, [ws]);

            expect(result).to.have.lengthOf(2);
            const added = result.find(n => n.type === 'pixi-workspace');
            expect(added.id).to.equal('node-1');
            expect(added.name).to.equal('my-env');
            expect(added.dependencies).to.equal('python=3.12\nnumpy');
            expect(added.environment).to.equal('default');
            expect(added).to.not.have.property('z');
            // the original flows array is untouched
            expect(flows).to.have.lengthOf(1);
        });

        it('should not add a second config node when the workspace is already represented', function() {
            const ws = makeWorkspace('my-env', { id: 'node-1', name: 'my-env', dependencies: ['numpy'] });
            const flows = [
                { id: 'tab-1', type: 'tab' },
                { id: 'node-1', type: 'pixi-workspace', name: 'my-env', dependencies: 'numpy' }
            ];

            const result = ProjectManager.reconcileFlows(flows, [ws]);

            expect(result.filter(n => n.type === 'pixi-workspace')).to.have.lengthOf(1);
        });

        it('should match an existing node by the folder name derived from its name', function() {
            const ws = makeWorkspace('py312', null);
            const flows = [
                { id: 'some-other-id', type: 'pixi-workspace', name: 'py312', dependencies: 'python=3.12' }
            ];

            const result = ProjectManager.reconcileFlows(flows, [ws]);

            expect(result).to.have.lengthOf(1);
            expect(result[0].id).to.equal('some-other-id');
        });

        it('should match a legacy node-red-pixi-workspace-<id> folder by node id', function() {
            const ws = makeWorkspace('node-red-pixi-workspace-legacy1', null);
            const flows = [
                { id: 'legacy1', type: 'pixi-workspace', name: 'old name', dependencies: 'numpy' }
            ];

            const result = ProjectManager.reconcileFlows(flows, [ws]);

            expect(result).to.have.lengthOf(1);
        });

        it('should keep exactly one node when duplicates map to the same workspace', function() {
            const ws = makeWorkspace('my-env', { id: 'node-1', name: 'my-env', dependencies: ['numpy'] });
            const flows = [
                { id: 'node-2', type: 'pixi-workspace', name: 'my-env', dependencies: 'numpy' },
                { id: 'node-1', type: 'pixi-workspace', name: 'my-env', dependencies: 'numpy' }
            ];

            const result = ProjectManager.reconcileFlows(flows, [ws]);
            const nodes = result.filter(n => n.type === 'pixi-workspace');

            expect(nodes).to.have.lengthOf(1);
            expect(nodes[0].id).to.equal('node-1');
        });

        it('should restore a legacy workspace without metadata using its folder name and manifest deps', function() {
            const ws = makeWorkspace('node-red-pixi-workspace-abcdef0123456789', null,
                '[project]\n\n[dependencies]\npython = "3.12.*"\nnumpy = ">=2.0"\n');
            const flows = [{ id: 'tab-1', type: 'tab' }];

            const result = ProjectManager.reconcileFlows(flows, [ws]);
            const added = result.find(n => n.type === 'pixi-workspace');

            expect(added.name).to.equal('node-red-pixi-workspace-abcdef0123456789');
            expect(added.dependencies).to.equal('python=3.12.*\nnumpy>=2.0');
            expect(added.id).to.match(/^[0-9a-f]{16}$/);
        });

        it('should return non-array input unchanged', function() {
            expect(ProjectManager.reconcileFlows(null, [])).to.be.null;
            expect(ProjectManager.reconcileFlows('nope', [])).to.equal('nope');
        });

        it('should restore a manifest-defined workspace with the manifest from disk', function() {
            const manifest = '[workspace]\nname = "toml-env"\n\n[dependencies]\npython = "3.12.*"\n';
            const ws = makeWorkspace('toml-env', { id: 'node-toml', name: 'toml-env', definitionMode: 'toml' }, manifest);

            const result = ProjectManager.reconcileFlows([], [ws]);
            const added = result.find(n => n.type === 'pixi-workspace');

            expect(added.definitionMode).to.equal('toml');
            expect(added.manifest).to.equal(manifest);
        });

        it('should restore a dependency-list workspace without a manifest field', function() {
            const ws = makeWorkspace('simple-env', { id: 'node-simple', name: 'simple-env', dependencies: ['numpy'] });

            const result = ProjectManager.reconcileFlows([], [ws]);
            const added = result.find(n => n.type === 'pixi-workspace');

            expect(added).to.not.have.property('definitionMode');
            expect(added).to.not.have.property('manifest');
            expect(added.dependencies).to.equal('numpy');
        });

        it('should leave config nodes without a workspace folder untouched (one-directional)', function() {
            // reconciliation goes folders -> config nodes only: a node whose
            // folder is missing is kept (it recreates the folder on deploy),
            // never removed — otherwise an unmounted workspaces volume would
            // delete all workspace nodes
            const flows = [
                { id: 'tab-1', type: 'tab' },
                { id: 'node-1', type: 'pixi-workspace', name: 'gone', dependencies: 'numpy' }
            ];
            expect(ProjectManager.reconcileFlows(flows, [])).to.deep.equal(flows);
        });
    });

    describe('reconcileFlowsFile', function() {
        it('should add missing config nodes to the flows file on disk, exactly once', function() {
            const ws = path.join(rootDir, 'my-env');
            fs.mkdirSync(ws, { recursive: true });
            fs.writeFileSync(path.join(ws, 'pixi.toml'), '[project]\n');
            fs.writeFileSync(ProjectManager.getWorkspaceMetaPath(ws),
                JSON.stringify({ id: 'node-1', name: 'my-env', dependencies: ['numpy'] }));

            const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nr-userdir-'));
            const flowsPath = path.join(userDir, 'test-flows.json');
            fs.writeFileSync(flowsPath, JSON.stringify([{ id: 'tab-1', type: 'tab', label: 'Flow 1' }]));

            try {
                const first = ProjectManager.reconcileFlowsFile({ userDir, flowFile: 'test-flows.json' });
                expect(first.added).to.equal(1);

                const flows = JSON.parse(fs.readFileSync(flowsPath, 'utf8'));
                expect(flows.filter(n => n.type === 'pixi-workspace')).to.have.lengthOf(1);
                expect(flows.find(n => n.type === 'pixi-workspace').id).to.equal('node-1');

                // running again must not duplicate the config node
                const second = ProjectManager.reconcileFlowsFile({ userDir, flowFile: 'test-flows.json' });
                expect(second.added).to.equal(0);
                const flowsAgain = JSON.parse(fs.readFileSync(flowsPath, 'utf8'));
                expect(flowsAgain.filter(n => n.type === 'pixi-workspace')).to.have.lengthOf(1);
            } finally {
                fs.rmSync(userDir, { recursive: true, force: true });
            }
        });

        it('should recreate a missing flows file from the workspaces on disk', function() {
            const ws = path.join(rootDir, 'my-env');
            fs.mkdirSync(ws, { recursive: true });
            fs.writeFileSync(path.join(ws, 'pixi.toml'), '[project]\n');
            fs.writeFileSync(ProjectManager.getWorkspaceMetaPath(ws),
                JSON.stringify({ id: 'node-1', name: 'my-env', dependencies: ['numpy'] }));

            const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nr-userdir-'));
            const flowsPath = path.join(userDir, 'test-flows.json');

            try {
                const result = ProjectManager.reconcileFlowsFile({ userDir, flowFile: 'test-flows.json' });
                expect(result.added).to.equal(1);
                expect(fs.existsSync(flowsPath)).to.be.true;
                const flows = JSON.parse(fs.readFileSync(flowsPath, 'utf8'));
                const nodes = flows.filter(n => n.type === 'pixi-workspace');
                expect(nodes).to.have.lengthOf(1);
                expect(nodes[0].id).to.equal('node-1');
                expect(nodes[0].name).to.equal('my-env');
            } finally {
                fs.rmSync(userDir, { recursive: true, force: true });
            }
        });

        it('should not throw when the flows file is missing or malformed', function() {
            const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nr-userdir-'));
            try {
                // no flows file at all
                expect(ProjectManager.reconcileFlowsFile({ userDir, flowFile: 'test-flows.json' }).added).to.equal(0);
                // malformed flows file
                fs.writeFileSync(path.join(userDir, 'test-flows.json'), '{ not json');
                expect(ProjectManager.reconcileFlowsFile({ userDir, flowFile: 'test-flows.json' }).added).to.equal(0);
                // non-array flows file
                fs.writeFileSync(path.join(userDir, 'test-flows.json'), '{"a":1}');
                expect(ProjectManager.reconcileFlowsFile({ userDir, flowFile: 'test-flows.json' }).added).to.equal(0);
            } finally {
                fs.rmSync(userDir, { recursive: true, force: true });
            }
        });
    });

    describe('isWorkspaceOwner', function() {
        it('should match by the metadata node id', function() {
            const ws = path.join(rootDir, 'my-env');
            fs.mkdirSync(ws, { recursive: true });
            fs.writeFileSync(path.join(ws, 'pixi.toml'), '[project]\n');
            fs.writeFileSync(ProjectManager.getWorkspaceMetaPath(ws), JSON.stringify({ id: 'node-1', name: 'my-env' }));

            expect(ProjectManager.isWorkspaceOwner(ws, 'node-1', 'my-env', [])).to.be.true;
            expect(ProjectManager.isWorkspaceOwner(ws, 'node-2', 'my-env', [])).to.be.false;
        });

        it('should match legacy and name-derived folders without metadata', function() {
            const legacy = path.join(rootDir, 'node-red-pixi-workspace-legacy1');
            fs.mkdirSync(legacy, { recursive: true });
            fs.writeFileSync(path.join(legacy, 'pixi.toml'), '[project]\n');
            expect(ProjectManager.isWorkspaceOwner(legacy, 'legacy1', 'whatever', [])).to.be.true;
            expect(ProjectManager.isWorkspaceOwner(legacy, 'other', 'whatever', [])).to.be.false;

            const named = path.join(rootDir, 'My-Env');
            fs.mkdirSync(named, { recursive: true });
            fs.writeFileSync(path.join(named, 'pixi.toml'), '[project]\n');
            expect(ProjectManager.isWorkspaceOwner(named, 'any-node', 'My Env', [])).to.be.true;
            expect(ProjectManager.isWorkspaceOwner(named, 'any-node', 'Other', [])).to.be.false;
        });

        it('should refuse folders outside the pixi root and empty input', function() {
            const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-'));
            fs.writeFileSync(ProjectManager.getWorkspaceMetaPath(outside), JSON.stringify({ id: 'node-1' }));
            try {
                expect(ProjectManager.isWorkspaceOwner(outside, 'node-1', 'x', [])).to.be.false;
                expect(ProjectManager.isWorkspaceOwner(rootDir, 'node-1', 'x', [])).to.be.false;
                expect(ProjectManager.isWorkspaceOwner(null, 'node-1', 'x', [])).to.be.false;
                expect(ProjectManager.isWorkspaceOwner(path.join(rootDir, 'ws'), '', 'x', [])).to.be.false;
            } finally {
                fs.rmSync(outside, { recursive: true, force: true });
            }
        });
    });

    describe('cleanupProject', function() {
        it('should remove a workspace folder inside the pixi root', async function() {
            const workspaceDir = path.join(rootDir, 'node-red-pixi-workspace-test');
            fs.mkdirSync(workspaceDir);
            fs.writeFileSync(path.join(workspaceDir, 'pixi.toml'), '');

            await ProjectManager.cleanupProject(workspaceDir);

            expect(fs.existsSync(workspaceDir)).to.be.false;
        });

        it('should refuse to remove a directory outside the pixi root', async function() {
            const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-'));

            await ProjectManager.cleanupProject(outsideDir);

            expect(fs.existsSync(outsideDir)).to.be.true;
            fs.rmSync(outsideDir, { recursive: true, force: true });
        });

        it('should refuse to remove the pixi root itself', async function() {
            await ProjectManager.cleanupProject(rootDir);

            expect(fs.existsSync(rootDir)).to.be.true;
        });
    });

    describe('pixi CLI integration', function() {
        beforeEach(function() {
            if (!pixiAvailable) {
                this.skip();
            }
        });

        it('should create a workspace via pixi init inside the pixi root', async function() {
            this.timeout(120000);

            const projectDir = await ProjectManager.createProject('env-init', []);

            expect(path.dirname(projectDir)).to.equal(rootDir);
            expect(fs.existsSync(projectDir)).to.be.true;
            // pixi owns the folder structure: the manifest comes from pixi init
            expect(ProjectManager.hasManifest(projectDir)).to.be.true;

            await ProjectManager.cleanupProject(projectDir);
            expect(fs.existsSync(projectDir)).to.be.false;
        });

        it('should create a workspace from a TOML manifest and install it with pixi install', async function() {
            this.timeout(180000);

            // noarch package, so installing it does not depend on the base
            // image's C library (musl or glibc)
            const manifest = [
                '[workspace]',
                'name = "env-toml"',
                'channels = ["conda-forge"]',
                `platforms = ["${ProjectManager.getHostPlatform()}"]`,
                '',
                '[dependencies]',
                'ca-certificates = "*"',
                ''
            ].join('\n');
            const projectDir = await ProjectManager.createProject('env-toml', [], { manifest: manifest });

            expect(path.dirname(projectDir)).to.equal(rootDir);
            // the manifest is written as it was given, not rewritten by pixi
            expect(fs.readFileSync(path.join(projectDir, 'pixi.toml'), 'utf8')).to.equal(manifest);
            // pixi install resolved it: lockfile and environment both exist
            expect(fs.existsSync(path.join(projectDir, 'pixi.lock'))).to.be.true;
            expect(fs.existsSync(path.join(projectDir, '.pixi', 'envs', 'default'))).to.be.true;

            await ProjectManager.cleanupProject(projectDir);
            expect(fs.existsSync(projectDir)).to.be.false;
        });

        it('should add dependencies via pixi add', async function() {
            this.timeout(180000);

            // noarch packages with no glibc requirement, so they install in
            // any container (the dev container is Alpine/musl)
            const projectDir = await ProjectManager.createProject('env-add', ['ca-certificates']);

            const manifestPath = path.join(projectDir, 'pixi.toml');
            const manifest = fs.existsSync(manifestPath)
                ? fs.readFileSync(manifestPath, 'utf8')
                : fs.readFileSync(path.join(projectDir, 'pyproject.toml'), 'utf8');
            expect(manifest).to.contain('ca-certificates');
        });

        it('should use the same workspace for the same environment', async function() {
            this.timeout(180000);

            const first = await ProjectManager.createProject('env-same', ['ca-certificates']);
            const second = await ProjectManager.createProject('env-same', ['ca-certificates']);

            expect(second).to.equal(first);
            expect(ProjectManager.hasManifest(first)).to.be.true;
        });

        it('should install added dependencies into the existing workspace via pixi add', async function() {
            this.timeout(180000);

            const projectDir = await ProjectManager.createProject('env-modify', ['ca-certificates']);

            // The user adds a dependency to the environment and redeploys
            const modifiedDir = await ProjectManager.createProject('env-modify', ['ca-certificates', 'tzdata']);

            expect(modifiedDir).to.equal(projectDir);
            const manifestPath = path.join(projectDir, 'pixi.toml');
            const manifest = fs.existsSync(manifestPath)
                ? fs.readFileSync(manifestPath, 'utf8')
                : fs.readFileSync(path.join(projectDir, 'pyproject.toml'), 'utf8');
            expect(manifest).to.contain('ca-certificates');
            expect(manifest).to.contain('tzdata');
        });

        it('should use different workspaces for different environments', async function() {
            this.timeout(180000);

            const first = await ProjectManager.createProject('env-a', ['ca-certificates']);
            const second = await ProjectManager.createProject('env-b', ['ca-certificates']);

            expect(second).to.not.equal(first);
        });

        it('should keep the existing workspace when pixi add fails on it', async function() {
            this.timeout(180000);

            const projectDir = await ProjectManager.createProject('env-badadd', ['ca-certificates']);

            let rejected = null;
            try {
                await ProjectManager.createProject('env-badadd', ['ca-certificates', 'this-package-does-not-exist-xyz=1.0']);
            } catch (err) {
                rejected = err;
            }

            expect(rejected).to.not.be.null;
            expect(rejected.message).to.match(/pixi add/);
            // The previously working environment is untouched
            expect(fs.existsSync(projectDir)).to.be.true;
        });

        it('should not leave a half-built workspace behind when the first pixi add fails', async function() {
            this.timeout(120000);

            let rejected = null;
            try {
                await ProjectManager.createProject('env-freshfail', ['this-package-does-not-exist-xyz=1.0']);
            } catch (err) {
                rejected = err;
            }

            expect(rejected).to.not.be.null;
            expect(rejected.message).to.match(/pixi add/);
            expect(fs.readdirSync(rootDir)).to.have.lengthOf(0);
        });
    });

    describe('pixi not installed', function() {
        // The state npm leaves behind when it does not run the package's
        // install script: the package is installed, pixi is not.
        let emptyHome;
        let emptyBin;
        let savedHome;
        let savedPixiHome;
        let savedPath;

        beforeEach(function() {
            emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'project-manager-no-pixi-home-'));
            emptyBin = fs.mkdtempSync(path.join(os.tmpdir(), 'project-manager-no-pixi-bin-'));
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

        it('says pixi is missing instead of reporting a spawn error', async function() {
            let rejected = null;
            try {
                await ProjectManager.runPixi(['init', 'probe'], rootDir);
            } catch (err) {
                rejected = err;
            }

            expect(rejected).to.not.be.null;
            expect(rejected.message).to.include('pixi was not found');
            expect(rejected.message).to.include('pixi.sh/install.sh');
            expect(rejected.message).to.not.include('spawn pixi ENOENT');
        });
    });

    it('does not mistake a missing working directory for a missing pixi', async function() {
        // A missing cwd reports ENOENT too; that is an install problem, not an
        // absent pixi, so it keeps the command in the message
        if (!pixiAvailable) {
            this.skip();
        }
        const missingDir = path.join(rootDir, 'does-not-exist');

        let rejected = null;
        try {
            await ProjectManager.runPixi(['init', 'probe'], missingDir);
        } catch (err) {
            rejected = err;
        }

        expect(rejected).to.not.be.null;
        expect(rejected.message).to.include('Failed to run pixi init');
    });
});
