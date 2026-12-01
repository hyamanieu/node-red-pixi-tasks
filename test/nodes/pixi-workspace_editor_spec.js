// Test suite for the editor side of nodes/pixi-workspace.html
//
// The TOML editor is the one part of this node that cannot be exercised through
// the runtime, and it broke silently once already: Ace had a mode, Monaco did
// not, and nothing failed. These tests run the dialog's script with stand-ins
// for the editor globals (Ace, Monaco, RED, jQuery), so a missing mode, a
// dropped registration or a mode that no longer highlights is a test failure.
//
// No DOM is needed: the grammars are plain data, so the rules themselves are
// checked against real TOML lines.

const chai = require('chai');
const expect = chai.expect;
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const HTML_PATH = path.join(__dirname, '..', '..', 'nodes', 'pixi-workspace.html');

// Tokens the bundled Monaco themes colour (grep of `token:"..."` rules in
// @node-red/editor-client/public/vendor/monaco/dist/editor.js). A token outside
// this list renders in the default foreground, i.e. no highlighting.
const MONACO_THEMED_TOKENS = [
    'comment', 'type', 'key', 'string', 'keyword', 'number', 'number.hex', 'delimiter',
    'constant', 'variable', 'annotation', 'invalid', 'attribute.name', 'attribute.value'
];

/**
 * Read the dialog's script block out of the node's HTML file
 * @returns {string}
 */
function readEditorScript() {
    const html = fs.readFileSync(HTML_PATH, 'utf8');
    const match = /<script type="text\/javascript">([\s\S]*?)<\/script>/.exec(html);
    if (!match) {
        throw new Error('no script block in nodes/pixi-workspace.html');
    }
    return match[1];
}

/**
 * jQuery stand-in: every call returns a fresh chain that reads from `values`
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
            typedInput: () => chain, length: 1,
            // the project files list: the dialog builds rows and reads them
            // back, but this spec only cares about editor modes, so the
            // methods are chains and nothing is kept
            empty: () => chain, append: () => chain, prepend: () => chain,
            remove: () => chain, off: () => chain, each: () => chain,
            find: () => chain, children: () => chain, attr: () => chain,
            addClass: () => chain, removeClass: () => chain, focus: () => chain
        };
        return chain;
    };
    const $ = function(selector) { return chainFor(selector); };
    $.getJSON = function() { return { done: () => ({ fail: () => {} }) }; };
    return $;
}

/**
 * Monaco stand-in that records what the dialog registers
 * @returns {object}
 */
function stubMonaco() {
    let languages = [{ id: 'plaintext' }];
    const calls = { register: 0, configuration: 0, tokens: 0, provider: null, languageId: null };
    return {
        calls: calls,
        languages: {
            getLanguages: () => languages,
            register: function(language) {
                calls.register += 1;
                languages = languages.concat([language]);
            },
            setLanguageConfiguration: function(id, configuration) {
                calls.configuration += 1;
                calls.languageId = id;
            },
            setMonarchTokensProvider: function(id, provider) {
                calls.tokens += 1;
                calls.provider = provider;
            }
        }
    };
}

/**
 * Run the dialog's script against stand-ins for the editor globals
 * @param {object} [options] - { monaco, jqueryValues, ace }
 * @returns {object} - { registered, editorOptions, monaco, definitions, sandbox }
 */
function loadDialog(options) {
    const settings = options || {};
    const definitions = {};
    const result = { definitions: definitions, monaco: settings.monaco || null };

    const ace = settings.ace === undefined ? {
        define: function(name, deps, factory) {
            definitions[name] = { deps: deps, factory: factory };
        },
        require: function() { throw new Error('not loaded'); }
    } : settings.ace;

    const RED = {
        nodes: {
            registerType: function(type, definition) {
                result.registered = definition;
                result.type = type;
            }
        },
        editor: {
            createEditor: function(editorOptions) {
                result.editorOptions = editorOptions;
                return {
                    resize() {}, focus() {}, saveView() {}, restoreView() {},
                    destroy() {}, getValue: () => '', setValue: () => {}
                };
            },
            generateViewStateId: () => 'state-id',
            editText: function() {}
        },
        popover: { tooltip: function() {} },
        validators: { number: function() { return function() { return true; }; } },
        notify: function() { result.notified = true; },
        _: function(key) { return key; },
        settings: { apiRootUrl: '' }
    };

    const jq = stubJQuery(settings.jqueryValues || {});
    const sandbox = {
        console: console,
        setTimeout: setTimeout,
        RED: RED,
        $: jq,
        jQuery: jq,
        ace: ace,
        monaco: settings.monaco
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(readEditorScript(), sandbox, { filename: 'pixi-workspace.html' });

    result.sandbox = sandbox;
    return result;
}

/**
 * Minimal "first rule that matches at the cursor wins" runner, so the grammar
 * rules can be checked without loading Ace or Monaco themselves
 * @param {object[]} rules - [{ token, regex }] (Ace) or [[regex, token]] (Monarch)
 * @param {string} line
 * @returns {object[]} - [{ type, value }]
 */
function tokenizeLine(rules, line) {
    const tokens = [];
    let rest = line;
    let guard = 0;
    while (rest.length > 0 && guard < 500) {
        guard += 1;
        let matched = false;
        for (const rule of rules) {
            const regex = Array.isArray(rule) ? rule[0] : rule.regex;
            const token = Array.isArray(rule) ? rule[1] : rule.token;
            const match = regex.exec(rest);
            if (match && match.index === 0 && match[0].length > 0) {
                tokens.push({ type: token, value: match[0] });
                rest = rest.slice(match[0].length);
                matched = true;
                break;
            }
        }
        if (!matched) {
            tokens.push({ type: 'text', value: rest[0] });
            rest = rest.slice(1);
        }
    }
    return tokens;
}

/**
 * Instantiate the Ace highlight rules the dialog defined
 * @param {object} definitions - modules recorded by the Ace stub
 * @param {object} sandbox - the context the dialog ran in
 * @returns {object[]} - the `start` state rules
 */
function aceStartRules(definitions, sandbox) {
    const module = definitions['ace/mode/toml_highlight_rules'];
    if (!module) {
        throw new Error('the dialog did not define ace/mode/toml_highlight_rules');
    }
    function TextHighlightRules() {
        this.$rules = { start: [] };
    }
    const requireStub = function(name) {
        if (name === 'ace/lib/oop') {
            return { inherits: function(ctor, parent) { ctor.prototype = Object.create(parent.prototype); } };
        }
        if (name === 'ace/mode/text_highlight_rules') {
            return { TextHighlightRules: TextHighlightRules };
        }
        throw new Error('unexpected dependency ' + name);
    };
    const exportsObject = {};
    module.factory(requireStub, exportsObject, {});
    expect(exportsObject.TomlHighlightRules, 'TomlHighlightRules export').to.be.a('function');
    const rules = new exportsObject.TomlHighlightRules();
    expect(rules.$rules.start, 'start state').to.be.an('array');
    return rules.$rules.start;
}

describe('pixi-workspace editor (TOML highlighting)', function() {

    describe('Ace', function() {
        it('should define an ace/mode/toml so the bundled Ace build can highlight the manifest', function() {
            const dialog = loadDialog({});

            expect(dialog.definitions).to.have.property('ace/mode/toml');
            expect(dialog.definitions).to.have.property('ace/mode/toml_highlight_rules');
            expect(dialog.sandbox.__pythonTasksTomlMode).to.equal(true);
            // Node-RED's Ace build loads modes by module name; the deps must be
            // the ones that build actually has
            expect(dialog.definitions['ace/mode/toml'].deps).to.include('ace/mode/text');
        });

        it('should highlight tables, keys, strings, numbers and booleans', function() {
            const dialog = loadDialog({});
            const rules = aceStartRules(dialog.definitions, dialog.sandbox);

            const table = tokenizeLine(rules, '[workspace]');
            expect(table).to.deep.include({ type: 'keyword', value: '[workspace]' });

            const comment = tokenizeLine(rules, '# a note');
            expect(comment).to.deep.include({ type: 'comment', value: '# a note' });

            const assignment = tokenizeLine(rules, 'python = "3.12.*"');
            expect(assignment[0]).to.deep.equal({ type: 'variable', value: 'python' });
            expect(assignment.some(token => token.type === 'string' && token.value === '"3.12.*"'))
                .to.equal(true);

            expect(tokenizeLine(rules, 'flag = true'))
                .to.deep.include({ type: 'constant.language', value: 'true' });
            expect(tokenizeLine(rules, 'count = 42'))
                .to.deep.include({ type: 'constant.numeric', value: '42' });
        });

        it('should ask for its own mode, not a mode the Ace build does not have', function() {
            const dialog = loadDialog({ jqueryValues: { '#node-config-input-definitionMode': 'toml' } });
            dialog.registered.oneditprepare.call({ id: 'node-1', definitionMode: 'toml' });

            expect(dialog.editorOptions.mode).to.equal('ace/mode/toml');
            expect(dialog.editorOptions.language).to.equal('toml');
        });

        it('should fall back to a mode that exists when it could not define its own', function() {
            // an Ace build where defining the mode threw: no name, no highlight
            const broken = {
                define: function() { throw new Error('nope'); },
                require: function() { throw new Error('not loaded'); }
            };
            const dialog = loadDialog({
                ace: broken,
                jqueryValues: { '#node-config-input-definitionMode': 'toml' }
            });
            dialog.registered.oneditprepare.call({ id: 'node-1', definitionMode: 'toml' });

            expect(dialog.editorOptions.mode).to.equal('ace/mode/properties');
        });
    });

    describe('Monaco', function() {
        it('should register a TOML language, which Monaco does not bundle', function() {
            const monaco = stubMonaco();
            const dialog = loadDialog({
                monaco: monaco,
                jqueryValues: { '#node-config-input-definitionMode': 'toml' }
            });
            dialog.registered.oneditprepare.call({ id: 'node-1', definitionMode: 'toml' });

            expect(monaco.calls.register).to.equal(1);
            expect(monaco.calls.languageId).to.equal('toml');
            expect(monaco.calls.tokens).to.equal(1);
            expect(monaco.calls.provider.tokenizer).to.have.all.keys('root', 'mlBasic', 'mlLiteral');
            // Node-RED derives the Monaco language from `mode`, so asking for
            // ace/mode/toml is what selects the grammar registered above
            expect(dialog.editorOptions.mode).to.equal('ace/mode/toml');
        });

        it('should only use token names the bundled Monaco themes colour', function() {
            const monaco = stubMonaco();
            const dialog = loadDialog({
                monaco: monaco,
                jqueryValues: { '#node-config-input-definitionMode': 'toml' }
            });
            dialog.registered.oneditprepare.call({ id: 'node-1', definitionMode: 'toml' });

            const used = new Set();
            for (const rule of monaco.calls.provider.tokenizer.root) {
                if (typeof rule[1] === 'string' && rule[1][0] !== '@') {
                    used.add(rule[1]);
                }
            }
            expect([...used].filter(token => !MONACO_THEMED_TOKENS.includes(token))).to.deep.equal([]);
        });

        it('should highlight tables, keys, strings, numbers and booleans', function() {
            const monaco = stubMonaco();
            const dialog = loadDialog({
                monaco: monaco,
                jqueryValues: { '#node-config-input-definitionMode': 'toml' }
            });
            dialog.registered.oneditprepare.call({ id: 'node-1', definitionMode: 'toml' });
            const rules = monaco.calls.provider.tokenizer.root;

            expect(tokenizeLine(rules, '[workspace]')).to.deep.include({ type: 'type', value: '[workspace]' });
            expect(tokenizeLine(rules, '[[tool.extra]]')).to.deep.include({ type: 'type', value: '[[tool.extra]]' });
            expect(tokenizeLine(rules, '# a note')).to.deep.include({ type: 'comment', value: '# a note' });

            const assignment = tokenizeLine(rules, 'numpy.version = ">=2.0"');
            expect(assignment[0]).to.deep.equal({ type: 'key', value: 'numpy.version' });
            expect(assignment.some(token => token.type === 'string' && token.value === '">=2.0"'))
                .to.equal(true);

            expect(tokenizeLine(rules, 'flag = true')).to.deep.include({ type: 'keyword', value: 'true' });
            expect(tokenizeLine(rules, 'count = 42')).to.deep.include({ type: 'number', value: '42' });
            expect(tokenizeLine(rules, 'when = 1979-05-27T07:32:00Z'))
                .to.deep.include({ type: 'number', value: '1979-05-27T07:32:00Z' });
        });

        it('should not register the language again when the dialog is reopened', function() {
            const monaco = stubMonaco();
            const dialog = loadDialog({
                monaco: monaco,
                jqueryValues: { '#node-config-input-definitionMode': 'toml' }
            });
            dialog.registered.oneditprepare.call({ id: 'node-1', definitionMode: 'toml' });
            dialog.registered.oneditprepare.call({ id: 'node-1', definitionMode: 'toml' });

            expect(monaco.calls.register).to.equal(1);
        });

        it('should leave an existing TOML language alone', function() {
            // a future Node-RED that bundles TOML itself must win
            const monaco = stubMonaco();
            const originalGetLanguages = monaco.languages.getLanguages;
            monaco.languages.getLanguages = function() {
                return originalGetLanguages().concat([{ id: 'toml' }]);
            };
            const dialog = loadDialog({
                monaco: monaco,
                jqueryValues: { '#node-config-input-definitionMode': 'toml' }
            });
            dialog.registered.oneditprepare.call({ id: 'node-1', definitionMode: 'toml' });

            expect(monaco.calls.register).to.equal(0);
            expect(dialog.editorOptions.mode).to.equal('ace/mode/toml');
        });
    });

    describe('without a code editor', function() {
        it('should not touch the editors when the manifest is not being edited', function() {
            const monaco = stubMonaco();
            const dialog = loadDialog({
                monaco: monaco,
                jqueryValues: { '#node-config-input-definitionMode': 'simple' }
            });
            dialog.registered.oneditprepare.call({ id: 'node-1', definitionMode: 'simple' });

            // the simple list has no manifest editor, so nothing is registered
            expect(dialog.editorOptions).to.equal(undefined);
            expect(monaco.calls.register).to.equal(0);
        });
    });
});
