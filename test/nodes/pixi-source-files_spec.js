// Test suite for nodes/pixi-source-files.js

const chai = require('chai');
const expect = chai.expect;
const path = require('path');
const fs = require('fs');
const os = require('os');

const sourceFilesModule = require('../../nodes/pixi-source-files');

describe('pixi-source-files node', function() {
    let constructors;
    let workspaceNode;
    let projectDir;
    let Ctor;

    function createMockRED() {
        constructors = {};
        return {
            nodes: {
                createNode: function(node, config) {
                    node.id = config.id || 'files-node-1';
                    node.log = function() {};
                    node.warn = function() {};
                    node.error = function(err, msg) {
                        node.lastError = err && err.message ? err.message : String(err);
                        node.lastErrorObject = err;
                        node.lastErrorMsg = msg;
                        node.errorCount = (node.errorCount || 0) + 1;
                    };
                    node.send = function(msg) { node.lastSent = msg; };
                    node.status = function(status) { node.lastStatus = status; };
                    node.handlers = {};
                    node.on = function(event, handler) { node.handlers[event] = handler; };
                    return node;
                },
                getNode: function(id) {
                    return id === (workspaceNode && workspaceNode.id) ? workspaceNode : null;
                },
                registerType: function(type, constructor) {
                    constructors[type] = constructor;
                }
            },
            _: function(key, opts) {
                return (opts && opts.defaultValue) || key;
            }
        };
    }

    function makeWorkspaceNode() {
        return {
            id: 'ws-1',
            name: 'my-env',
            startupTimeout: 1000,
            projectDir: projectDir,
            workerStatus: 'ready',
            isValid: function() { return true; }
        };
    }

    function makeNode(overrides) {
        return new Ctor(Object.assign({
            id: 'files-node-1',
            name: '',
            workspace: 'ws-1'
        }, overrides || {}));
    }

    function send(node, msg) {
        return node.handleInput(msg);
    }

    function srcPath(name) {
        return path.join(projectDir, 'src', name);
    }

    beforeEach(function() {
        projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'source-files-'));
        workspaceNode = makeWorkspaceNode();
        sourceFilesModule(createMockRED());
        Ctor = constructors['pixi-source-files'];
    });

    afterEach(function() {
        fs.rmSync(projectDir, { recursive: true, force: true });
    });

    it('should be ready as soon as the workspace is', function() {
        const node = makeNode();
        expect(node.nodeStatus).to.equal('ready');
        expect(node.lastStatus.text).to.equal('Ready');
    });

    it('should report an error when no workspace is selected', function() {
        workspaceNode = null;
        const node = makeNode();

        expect(node.nodeStatus).to.equal('error');
        expect(node.lastError).to.contain('Invalid workspace configuration');
    });

    describe('a single file', function() {
        it('should write msg.payload into src under msg.filename', async function() {
            const node = makeNode();
            await send(node, { payload: 'print("hi")\n', filename: 'main.py' });

            expect(fs.readFileSync(srcPath('main.py'), 'utf8')).to.equal('print("hi")\n');
        });

        it('should write a Buffer as bytes', async function() {
            const node = makeNode();
            await send(node, { payload: Buffer.from([0x00, 0xff, 0x10]), filename: 'blob.bin' });

            expect(fs.readFileSync(srcPath('blob.bin'))).to.deep.equal(Buffer.from([0x00, 0xff, 0x10]));
        });

        it('should delete the file when the payload is empty', async function() {
            const node = makeNode();
            await send(node, { payload: 'fn main() {}', filename: 'old.rs' });
            await send(node, { payload: '', filename: 'old.rs' });

            expect(fs.existsSync(srcPath('old.rs'))).to.be.false;
            expect(node.lastSent.payload.deleted).to.deep.equal(['old.rs']);
        });

        it('should not claim a deletion when there was no file to delete', async function() {
            const node = makeNode();
            await send(node, { payload: '', filename: 'never-existed.rs' });

            expect(node.lastSent.payload.deleted).to.deep.equal([]);
        });

        it('should refuse a payload that is neither a string nor a Buffer', async function() {
            const node = makeNode();
            await send(node, { payload: 42, filename: 'x.py' });

            expect(node.lastError).to.contain('must be a string, a Buffer');
            expect(fs.existsSync(srcPath('x.py'))).to.be.false;
        });

        it('should refuse a payload that is absent rather than delete the file', async function() {
            const node = makeNode();
            await send(node, { payload: 'keep me', filename: 'keep.py' });
            await send(node, { filename: 'keep.py' });

            expect(node.lastError).to.contain('must be a string, a Buffer');
            expect(fs.readFileSync(srcPath('keep.py'), 'utf8')).to.equal('keep me');
        });

        it('should refuse a missing file name', async function() {
            const node = makeNode();
            await send(node, { payload: 'x' });

            expect(node.lastError).to.contain('must name the file');
        });
    });

    describe('several files', function() {
        it('should write each entry of the array to its own file, ignoring msg.filename', async function() {
            const node = makeNode();
            await send(node, {
                filename: 'ignored.py',
                payload: [
                    { filename: 'main.rs', payload: 'fn main() {}' },
                    { filename: 'utils.rs', payload: 'pub fn twice(x: i32) -> i32 { x * 2 }' }
                ]
            });

            expect(fs.readFileSync(srcPath('main.rs'), 'utf8')).to.equal('fn main() {}');
            expect(fs.readFileSync(srcPath('utils.rs'), 'utf8')).to.contain('x * 2');
            expect(fs.existsSync(srcPath('ignored.py'))).to.be.false;
        });

        it('should delete the entries whose payload is empty', async function() {
            const node = makeNode();
            await send(node, { payload: [{ filename: 'a.rs', payload: 'a' }, { filename: 'b.rs', payload: 'b' }] });
            await send(node, { payload: [{ filename: 'a.rs', payload: '' }] });

            expect(fs.existsSync(srcPath('a.rs'))).to.be.false;
            expect(fs.readFileSync(srcPath('b.rs'), 'utf8')).to.equal('b');
            expect(node.lastSent.payload.deleted).to.deep.equal(['a.rs']);
        });

        it('should write nothing when an entry is invalid', async function() {
            const node = makeNode();
            await send(node, {
                payload: [
                    { filename: 'good.rs', payload: 'ok' },
                    { filename: '../escape.rs', payload: 'nope' }
                ]
            });

            expect(node.lastError).to.contain('plain file names');
            expect(fs.existsSync(srcPath('good.rs'))).to.be.false;
            expect(fs.existsSync(path.join(projectDir, 'escape.rs'))).to.be.false;
        });

        it('should reject an entry that is not an object', async function() {
            const node = makeNode();
            await send(node, { payload: ['just a string'] });

            expect(node.lastError).to.contain('msg.payload[0] must be an object');
        });

        it('should do nothing for an empty array, but still report the folder', async function() {
            const node = makeNode();
            await send(node, { payload: [{ filename: 'keep.rs', payload: 'x' }] });
            await send(node, { payload: [] });

            expect(node.lastSent.payload.files.map(file => file.filename)).to.deep.equal(['keep.rs']);
            expect(node.lastSent.payload.deleted).to.deep.equal([]);
        });
    });

    describe('file names', function() {
        for (const unsafe of ['sub/main.rs', '../main.rs', '/etc/passwd', '..', 'a/../b.rs']) {
            it(`should refuse ${unsafe}`, async function() {
                const node = makeNode();
                await send(node, { payload: 'x', filename: unsafe });

                expect(node.lastError).to.be.a('string');
                expect(node.lastSent).to.be.undefined;
            });
        }

        it('should leave no file outside src when a name tries to escape', async function() {
            const node = makeNode();
            await send(node, { payload: 'x', filename: '../outside.rs' });

            expect(fs.existsSync(path.join(projectDir, 'outside.rs'))).to.be.false;
        });
    });

    describe('output', function() {
        it('should report the folder, the workspace name and the deletions', async function() {
            const node = makeNode();
            await send(node, { payload: [{ filename: 'main.rs', payload: 'one' }, { filename: 'gone.rs', payload: '' }] });
            await send(node, { payload: 'two', filename: 'utils.rs' });

            const out = node.lastSent.payload;
            expect(out.workspace).to.equal('my-env');
            expect(out.deleted).to.deep.equal([]);
            expect(out.files.map(file => file.filename)).to.deep.equal(['main.rs', 'utils.rs']);
        });

        it('should say whether each file was created, modified or left alone', async function() {
            const node = makeNode();
            await send(node, { payload: 'v1', filename: 'main.py' });
            const created = node.lastSent.payload.files[0];

            await send(node, { payload: 'v2', filename: 'main.py' });
            const modified = node.lastSent.payload.files[0];

            await send(node, { payload: 'v2', filename: 'main.py' });
            const unchanged = node.lastSent.payload.files[0];

            expect(created.status).to.equal('created');
            expect(modified.status).to.equal('modified');
            expect(unchanged.status).to.equal('unchanged');
        });

        it('should mark a file this message did not touch as unchanged', async function() {
            const node = makeNode();
            await send(node, { payload: 'x', filename: 'other.py' });
            await send(node, { payload: 'y', filename: 'main.py' });

            const other = node.lastSent.payload.files.find(file => file.filename === 'other.py');
            expect(other.status).to.equal('unchanged');
        });

        it('should not touch the modification time of a file whose content did not change', async function() {
            const node = makeNode();
            await send(node, { payload: 'fn main() {}', filename: 'main.rs' });
            const first = fs.statSync(srcPath('main.rs')).mtimeMs;
            await new Promise(resolve => setTimeout(resolve, 20));

            await send(node, { payload: 'fn main() {}', filename: 'main.rs' });

            // an untouched mtime is what keeps a build behind this node incremental
            expect(fs.statSync(srcPath('main.rs')).mtimeMs).to.equal(first);
        });

        it('should report timestamps as ISO strings, and a directory-less listing only', async function() {
            const node = makeNode();
            await send(node, { payload: 'x', filename: 'main.py' });
            fs.mkdirSync(path.join(projectDir, 'src', 'subdir'));

            await send(node, { payload: 'y', filename: 'utils.py' });

            const main = node.lastSent.payload.files.find(file => file.filename === 'main.py');
            expect(main.modified).to.match(/^\d{4}-\d{2}-\d{2}T/);
            expect(main.created === null || /^\d{4}-\d{2}-\d{2}T/.test(main.created)).to.be.true;
            expect(node.lastSent.payload.files.map(file => file.filename)).to.deep.equal(['main.py', 'utils.py']);
        });

        it('should keep the rest of the message intact', async function() {
            const node = makeNode();
            await send(node, { payload: 'x', filename: 'main.py', topic: 'build' });

            expect(node.lastSent.topic).to.equal('build');
            expect(node.lastSent.filename).to.equal('main.py');
        });
    });

    describe('workspace not ready', function() {
        it('should report an error instead of writing', async function() {
            workspaceNode.isValid = function() { return false; };
            const node = makeNode();
            await send(node, { payload: 'x', filename: 'main.py' });

            expect(node.lastError).to.contain('Invalid workspace configuration');
            expect(fs.existsSync(srcPath('main.py'))).to.be.false;
        });
    });
});
