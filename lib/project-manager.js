// lib/project-manager.js - Manage persistent pixi workspaces for pixi-workspace nodes

const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { resolvePixiPath } = require('./pixi');

// Workspaces being created or updated right now, keyed by workspace directory,
// so that concurrent deploys of the same environment run one pixi command
// sequence instead of racing each other
const inflightUpdates = new Map();

// Name of the metadata file stored inside each workspace folder. It records
// which pixi-workspace config node owns the workspace, so that on startup
// every workspace on disk can be represented exactly once as a config node
// even if the flow file was lost (e.g. the host container was recreated).
const WORKSPACE_META_FILE = '.node-red-workspace.json';

/**
 * Manages persistent pixi workspaces for pixi-workspace nodes
 *
 * The pixi root directory (NODE_RED_PIXI_ENV_DIR, or ~/.node-red-pixi/workspaces)
 * contains one folder per workspace, and each workspace corresponds to one
 * user-facing environment: one pixi-workspace configuration node. A workspace
 * folder is named after the environment's user-given name, so it is recognizable
 * on the host and stable across Node-RED restarts and redeploys; renaming the
 * config node renames the folder (see adoptExistingWorkspace). When the user
 * modifies an environment's dependencies, `pixi add` is run again on the same
 * workspace so the installed environment converges to the new dependency list.
 * Workspace folders are created and laid out by pixi itself: `pixi init` creates
 * the workspace, `pixi add` records the dependencies and resolves the environment.
 *
 * A workspace can instead be defined by the user writing its `pixi.toml`
 * directly (see syncWorkspaceFromManifest): the manifest is then the source of
 * truth, it is written to the workspace and installed with `pixi install`, and
 * the dependency list is only used to name the folder and to seed the editor.
 *
 * The workspaces on disk are the source of truth for which environments exist:
 * `reconcileFlowsFile()` runs before Node-RED loads the flows and makes sure each
 * workspace folder is represented exactly once as a pixi-workspace config node
 * in the flow file.
 */
class ProjectManager {
    /**
     * Get the pixi root directory that holds all managed workspaces
     * @returns {string}
     */
    static getPixiRootDir() {
        return process.env.NODE_RED_PIXI_ENV_DIR || path.join(os.homedir(), '.node-red-pixi', 'workspaces');
    }

    /**
     * Get the pixi executable path
     * @returns {string}
     */
    static getPixiPath() {
        return resolvePixiPath();
    }

    /**
     * Run a pixi command and wait for it to finish
     * @param {string[]} args - command arguments (e.g., ['init', 'my-workspace'])
     * @param {string} cwd - working directory to run the command in
     * @returns {Promise<void>} - rejects with pixi's output on failure
     */
    static runPixi(args, cwd) {
        const timeoutMs = parseInt(process.env.NODE_RED_PIXI_COMMAND_TIMEOUT, 10) || 600000;

        return new Promise((resolve, reject) => {
            const child = spawn(this.getPixiPath(), args, {
                cwd,
                stdio: ['ignore', 'pipe', 'pipe']
            });

            let stderr = '';
            const timer = setTimeout(function() {
                child.kill('SIGKILL');
                reject(new Error(`pixi ${args.join(' ')} timed out after ${timeoutMs}ms`));
            }, timeoutMs);

            child.stdout.on('data', function(data) {
                console.log(`[pixi ${args[0]}] ${data.toString().trim()}`);
            });
            child.stderr.on('data', function(data) {
                stderr += data.toString();
            });
            child.on('error', function(err) {
                clearTimeout(timer);
                reject(new Error(`Failed to run pixi ${args[0]}: ${err.message}`));
            });
            child.on('close', function(code) {
                clearTimeout(timer);
                if (code === 0) {
                    resolve();
                } else {
                    reject(new Error(`pixi ${args.join(' ')} exited with code ${code}: ${stderr.trim()}`));
                }
            });
        });
    }

    /**
     * Normalize a dependency list: drop blanks, trim, sort
     * @param {string[]} dependencies - Array of dependency specs
     * @returns {string[]}
     */
    static normalizeDependencies(dependencies = []) {
        return dependencies
            .filter(dep => dep && dep.trim().length > 0)
            .map(dep => dep.trim())
            .sort();
    }

    /**
     * Get the deterministic workspace folder name for an environment
     *
     * The folder is named after the name the user gave the environment, so the
     * same environment always maps to the same workspace folder, whatever its
     * current dependency list. Names that cannot be used as a folder name
     * (empty, or only unsafe characters such as '.' and '..') fall back to a
     * hash of the dependency list.
     *
     * @param {string} name - User-given name of the environment
     * @param {string[]} [dependencies] - Dependency specs, used only as fallback
     * @returns {string}
     */
    static getWorkspaceName(name, dependencies = []) {
        const sanitized = (name || '').replace(/[^a-zA-Z0-9._-]/g, '-');
        if (sanitized.length > 0 && sanitized !== '.' && sanitized !== '..' && !sanitized.startsWith('.')) {
            return sanitized;
        }
        const key = this.normalizeDependencies(dependencies).join('\n');
        const hash = crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
        return `node-red-pixi-workspace-${hash}`;
    }

    /**
     * Check whether a workspace directory has a pixi manifest
     * @param {string} projectDir - Path to the workspace directory
     * @returns {boolean}
     */
    static hasManifest(projectDir) {
        return fs.existsSync(path.join(projectDir, 'pixi.toml')) ||
               fs.existsSync(path.join(projectDir, 'pyproject.toml'));
    }

    /**
     * Path of the manifest of a workspace: pixi.toml, or pyproject.toml for
     * workspaces created with `pixi init --format pyproject`
     * @param {string} projectDir - Path to the workspace directory
     * @returns {string|null} - null when the folder has no manifest
     */
    static getManifestPath(projectDir) {
        if (!projectDir) {
            return null;
        }
        const tomlPath = path.join(projectDir, 'pixi.toml');
        if (fs.existsSync(tomlPath)) {
            return tomlPath;
        }
        const pyprojectPath = path.join(projectDir, 'pyproject.toml');
        if (fs.existsSync(pyprojectPath)) {
            return pyprojectPath;
        }
        return null;
    }

    /**
     * Read the manifest of a workspace, as text
     * @param {string} projectDir - Path to the workspace directory
     * @returns {string|null} - null when there is no readable manifest
     */
    static readManifest(projectDir) {
        const manifestPath = this.getManifestPath(projectDir);
        if (!manifestPath) {
            return null;
        }
        try {
            return fs.readFileSync(manifestPath, 'utf8');
        } catch (err) {
            return null;
        }
    }

    /**
     * Check whether a project file entry would replace a file the workspace
     * manages itself
     * @param {string} relativePath - path relative to the workspace folder
     * @returns {boolean}
     */
    static isManagedProjectFile(relativePath) {
        const normalized = String(relativePath).split(path.sep).join('/');
        return normalized === 'pixi.toml' ||
               normalized === 'pixi.lock' ||
               normalized === 'pyproject.toml' ||
               normalized === WORKSPACE_META_FILE;
    }

    /**
     * Resolve a user-supplied project file path inside a workspace folder
     *
     * Project files come from the node configuration, so they are untrusted:
     * anything absolute, or with a `..` segment, is refused rather than
     * written outside the workspace.
     *
     * @param {string} projectDir - Path to the workspace directory
     * @param {string} relativePath - path relative to the workspace folder
     * @returns {string|null} - absolute path, or null when it is not safe
     */
    static resolveProjectFilePath(projectDir, relativePath) {
        if (typeof relativePath !== 'string' || relativePath.trim().length === 0) {
            return null;
        }
        const normalized = relativePath.trim().replace(/\\/g, '/');
        if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
            return null;
        }
        const segments = normalized.split('/').filter(segment => segment.length > 0);
        if (segments.length === 0 || segments.indexOf('..') !== -1) {
            return null;
        }
        const rootDir = path.resolve(projectDir);
        const target = path.resolve(rootDir, ...segments);
        if (target !== rootDir && !target.startsWith(rootDir + path.sep)) {
            return null;
        }
        return target;
    }

    /**
     * Write the project files a workspace node carries into the workspace folder
     *
     * The node holds the program it runs (a Rust crate, for instance) so that
     * the flow is the source of truth for it, not a folder on the host. A file
     * whose content did not change is not rewritten: its modification time
     * stays put, which is what keeps a build from recompiling on every deploy.
     *
     * @param {string} projectDir - Path to the workspace directory
     * @param {Array<{path: string, content: string}>} files - project files
     * @returns {Promise<{written: string[], unchanged: string[]}>}
     * @throws when a path escapes the workspace or names a managed file
     */
    static async writeWorkspaceFiles(projectDir, files = []) {
        const written = [];
        const unchanged = [];
        for (const file of Array.isArray(files) ? files : []) {
            if (!file || typeof file.path !== 'string' || file.path.trim().length === 0) {
                continue;
            }
            const relative = file.path.trim().replace(/\\/g, '/');
            const target = this.resolveProjectFilePath(projectDir, relative);
            if (target === null) {
                throw new Error(`Invalid project file path "${relative}": it must stay inside the workspace folder`);
            }
            if (this.isManagedProjectFile(relative)) {
                throw new Error(`"${relative}" is managed by the workspace and cannot be a project file`);
            }
            const content = typeof file.content === 'string' ? file.content : '';
            let current = null;
            try {
                current = fs.readFileSync(target, 'utf8');
            } catch (err) {
                current = null;
            }
            if (current === content) {
                unchanged.push(relative);
                continue;
            }
            await fs.promises.mkdir(path.dirname(target), { recursive: true });
            await fs.promises.writeFile(target, content, 'utf8');
            written.push(relative);
        }
        return { written, unchanged };
    }

    /**
     * Remove project files the node no longer carries
     *
     * Only files this node wrote are considered — they come from the metadata
     * of the previous deploy — and only ones that resolve inside the workspace,
     * so a stale source file does not keep compiling after its row was deleted.
     *
     * @param {string} projectDir - Path to the workspace directory
     * @param {Array<{path: string, content: string}>} previousFiles - files the node carried before
     * @param {Array<{path: string, content: string}>} currentFiles - files the node carries now
     * @returns {Promise<string[]>} - the paths that were removed
     */
    static async removeProjectFiles(projectDir, previousFiles = [], currentFiles = []) {
        const keep = new Set();
        for (const file of Array.isArray(currentFiles) ? currentFiles : []) {
            if (file && typeof file.path === 'string' && file.path.trim().length > 0) {
                keep.add(file.path.trim().replace(/\\/g, '/'));
            }
        }
        const removed = [];
        for (const file of Array.isArray(previousFiles) ? previousFiles : []) {
            const relative = (file && typeof file.path === 'string') ? file.path.trim().replace(/\\/g, '/') : '';
            if (relative.length === 0 || keep.has(relative) || this.isManagedProjectFile(relative)) {
                continue;
            }
            const target = this.resolveProjectFilePath(projectDir, relative);
            if (target === null) {
                continue;
            }
            try {
                await fs.promises.rm(target, { force: true });
                removed.push(relative);
            } catch (err) {
                // A file we cannot remove is worth a log line, not a failed deploy
                console.warn(`[project-manager] Could not remove stale project file ${relative}: ${err.message}`);
            }
        }
        return removed;
    }

    /**
     * Get the pixi platform name of the host running Node-RED
     * @returns {string} - e.g. 'linux-64'
     */
    static getHostPlatform() {
        if (process.platform === 'linux') {
            return process.arch === 'arm64' ? 'linux-aarch64' : 'linux-64';
        }
        if (process.platform === 'darwin') {
            return process.arch === 'arm64' ? 'osx-arm64' : 'osx-64';
        }
        if (process.platform === 'win32') {
            return 'win-64';
        }
        return 'linux-64';
    }

    /**
     * Render a starter manifest for a workspace, so that switching to direct
     * manifest editing does not start from an empty editor: the dependency
     * list of the node is carried over, and python is added when the list has
     * none, because the worker needs an interpreter in the environment.
     * @param {string} name - User-given name of the environment
     * @param {string|string[]} [dependencies] - Dependency specs of the node
     * @returns {string} - pixi.toml content
     */
    static renderManifest(name, dependencies = []) {
        const deps = this.parseDependencyList(dependencies);
        const quote = function(text) { return String(text).replace(/"/g, '\\"'); };
        const lines = ['[workspace]'];
        if (name && String(name).trim().length > 0) {
            lines.push(`name = "${quote(String(name).trim())}"`);
        }
        lines.push(
            'channels = ["conda-forge"]',
            `platforms = ["${this.getHostPlatform()}"]`,
            '',
            '[dependencies]'
        );
        let hasPython = false;
        for (const dep of deps) {
            const match = /^([A-Za-z0-9_.\-]+)\s*(.*)$/.exec(dep);
            if (!match) {
                continue;
            }
            const key = match[1];
            // `numpy>=2.0` is a dependency line in the node, `numpy = ">=2.0"`
            // in the manifest: split name from spec, dropping a leading `=`
            const spec = match[2].replace(/^=+/, '').trim();
            if (/^python(-freethreading)?$/.test(key)) {
                hasPython = true;
            }
            lines.push(`${key} = "${quote(spec.length > 0 ? spec : '*')}"`);
        }
        if (!hasPython) {
            lines.push('python = "*"');
        }
        lines.push('');
        return lines.join('\n');
    }

    /**
     * Path of the metadata file inside a workspace directory
     * @param {string} projectDir - Path to the workspace directory
     * @returns {string}
     */
    static getWorkspaceMetaPath(projectDir) {
        return path.join(projectDir, WORKSPACE_META_FILE);
    }

    /**
     * Record which pixi-workspace config node owns a workspace, so the
     * workspace can be represented as a config node again after a restart
     * that lost the flow file
     * @param {string} projectDir - Path to the workspace directory
     * @param {object} meta - { id, name, dependencies, environment, startupTimeout, workerMode }
     * @returns {Promise<object>} - the metadata that was written
     */
    static async saveWorkspaceMeta(projectDir, meta) {
        const data = Object.assign({}, meta, { updatedAt: new Date().toISOString() });
        await fs.promises.writeFile(this.getWorkspaceMetaPath(projectDir), JSON.stringify(data, null, 2) + '\n', 'utf8');
        return data;
    }

    /**
     * Read the metadata file of a workspace, if present and well-formed
     * @param {string} projectDir - Path to the workspace directory
     * @returns {object|null}
     */
    static readWorkspaceMeta(projectDir) {
        try {
            const meta = JSON.parse(fs.readFileSync(this.getWorkspaceMetaPath(projectDir), 'utf8'));
            return (meta && typeof meta === 'object') ? meta : null;
        } catch (err) {
            return null;
        }
    }

    /**
     * List all workspaces that exist on disk inside the pixi root directory
     *
     * Each workspace is one folder with a pixi manifest. The workspaces on
     * disk are the source of truth for which environments exist: whatever
     * happened to the host (e.g. a recreated container), every workspace
     * folder must still be represented as a config node.
     *
     * @returns {Array<{name: string, dir: string, meta: object|null}>} - sorted by folder name
     */
    static listWorkspaces() {
        const rootDir = this.getPixiRootDir();
        let entries;
        try {
            entries = fs.readdirSync(rootDir, { withFileTypes: true });
        } catch (err) {
            // No pixi root yet: no workspaces
            return [];
        }
        const workspaces = [];
        for (const entry of entries) {
            if (!entry.isDirectory() || entry.name.startsWith('.')) {
                continue;
            }
            const dir = path.join(rootDir, entry.name);
            if (!this.hasManifest(dir)) {
                continue;
            }
            workspaces.push({ name: entry.name, dir, meta: this.readWorkspaceMeta(dir) });
        }
        workspaces.sort(function(a, b) { return a.name < b.name ? -1 : (a.name > b.name ? 1 : 0); });
        return workspaces;
    }

    /**
     * Best-effort recovery of the dependency list of a workspace from its
     * pixi manifest, used for workspaces that predate the metadata file
     * @param {string} projectDir - Path to the workspace directory
     * @returns {string[]} - dependency specs found in the [dependencies] table
     */
    static parseDependenciesFromManifest(projectDir) {
        const tomlPath = path.join(projectDir, 'pixi.toml');
        if (!fs.existsSync(tomlPath)) {
            return [];
        }
        let text;
        try {
            text = fs.readFileSync(tomlPath, 'utf8');
        } catch (err) {
            return [];
        }
        const deps = [];
        let section = '';
        for (const rawLine of text.split('\n')) {
            const line = rawLine.trim();
            if (line.length === 0 || line.startsWith('#')) {
                continue;
            }
            const header = /^\[\[?([^\]]+)\]?\]$/.exec(line);
            if (header) {
                section = header[1].trim();
                continue;
            }
            if (section !== 'dependencies') {
                continue;
            }
            const kv = /^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/.exec(line);
            if (!kv) {
                continue;
            }
            const key = kv[1];
            const value = kv[2].trim();
            // join as `key=spec`, unless the spec already starts with a match
            // operator (`numpy = ">=2.0"` means `numpy>=2.0`)
            const join = function(spec) {
                if (spec.length === 0) {
                    return key;
                }
                return /^[<>=!~]/.test(spec) ? `${key}${spec}` : `${key}=${spec}`;
            };
            const quoted = /^"([^"]*)"|^'([^']*)'/.exec(value);
            if (quoted) {
                deps.push(join(quoted[1] !== undefined ? quoted[1] : quoted[2]));
            } else if (value.startsWith('{')) {
                // inline table, e.g. numpy = { version = ">=2", channel = "..." }
                const vm = /version\s*=\s*"([^"]*)"/.exec(value);
                deps.push(vm && vm[1] ? join(vm[1]) : key);
            } else {
                deps.push(join(value));
            }
        }
        return deps;
    }

    /**
     * Parse a node's dependencies field (newline-separated string or array)
     * @param {string|string[]} dependencies
     * @returns {string[]}
     */
    static parseDependencyList(dependencies) {
        if (Array.isArray(dependencies)) {
            return dependencies.filter(dep => dep && String(dep).trim().length > 0).map(dep => String(dep).trim());
        }
        if (typeof dependencies === 'string') {
            return dependencies.split('\n').map(dep => dep.trim()).filter(dep => dep.length > 0);
        }
        return [];
    }

    /**
     * Check whether a pixi-workspace flow entry represents a workspace folder
     * @param {object} node - flow entry of type pixi-workspace
     * @param {{name: string, meta: object|null}} workspace - entry from listWorkspaces()
     * @returns {boolean}
     */
    static nodeRepresentsWorkspace(node, workspace) {
        if (workspace.meta && workspace.meta.id && node.id === workspace.meta.id) {
            return true;
        }
        const folderName = this.getWorkspaceName(node.name || '', this.parseDependencyList(node.dependencies));
        if (folderName === workspace.name) {
            return true;
        }
        // Folders created by older versions were named node-red-pixi-workspace-<node id>
        return workspace.name === `node-red-pixi-workspace-${node.id}`;
    }

    /**
     * Make sure every workspace on disk is represented exactly once as a
     * pixi-workspace config node in a flow configuration
     *
     * Pure function: given the flows array and the workspaces from
     * listWorkspaces(), return a new flows array in which each workspace has
     * exactly one config node. Existing nodes are kept (matched by metadata id,
     * by the folder name derived from the node's name, or by the legacy
     * node-id-based folder name); missing ones are appended; duplicates are
     * dropped, keeping the metadata-id match or the first one.
     *
     * @param {object[]} flows - the flow configuration (array of node entries)
     * @param {Array<{name: string, dir: string, meta: object|null}>} workspaces
     * @returns {object[]} - the reconciled flow configuration
     */
    static reconcileFlows(flows, workspaces) {
        if (!Array.isArray(flows) || !Array.isArray(workspaces)) {
            return flows;
        }
        const usedIds = new Set(flows.map(n => n && n.id).filter(Boolean));
        const representedBy = new Map(); // workspace name -> kept node id
        const dropIds = new Set();
        for (const workspace of workspaces) {
            const matches = flows.filter(n => n && n.type === 'pixi-workspace' && this.nodeRepresentsWorkspace(n, workspace));
            if (matches.length === 0) {
                continue;
            }
            const best = matches.find(n => workspace.meta && workspace.meta.id && n.id === workspace.meta.id) || matches[0];
            representedBy.set(workspace.name, best.id);
            for (const m of matches) {
                if (m.id !== best.id) {
                    dropIds.add(m.id);
                }
            }
        }
        const result = flows.filter(n => !(n && dropIds.has(n.id)));
        for (const workspace of workspaces) {
            if (representedBy.has(workspace.name)) {
                continue;
            }
            const meta = workspace.meta || {};
            const id = (meta.id && !usedIds.has(meta.id)) ? meta.id : crypto.randomBytes(8).toString('hex');
            usedIds.add(id);
            let deps = Array.isArray(meta.dependencies) ? meta.dependencies.slice() : [];
            if (deps.length === 0) {
                // Workspace predates the metadata file: recover the dependency
                // list from the pixi manifest as best as possible
                deps = this.parseDependenciesFromManifest(workspace.dir);
            }
            const restored = {
                id,
                type: 'pixi-workspace',
                name: meta.name || workspace.name,
                dependencies: deps.join('\n'),
                environment: meta.environment || 'default',
                startupTimeout: meta.startupTimeout || 120000,
                workerMode: meta.workerMode || 'auto'
            };
            // A workspace the user defines by editing its manifest directly is
            // restored with the manifest from disk, which is the source of truth
            const manifest = meta.definitionMode === 'toml' ? this.readManifest(workspace.dir) : null;
            if (manifest !== null) {
                restored.definitionMode = 'toml';
                restored.manifest = manifest;
            }
            // The program the environment runs lives in the node, so it comes
            // back with the rest of the node's configuration
            if (Array.isArray(meta.files) && meta.files.length > 0) {
                restored.files = meta.files;
            }
            result.push(restored);
        }
        return result;
    }

    /**
     * Resolve the path of the Node-RED flows file, mimicking Node-RED's own
     * resolution (settings.flowFile relative to the user dir, or the
     * flows_<hostname>.json default)
     * @param {object} settings - RED.settings
     * @returns {string}
     */
    static getFlowsFilePath(settings = {}) {
        const userDir = settings.userDir || path.join(os.homedir(), '.node-red');
        let flowFile = settings.flowFile;
        if (flowFile === true) {
            flowFile = 'flows.json';
        }
        if (!flowFile || typeof flowFile !== 'string') {
            flowFile = 'flows_' + os.hostname() + '.json';
        }
        if (path.isAbsolute(flowFile)) {
            return flowFile;
        }
        if (flowFile.startsWith('./')) {
            return path.join(process.cwd(), flowFile);
        }
        if (fs.existsSync(path.join(process.cwd(), flowFile))) {
            return path.join(process.cwd(), flowFile);
        }
        return path.join(userDir, flowFile);
    }

    /**
     * Reconcile the on-disk workspaces with the flows file on disk
     *
     * Runs before Node-RED loads the flows (node modules are loaded first), so
     * workspaces survive whatever happened to the host: if the flow file lost
     * the pixi-workspace config nodes, they are added back here, exactly one
     * per workspace folder. Never throws; returns what happened.
     *
     * @param {object} settings - RED.settings (uses userDir and flowFile)
     * @returns {{added: number, removed: number}} - number of config nodes added/removed
     */
    static reconcileFlowsFile(settings = {}) {
        const empty = { added: 0, removed: 0 };
        if (settings.readOnly) {
            return empty;
        }
        let flowsPath;
        try {
            flowsPath = this.getFlowsFilePath(settings);
        } catch (err) {
            return empty;
        }
        let raw = null;
        try {
            raw = fs.readFileSync(flowsPath, 'utf8');
        } catch (err) {
            if (err.code !== 'ENOENT') {
                return empty;
            }
            // no flows file at all: recreate it from the workspaces on disk
        }
        let flows;
        if (raw === null) {
            flows = [];
        } else {
            try {
                flows = JSON.parse(raw);
            } catch (err) {
                return empty; // malformed flows file: leave it to Node-RED to report
            }
            if (!Array.isArray(flows)) {
                return empty;
            }
        }
        const workspaces = this.listWorkspaces();
        if (workspaces.length === 0) {
            return empty;
        }
        const reconciled = this.reconcileFlows(flows, workspaces);
        if (JSON.stringify(reconciled) === JSON.stringify(flows)) {
            return empty; // already exactly-once represented
        }
        fs.writeFileSync(flowsPath, JSON.stringify(reconciled, null, 4) + '\n', 'utf8');
        return { added: Math.max(0, reconciled.length - flows.length), removed: Math.max(0, flows.length - reconciled.length) };
    }

    /**
     * Find the workspace folders owned by a pixi-workspace config node
     *
     * Ownership comes from the workspace metadata (the node id recorded at
     * deploy); folders created by older versions are named
     * `node-red-pixi-workspace-<node id>`. Only folders that are workspaces
     * (they have a manifest) are considered.
     *
     * @param {string} nodeId - Id of the config node
     * @returns {string[]} - workspace directories owned by the node
     */
    static findWorkspaceDirsByNodeId(nodeId) {
        if (!nodeId) {
            return [];
        }
        const legacyName = `node-red-pixi-workspace-${nodeId}`;
        return this.listWorkspaces()
            .filter(ws => (ws.meta && ws.meta.id === nodeId) || ws.name === legacyName)
            .map(ws => ws.dir);
    }

    /**
     * Find the workspace folder a pixi-workspace config node uses, without
     * creating anything: by ownership metadata (the node id recorded at
     * deploy) when the node was already deployed, otherwise by the folder name
     * derived from the node's current name and dependencies.
     * @param {object} [options] - { nodeId, name, dependencies }
     * @returns {string|null} - workspace directory, or null when there is none
     */
    static findWorkspaceDirFor(options = {}) {
        if (options.nodeId) {
            const owned = this.findWorkspaceDirsByNodeId(options.nodeId);
            if (owned.length > 0) {
                return owned[0];
            }
        }
        const candidate = path.join(
            this.getPixiRootDir(),
            this.getWorkspaceName(options.name || '', this.parseDependencyList(options.dependencies || []))
        );
        return this.hasManifest(candidate) ? candidate : null;
    }

    /**
     * Adopt the workspace folder a config node already owns when its target
     * folder name changed (the user renamed the config node, or changed the
     * dependencies of an unnamed environment, which changes the hash-based
     * folder name): rename the old folder to the new name instead of creating
     * a second folder and leaving the old one behind (startup reconciliation
     * would resurrect the old folder as a duplicate config node).
     *
     * If the new folder already exists (another workspace uses that name), it
     * is not clobbered; the old folder is removed instead, so it is not left
     * orphaned on disk. Never touches anything outside the pixi root.
     *
     * @param {string} nodeId - Id of the config node being deployed
     * @param {string} newDir - target workspace directory for the node's current name
     * @returns {Promise<void>}
     */
    static async adoptExistingWorkspace(nodeId, newDir) {
        if (!nodeId) {
            return;
        }
        const rootDir = path.resolve(this.getPixiRootDir());
        const newResolved = path.resolve(newDir);
        if (path.dirname(newResolved) !== rootDir) {
            return;
        }
        const ownedDirs = this.findWorkspaceDirsByNodeId(nodeId)
            .map(dir => path.resolve(dir))
            .filter(dir => dir !== newResolved && path.dirname(dir) === rootDir);
        if (ownedDirs.length === 0) {
            return;
        }
        const newExists = fs.existsSync(newResolved);
        for (let i = 0; i < ownedDirs.length; i++) {
            const oldDir = ownedDirs[i];
            if (!newExists && i === 0) {
                try {
                    await fs.promises.rename(oldDir, newResolved);
                    console.log(`[project-manager] Renamed workspace folder ${oldDir} -> ${newResolved} (config node ${nodeId} was renamed)`);
                } catch (err) {
                    console.warn(`[project-manager] Could not rename ${oldDir} to ${newResolved}: ${err.message}`);
                }
            } else {
                // The new folder already exists (another workspace uses this
                // name), or there is more than one old folder: drop the old
                // one so reconciliation does not resurrect it as a duplicate
                await this.cleanupProject(oldDir);
                console.log(`[project-manager] Removed previous workspace folder ${oldDir} of config node ${nodeId} (now using ${newResolved})`);
            }
        }
    }

    /**
     * Create or update the pixi workspace of an environment
     *
     * The workspace is one folder inside the pixi root directory, named after
     * the environment's user-given name. A new workspace is created by
     * `pixi init`. The dependencies are then added with `pixi add` from inside
     * the workspace, which also resolves and installs the environment.
     * `pixi add` runs on every deploy, so a dependency the user added to the
     * environment is installed into the existing workspace; pixi treats
     * dependencies that are already present as a no-op.
     *
     * When `options.manifest` is given, the environment is defined by that
     * manifest instead: it is written to the workspace and installed, and the
     * dependency list is not used at all (see syncWorkspaceFromManifest).
     *
     * When `options.nodeId` is given and that config node already owns a
     * different workspace folder (the node was renamed), the old folder is
     * renamed to the new name first, so renaming a workspace does not leave
     * the previous folder behind.
     *
     * @param {string} name - User-given name of the environment; the workspace folder is named after it
     * @param {string[]} dependencies - Array of dependency specs (e.g., ["python=3.9", "numpy"])
     * @param {object} [options] - { nodeId } id of the calling config node, used to detect renames;
     *   { manifest } complete pixi.toml content, for workspaces the user defines directly
     * @returns {Promise<string>} - Path to the workspace directory
     */
    static async createProject(name, dependencies = [], options = {}) {
        const rootDir = this.getPixiRootDir();
        const projectDir = path.join(rootDir, this.getWorkspaceName(name, dependencies));
        // Reuse an in-flight create/update of the same workspace, if one is running
        if (inflightUpdates.has(projectDir)) {
            return inflightUpdates.get(projectDir);
        }
        const manifest = (typeof options.manifest === 'string' && options.manifest.trim().length > 0)
            ? options.manifest
            : null;
        if (manifest !== null) {
            console.log(`Creating/updating environment "${name}" at ${projectDir} from its pixi.toml manifest`);
        } else {
            console.log(`Creating/updating environment "${name}" at ${projectDir} with dependencies: ${dependencies.join(', ')}`);
        }
        const update = this.adoptExistingWorkspace(options.nodeId, projectDir)
            .then(() => manifest !== null
                ? this.syncWorkspaceFromManifest(projectDir, manifest)
                : this.syncWorkspace(rootDir, projectDir, dependencies))
            .finally(function() {
                inflightUpdates.delete(projectDir);
            });
        inflightUpdates.set(projectDir, update);
        return update;
    }

    /**
     * Bring a workspace in line with its dependency list
     * @param {string} rootDir - Path to the pixi root directory
     * @param {string} projectDir - Path to the workspace directory
     * @param {string[]} dependencies - Array of dependency specs
     * @returns {Promise<string>} - Path to the workspace directory
     */
    static async syncWorkspace(rootDir, projectDir, dependencies) {
        const workspaceExisted = this.hasManifest(projectDir);
        const deps = this.normalizeDependencies(dependencies);

        if (!workspaceExisted) {
            // Ensure the root exists; pixi manages everything inside it
            await fs.promises.mkdir(rootDir, { recursive: true });

            // Create the workspace; pixi owns the folder structure from here on
            await this.runPixi(['init', path.basename(projectDir)], rootDir);
        }

        // Add the dependencies from inside the workspace. On an existing
        // workspace this installs dependencies the user has added; pixi makes
        // it a no-op for dependencies that are already recorded.
        if (deps.length > 0) {
            try {
                await this.runPixi(['add'].concat(deps), projectDir);
            } catch (err) {
                if (!workspaceExisted) {
                    // Don't leave a half-built workspace behind on failure
                    console.warn(`[project-manager] pixi add failed for new workspace ${projectDir}, removing the half-built folder: ${err.message.split('\n')[0]}`);
                    await this.cleanupProject(projectDir);
                }
                // An existing workspace keeps its last working state
                throw err;
            }
        }

        return projectDir;
    }

    /**
     * Bring a workspace in line with a manifest the user wrote
     *
     * The manifest replaces whatever pixi generated before (`pixi init` writes
     * a default manifest, `pixi add` appends to it), so it is written to the
     * workspace as-is and installed with `pixi install`, which resolves and
     * installs it and writes the lockfile. `pixi add` is deliberately never
     * run here: it would rewrite the manifest the user is editing.
     *
     * A manifest that does not change is not rewritten, but the install still
     * runs, so a lockfile that disappeared is regenerated.
     *
     * @param {string} projectDir - Path to the workspace directory
     * @param {string} manifest - Complete pixi.toml content
     * @returns {Promise<string>} - Path to the workspace directory
     */
    static async syncWorkspaceFromManifest(projectDir, manifest) {
        const workspaceExisted = this.hasManifest(projectDir);
        const content = String(manifest).replace(/\r\n/g, '\n').replace(/\n*$/, '\n');

        // The workspace folder is created here and not by `pixi init`: pixi
        // only needs a manifest to install from, and running init first would
        // write a default manifest we would immediately overwrite
        await fs.promises.mkdir(projectDir, { recursive: true });

        const manifestPath = path.join(projectDir, 'pixi.toml');
        let current = null;
        try {
            current = fs.readFileSync(manifestPath, 'utf8');
        } catch (err) {
            current = null;
        }
        if (current !== content) {
            await fs.promises.writeFile(manifestPath, content, 'utf8');
        }

        try {
            await this.runPixi(['install'], projectDir);
        } catch (err) {
            if (!workspaceExisted) {
                // Don't leave a half-built workspace behind on failure
                console.warn(`[project-manager] pixi install failed for new workspace ${projectDir}, removing the half-built folder: ${err.message.split('\n')[0]}`);
                await this.cleanupProject(projectDir);
            }
            // An existing workspace keeps the manifest the user just saved, so
            // the failure is visible in the node status instead of silently
            // reverting their edit
            throw err;
        }

        return projectDir;
    }

    /**
     * Check whether a pixi-workspace config node owns a workspace folder,
     * i.e. whether deleting that node may delete the folder
     *
     * Ownership comes from the workspace's metadata file (the node id recorded
     * at deploy). For legacy folders without metadata, the folder name decides:
     * either the legacy `node-red-pixi-workspace-<node id>` name or the
     * name-derived folder. The folder must be a direct child of the pixi root.
     *
     * @param {string} projectDir - Path to the workspace directory
     * @param {string} nodeId - Id of the config node
     * @param {string} name - User-given name of the config node
     * @param {string[]} [dependencies] - Dependency specs of the config node
     * @returns {boolean}
     */
    static isWorkspaceOwner(projectDir, nodeId, name, dependencies = []) {
        if (!projectDir || !nodeId) {
            return false;
        }
        const rootDir = path.resolve(this.getPixiRootDir());
        const workspaceDir = path.resolve(projectDir);
        if (workspaceDir === rootDir || path.dirname(workspaceDir) !== rootDir) {
            return false;
        }
        const meta = this.readWorkspaceMeta(projectDir);
        if (meta && meta.id) {
            return meta.id === nodeId;
        }
        const base = path.basename(workspaceDir);
        return base === `node-red-pixi-workspace-${nodeId}` ||
               base === this.getWorkspaceName(name, dependencies);
    }

    /**
     * Remove a workspace directory
     *
     * Only removes folders this manager owns: one workspace folder directly
     * inside the pixi root directory. Anything else is refused. Workspaces
     * survive redeploys and restarts; the folder is deleted only when the
     * owning config node is deleted (see isWorkspaceOwner).
     *
     * @param {string} projectDir - Path to the workspace directory
     * @returns {Promise<void>}
     */
    static async cleanupProject(projectDir) {
        if (!projectDir) {
            return;
        }

        const rootDir = path.resolve(this.getPixiRootDir());
        const workspaceDir = path.resolve(projectDir);

        if (workspaceDir === rootDir || path.dirname(workspaceDir) !== rootDir) {
            console.warn(`[project-manager] Refusing to cleanup ${projectDir}: not a workspace inside the pixi root ${rootDir}`);
            return;
        }

        try {
            // Remove the workspace directory and all its contents
            await fs.promises.rm(workspaceDir, { recursive: true, force: true });
        } catch (err) {
            console.warn(`[project-manager] Failed to cleanup ${projectDir}: ${err.message}`);
        }
    }
}

module.exports = ProjectManager;
