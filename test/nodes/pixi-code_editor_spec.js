// Test suite for the editor side of nodes/pixi-code.html
//
// The dialog's code editor is the one part of this node that the runtime cannot
// exercise, and it has a real failure mode: asking Node-RED for a mode the
// bundled Ace build does not ship. These tests run the dialog's script against
// stand-ins for RED and jQuery and check which mode each language selects.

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
 * jQuery stand-in: every call returns a chain that reads from `values`
 * @param {object} values - selector -> value
 * @returns {Function}
 */
function stubJQuery(values) {
    const chainFor = function(selector) {
        const chain = {
            val: function(value) {
                return value === undefined ? (values[selector] || '') : undefined;
            },
            text: () => chain, toggle: () => chain, on: () => chain, css: () => chain,
            length: 1, empty: () => chain, append: () => chain, remove: () => chain,
            off: () => chain, each: () => chain, find: () => chain, children: () => chain,
            attr: () => chain, addClass: () => chain, removeClass: () => chain, focus: () => chain
        };
        return chain;
    };
    return function(selector) { return chainFor(selector); };
}

/**
 * Run the dialog's script against stand-ins for the editor globals
 * @returns {object} - { type, definition, editorOptions }
 */
function loadDialog(values) {
    const result = {};
    const jq = stubJQuery(values || {});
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
                return {
                    getValue: () => options.value || '',
                    setValue() {}, destroy() {}, resize() {}, focus() {}, saveView() {}, restoreView() {}
                };
            },
            generateViewStateId: () => 'state-id',
            editText: function() {}
        },
        popover: { tooltip: function() {} },
        _: function(key) { return key; }
    };

    const sandbox = { console: console, setTimeout: setTimeout, RED: RED, $: jq, jQuery: jq };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(readEditorScript(), sandbox, { filename: 'pixi-code.html' });
    return result;
}

/**
 * Open the dialog on a node with the given language
 * @param {string} language - value of the language select
 * @returns {object} - { dialog, node, mode }
 */
function openDialog(language) {
    const dialog = loadDialog({ '#node-input-language': language, '#node-input-code': 'hello\n' });
    const node = { name: '', filename: 'main.py', language: language, code: 'hello\n' };
    dialog.definition.oneditprepare.call(node);
    return { dialog: dialog, node: node, mode: dialog.editorOptions.mode };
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

    it('should fall back to modes that exist for TOML and Rust, which the bundle does not ship', function() {
        // Asking for ace/mode/toml or ace/mode/rust would leave nothing to
        // highlight with, so the nearest shipped mode is used instead
        expect(openDialog('toml').mode).to.equal('ace/mode/properties');
        expect(openDialog('rust').mode).to.equal('ace/mode/text');
        expect(openDialog('somethingelse').mode).to.equal('ace/mode/text');
    });

    it('should keep the code and the language out of each other: the editor is the only consumer', function() {
        const opened = openDialog('rust');

        expect(opened.dialog.editorOptions.value).to.equal('hello\n');
        expect(opened.node.language).to.equal('rust');
        // the node keeps its stored text untouched until oneditsave
        expect(opened.node.code).to.equal('hello\n');
    });
});
