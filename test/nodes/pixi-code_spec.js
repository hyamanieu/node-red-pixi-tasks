// Test suite for nodes/pixi-code.js

const chai = require('chai');
const expect = chai.expect;

const codeNodeModule = require('../../nodes/pixi-code');

describe('pixi-code node', function() {
    let constructors;
    let Ctor;

    function createMockRED() {
        constructors = {};
        return {
            nodes: {
                createNode: function(node, config) {
                    node.id = config.id || 'code-node-1';
                    node.log = function() {};
                    node.warn = function() {};
                    node.error = function(err, msg) {
                        node.lastError = err && err.message ? err.message : String(err);
                        node.lastErrorMsg = msg;
                    };
                    node.send = function(msg) { node.lastSent = msg; };
                    node.status = function(status) { node.lastStatus = status; };
                    node.handlers = {};
                    node.on = function(event, handler) { node.handlers[event] = handler; };
                    return node;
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

    beforeEach(function() {
        codeNodeModule(createMockRED());
        Ctor = constructors['pixi-code'];
    });

    function makeNode(overrides) {
        return new Ctor(Object.assign({
            id: 'code-node-1',
            name: '',
            filename: 'main.py',
            language: 'python',
            code: 'print("hello")\n'
        }, overrides || {}));
    }

    function receive(node, msg) {
        let sent = null;
        node.handlers.input(msg, function(out) { sent = out; }, function() {});
        return sent;
    }

    it('should emit its code as payload and its file name as filename', function() {
        const node = makeNode();
        const sent = receive(node, { payload: 'incoming', topic: 'keep-me' });

        expect(sent.payload).to.equal('print("hello")\n');
        expect(sent.filename).to.equal('main.py');
        // everything else the message carried is untouched
        expect(sent.topic).to.equal('keep-me');
    });

    it('should keep the file name an incoming message already carries when the field is blank', function() {
        const node = makeNode({ filename: '' });
        const sent = receive(node, { payload: '', filename: 'utils.rs' });

        expect(sent.filename).to.equal('utils.rs');
        expect(sent.payload).to.equal('print("hello")\n');
    });

    it('should leave the filename unset when neither the node nor the message names one', function() {
        const node = makeNode({ filename: '' });
        const sent = receive(node, { payload: '' });

        expect(sent.filename).to.be.undefined;
    });

    it('should trim the file name so a stray space cannot break a write', function() {
        const node = makeNode({ filename: '  utils.rs  ' });
        expect(receive(node, {}).filename).to.equal('utils.rs');
    });

    it('should emit an empty string when the code field is empty', function() {
        const node = makeNode({ code: '' });
        expect(receive(node, { payload: 'incoming' }).payload).to.equal('');
    });

    it('should ignore a code field that is not a string', function() {
        const node = makeNode({ code: undefined });
        expect(receive(node, {}).payload).to.equal('');
    });

    it('should keep the language out of the message: it only drives highlighting', function() {
        const node = makeNode({ language: 'rust', filename: 'main.rs', code: 'fn main() {}\n' });
        const sent = receive(node, {});

        expect(sent.payload).to.equal('fn main() {}\n');
        expect(sent.language).to.be.undefined;
    });
});
