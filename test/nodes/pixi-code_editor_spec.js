// Test suite for the editor side of nodes/pixi-code.html
//
// The dialog's code editor is the one part of this node that the runtime cannot
// exercise, and it has two real failure modes: asking Node-RED for a mode the
// bundled Ace build does not ship, and rebuilding the editor in answer to the
// change event Node-RED fires on every field while it builds the form — which
// leaves the dialog without its tray. These tests run the dialog's script
// against stand-ins for RED and jQuery and check both.

const chai = require('chai');
const expect = chai.expect;
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const HTML_PATH = path.join(__dirname, '..', '..', 'nodes', 'pixi-code.html');

/**
 * Read the dialog's script block out of the node's HTML file
 * @returns {string}
 */
function readEditorScript() {
    const html = fs.readFileSync(HTML_PATH, 'utf8');
    const match = /<script type="text\/javascript">([\s\S]*?)<\/script>/.exec(html);
    if (!match) {
        throw new Error('no script block in nodes/pixi-code.html');
    }
    return match[1];
}

/**
 * jQuery stand-in: chains read from `values`, and `on` handlers are recorded so
 * a test can fire the events Node-RED fires
 * @param {object} values - selector -> value
 * @returns {Function} - with `.fire(selector, event)`
 */
function stubJQuery(values) {
    const handlers = {};
    const chainFor = function(selector) {
        const chain = {
            val: function(value) {
                return value === undefined ? (values[selector] || '') : undefined;
            },
            on: function(event, handler) {
                const key = selector + ':' + event;
                handlers[key] = (handlers[key] || []).concat([handler]);
                return chain;
            },
            text: () => chain, toggle: () => chain, css: () => chain,
            length: 1, empty: () => chain, append: () => chain, remove: () => chain,
            off: () => chain, each: () => chain, find: () => chain, children: () => chain,
            attr: () => chain, addClass: () => chain, removeClass: () => chain, focus: () => chain
        };
        return chain;
    };
    const $ = function(selector) { return chainFor(selector); };
    $.fire = function(selector, event) {
        (handlers[selector + ':' + event] || []).forEach(function(handler) {
            handler({ preventDefault: function() {}, stopPropagation: function() {} });
        });
    };
    return $;
}

/**
 * Run the dialog's script against stand-ins for the editor globals
 * @returns {object} - { type, definition, editorOptions, editors, session, jq }
 */
function loadDialog(values) {
    const result = { editors: [], session: { modes: [], setMode: function(mode) { this.modes.push(mode.path); } } };
    result.jq = stubJQuery(values || {});
    const RED = {
        nodes: {
            registerType: function(type, definition) {
                result.type = type;
                result.definition = definition;
            }
        },
        editor: {
            createEditor: function(options) {
                result.editorOptions = options;
                const editor = {
                    id: options.id,
                    value: options.value || '',
                    destroyed: 0,
                    getValue: function() { return this.value; },
                    setValue: function(value) { this.value = value; },
                    destroy: function() { this.destroyed += 1; },
                    resize: function() {},
                    focus: function() {},
                    saveView: function() {},
                    restoreView: function() {},
                    getSession: () => result.session
                };
                result.editors.push(editor);
                return editor;
            },
            generateViewStateId: () => 'state-id',
            editText: function() {}
        },
        popover: { tooltip: function() {} },
        _: function(key) { return key; }
    };

    const sandbox = {
        console: console,
        setTimeout: setTimeout,
        RED: RED,
        $: result.jq,
        jQuery: result.jq
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(readEditorScript(), sandbox, { filename: 'pixi-code.html' });
    return result;
}

/**
 * Open the dialog on a node with the given language
 * @param {string} language - value of the language select
 * @returns {object} - the loaded dialog, the node, the recorded mode and the values
 */
function openDialog(language) {
    const values = { '#node-input-language': language, '#node-input-code': 'hello\n' };
    const dialog = loadDialog(values);
    const node = { name: '', filename: 'main.py', language: language, code: 'hello\n' };
    dialog.definition.oneditprepare.call(node);
    return { dialog: dialog, node: node, values: values, mode: dialog.editorOptions.mode };
}

describe('pixi-code editor', function() {
    it('should register under its type with a name of its own for the palette', function() {
        const dialog = loadDialog({});

        expect(dialog.type).to.equal('pixi-code');
        expect(dialog.definition.paletteLabel).to.equal('pixi code');
    });

    it('should label itself with the file name, which is what tells two of them apart', function() {
        const dialog = loadDialog({});

        expect(dialog.definition.label.call({ name: '', filename: 'utils.rs' })).to.equal('utils.rs');
        expect(dialog.definition.label.call({ name: 'crate sources', filename: 'utils.rs' })).to.equal('crate sources');
    });

    it('should highlight Python, JSON and YAML with the modes the bundled editor has', function() {
        expect(openDialog('python').mode).to.equal('ace/mode/python');
        expect(openDialog('json').mode).to.equal('ace/mode/json');
        expect(openDialog('yaml').mode).to.equal('ace/mode/yaml');
    });

    it('should ask for the Rust and TOML modes by name, as the core template node does', function() {
        // The core template node offers PHP, which no bundled Ace build ships:
        // naming a mode and letting the editor load what it can is the
        // established behaviour, not a fallback to a different language
        expect(openDialog('rust').mode).to.equal('ace/mode/rust');
        expect(openDialog('toml').mode).to.equal('ace/mode/toml');
    });

    it('should fall back to plain text for a language it does not know', function() {
        expect(openDialog('text').mode).to.equal('ace/mode/text');
        expect(openDialog('somethingelse').mode).to.equal('ace/mode/text');
    });

    it('should leave the editor alone when Node-RED fires change while building the form', function() {
        // buildEditForm triggers change on every field right after
        // oneditprepare; rebuilding the editor there breaks the tray
        const opened = openDialog('python');

        opened.dialog.jq.fire('#node-input-language', 'change');
        opened.dialog.jq.fire('#node-input-language', 'change');

        expect(opened.dialog.editors).to.have.lengthOf(1);
        expect(opened.dialog.editors[0].destroyed).to.equal(0);
        expect(opened.dialog.session.modes).to.deep.equal([]);
    });

    it('should re-highlight the code when the language really changes', function() {
        const opened = openDialog('python');

        opened.values['#node-input-language'] = 'rust';
        opened.dialog.jq.fire('#node-input-language', 'change');

        expect(opened.dialog.session.modes).to.deep.equal(['ace/mode/rust']);
        // same editor, same text: no rebuilding, no losing the cursor
        expect(opened.dialog.editors).to.have.lengthOf(1);
        expect(opened.dialog.editors[0].value).to.equal('hello\n');
    });

    it('should keep the code and the language out of each other: the editor is the only consumer', function() {
        const opened = openDialog('rust');

        expect(opened.dialog.editorOptions.value).to.equal('hello\n');
        expect(opened.node.language).to.equal('rust');
        // the node keeps its stored text untouched until oneditsave
        expect(opened.node.code).to.equal('hello\n');
    });
});
