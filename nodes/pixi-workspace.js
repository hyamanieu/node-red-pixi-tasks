// pixi-workspace node - configuration node for pixi workspaces
// Manages pixi-based workspaces and their persistent Python worker processes

const path = require('path');
const fs = require('fs');
const WorkerManager = require('../lib/worker');
const ProjectManager = require('../lib/project-manager');

module.exports = function(RED) {
    // Node modules are loaded before Node-RED reads the flows, so this is the
    // place to make the on-disk workspaces count: every workspace folder under
    // the workspaces directory is represented exactly once as a
    // config node in the flow file, even if the host (e.g. a container) was
    // recreated and the flow file lost them. Never let this break startup.
    try {
        const reconciled = ProjectManager.reconcileFlowsFile(RED.settings || {});
        if (reconciled.added > 0) {
            console.log(`[pixi-workspace] Restored ${reconciled.added} workspace configuration node(s) from existing environments on disk`);
        }
    } catch (err) {
        console.warn(`[pixi-workspace] Could not reconcile environments with the flow file: ${err.message}`);
    }

    /**
     * Editor support for direct manifest editing: hand back the pixi.toml the
     * workspace already has, so switching the node to manifest mode shows the
     * file that is really in use instead of an empty editor. When the workspace
     * does not exist yet, render a starter manifest from the node's dependency
     * list instead.
     */
    if (RED.httpAdmin && typeof RED.httpAdmin.get === 'function') {
        const manifestHandlers = [];
        if (RED.auth && typeof RED.auth.needsPermission === 'function') {
            manifestHandlers.push(RED.auth.needsPermission('pixi-workspace.read'));
        }
        manifestHandlers.push(function(req, res) {
            try {
                const name = typeof req.query.name === 'string' ? req.query.name : '';
                const nodeId = typeof req.query.nodeId === 'string' ? req.query.nodeId : '';
                const dependencies = typeof req.query.dependencies === 'string'
                    ? req.query.dependencies.split('\n').map(dep => dep.trim()).filter(dep => dep.length > 0)
                    : [];
                const projectDir = ProjectManager.findWorkspaceDirFor({ nodeId, name, dependencies });
                const manifest = projectDir ? ProjectManager.readManifest(projectDir) : null;
                if (manifest !== null) {
                    res.json({ source: 'workspace', manifest: manifest });
                } else {
                    res.json({ source: 'template', manifest: ProjectManager.renderManifest(name, dependencies) });
                }
            } catch (err) {
                res.status(500).json({ error: err.message });
            }
        });
        RED.httpAdmin.get('/pixi-workspaces/manifest', ...manifestHandlers);
    }

    /**
     * Workspace Configuration Node
     * Defines a workspace by listing dependencies or by writing its manifest, and
     * manages the pixi project and the Python worker behind it
     */
    function PixiWorkspaceNode(config) {
        RED.nodes.createNode(this, config);

        // Store configuration
        this.name = config.name || '';
        this.dependencies = config.dependencies || '';
        // How the environment is defined: 'simple' lists the packages, 'toml'
        // holds the complete pixi.toml manifest the user wrote
        this.definitionMode = config.definitionMode === 'toml' ? 'toml' : 'simple';
        this.manifest = typeof config.manifest === 'string' ? config.manifest : '';
        // Files the workspace owns, carried by the node so the flow is their
        // source of truth: a Rust crate, a script, a config file. Each entry is
        // { path, content } relative to the workspace folder.
        this.files = Array.isArray(config.files)
            ? config.files.filter(file => file && typeof file.path === 'string' && file.path.trim().length > 0)
                .map(file => ({ path: file.path.trim(), content: typeof file.content === 'string' ? file.content : '' }))
            : [];
        this.environment = config.environment || 'default';
        this.startupTimeout = parseInt(config.startupTimeout) || 120000;
        // How the worker executes calls: 'auto' lets the worker choose from
        // the interpreter (threads on no-GIL builds, processes on GIL builds).
        // 'deactivated' runs no worker at all, for a workspace whose
        // environment has no Python interpreter (a Rust-only environment, for
        // instance): pixi-run nodes still work, python-function nodes do not.
        this.workerMode = ['auto', 'threads', 'processes', 'sequential', 'deactivated'].includes(config.workerMode)
            ? config.workerMode
            : 'auto';
        
        // Internal: the generated project directory
        this.projectDir = null;

        // Worker manager instance
        this.workerManager = null;
        
        // Node status tracking
        this.workerStatus = 'initializing';

        // Validate configuration and create project directory (async)
        const node = this;
        this.validateConfig().then(function(isValid) {
            if (!isValid) {
                return;
            }
            if (node.workerMode === 'deactivated') {
                // Nothing to supervise: the environment is installed and
                // ready, and only pixi-run nodes will use it
                node.workerStatus = 'ready';
                node.updateStatus();
                return;
            }
            node.createWorkerManager();
        }).catch(function(err) {
            node.error('Configuration validation failed: ' + err.message);
            node.workerStatus = 'error';
            node.updateStatus();
        });

        // Handle node close (redeploy or removal). Node-RED passes the
        // `removed` flag to close callbacks that declare two parameters:
        // removed=true only when the user deleted the node, false on
        // redeploy and shutdown.
        this.on('close', function(removed, done) {
            node.cleanup(removed, done);
        });
    }

    /**
     * Validate the configuration and create the project directory
     * @returns {Promise<boolean>} - true if valid
     */
    PixiWorkspaceNode.prototype.validateConfig = async function() {
        const useManifest = this.definitionMode === 'toml';

        // Check the field the chosen definition mode actually uses
        if (useManifest) {
            if (!this.manifest || this.manifest.trim().length === 0) {
                this.error(RED._('pixi-workspace.errors.noManifest', { defaultValue: 'A pixi.toml manifest is required when the workspace is defined by its manifest' }));
                this.workerStatus = 'error';
                return false;
            }
        } else if (!this.dependencies || this.dependencies.trim().length === 0) {
            this.error(RED._('pixi-workspace.errors.noDependencies', { defaultValue: 'At least one dependency is required' }));
            this.workerStatus = 'error';
            return false;
        }

        // Parse dependencies from newline-separated string. In manifest mode
        // they only name the workspace folder and seed the editor; which
        // packages get installed comes from the manifest itself.
        const deps = this.parseDependencies();

        if (!useManifest && deps.length === 0) {
            this.error(RED._('pixi-workspace.errors.invalidDependencies', { defaultValue: 'Invalid dependency specifications' }));
            this.workerStatus = 'error';
            return false;
        }

        try {
            // Create or update the environment's workspace. The workspace
            // folder is named after the user-given name of this node and is
            // persistent across restarts and redeploys. The node id lets
            // createProject detect a rename: the previous folder is renamed
            // instead of leaving an orphan behind.
            const projectOptions = { nodeId: this.id };
            if (useManifest) {
                projectOptions.manifest = this.manifest;
            }
            this.projectDir = await ProjectManager.createProject(this.name, deps, projectOptions);
            // The node also carries the program the environment runs: write
            // those files into the workspace, so editing them is editing the
            // flow rather than a folder on the host. A file whose content did
            // not change is left alone, keeping builds incremental.
            const previousFiles = (ProjectManager.readWorkspaceMeta(this.projectDir) || {}).files;
            if (this.files.length > 0 || (Array.isArray(previousFiles) && previousFiles.length > 0)) {
                // A row the user removed takes its file with it, so old sources
                // cannot keep compiling behind the flow
                const removed = await ProjectManager.removeProjectFiles(this.projectDir, previousFiles, this.files);
                if (removed.length > 0) {
                    this.log(`Removed ${removed.join(', ')} from ${this.projectDir}`);
                }
                const result = await ProjectManager.writeWorkspaceFiles(this.projectDir, this.files);
                if (result.written.length > 0) {
                    this.log(`Wrote ${result.written.join(', ')} into ${this.projectDir}`);
                }
            }
            // Record which config node owns the workspace, so the workspace can
            // be represented as a config node again if the flow file is lost
            await ProjectManager.saveWorkspaceMeta(this.projectDir, {
                id: this.id,
                name: this.name,
                dependencies: deps,
                definitionMode: this.definitionMode,
                manifest: this.manifest,
                files: this.files,
                environment: this.environment,
                startupTimeout: this.startupTimeout,
                workerMode: this.workerMode
            });
            if (this.removed) {
                // The node was deleted while the workspace was being created:
                // remove the folder again so the environment is definitely gone
                await ProjectManager.cleanupProject(this.projectDir);
                this.projectDir = null;
                this.workerStatus = 'stopped';
                return false;
            }
            if (useManifest) {
                this.log(`Workspace ready at ${this.projectDir} (environment ${this.environment}, defined by its pixi.toml manifest)`);
            } else {
                this.log(`Workspace ready at ${this.projectDir} (environment ${this.environment}, dependencies: ${deps.join(', ')})`);
            }
            this.workerStatus = 'valid';
            return true;
        } catch (err) {
            this.error((RED._('pixi-workspace.errors.projectCreationFailed', { defaultValue: 'Failed to create project' })) + ': ' + err.message);
            this.workerStatus = 'error';
            return false;
        }
    };
    
    /**
     * Parse dependencies from newline-separated string
     * @returns {string[]} - Array of dependency specifications
     */
    PixiWorkspaceNode.prototype.parseDependencies = function() {
        if (!this.dependencies) {
            return [];
        }
        
        return this.dependencies
            .split('\n')
            .map(dep => dep.trim())
            .filter(dep => dep.length > 0);
    };

    /**
     * Check if configuration is valid
     * @returns {boolean}
     */
    PixiWorkspaceNode.prototype.isValid = function() {
        return this.workerStatus === 'valid' || this.workerStatus === 'ready' || this.workerStatus === 'starting';
    };

    /**
     * Create the worker manager instance
     */
    PixiWorkspaceNode.prototype.createWorkerManager = function() {
        this.workerManager = new WorkerManager({
            projectDir: this.projectDir,
            environment: this.environment,
            startupTimeout: this.startupTimeout,
            workerMode: this.workerMode
        });

        // Set up worker event listeners
        const node = this;
        this.workerManager.addListener(function(event, args) {
            node.handleWorkerEvent(event, args);
        });

        // Start the worker
        this.startWorker();
    };

    /**
     * Start the worker process
     */
    PixiWorkspaceNode.prototype.startWorker = function() {
        if (!this.workerManager) {
            return;
        }

        this.workerStatus = 'starting';
        this.updateStatus();

        const node = this;
        this.workerManager.start().then(function() {
            if (node.removed) {
                // The node was deleted while the worker was starting
                return;
            }
            node.workerStatus = 'ready';
            node.updateStatus();
        }).catch(function(err) {
            if (node.removed) {
                return;
            }
            node.workerStatus = 'error';
            node.error((RED._('pixi-workspace.errors.workerStartFailed', { defaultValue: 'Worker start failed' })) + ': ' + err.message);
            node.updateStatus();
        });
    };

    /**
     * Handle worker events
     * @param {string} event - event name
     * @param {...any} args - event arguments
     */
    PixiWorkspaceNode.prototype.handleWorkerEvent = function(event, args) {
        switch (event) {
            case 'ready':
                this.workerStatus = 'ready';
                this.updateStatus();
                break;
            case 'error':
                this.workerStatus = 'error';
                this.error(args);
                this.updateStatus();
                break;
            case 'stopped':
                this.workerStatus = 'stopped';
                this.updateStatus();
                break;
        }
    };

    /**
     * Update node status
     */
    PixiWorkspaceNode.prototype.updateStatus = function() {
        let statusText = '';
        let statusClass = '';

        if (!this.isValid()) {
            statusText = 'Invalid configuration';
            statusClass = 'red';
        } else {
            switch (this.workerStatus) {
                case 'starting':
                    statusText = 'Starting environment';
                    statusClass = 'yellow';
                    break;
                case 'ready':
                    statusText = this.workerMode === 'deactivated' ? 'Environment ready (no worker)' : 'Environment ready';
                    statusClass = 'green';
                    break;
                case 'error':
                    statusText = 'Environment error';
                    statusClass = 'red';
                    break;
                case 'stopped':
                    statusText = 'Environment stopped';
                    statusClass = 'grey';
                    break;
                default:
                    statusText = 'Initializing';
                    statusClass = 'yellow';
            }
        }

        this.status({ fill: statusClass, shape: 'dot', text: statusText });
    };

    /**
     * Get the worker manager
     * @returns {WorkerManager|null}
     */
    PixiWorkspaceNode.prototype.getWorkerManager = function() {
        return this.workerManager;
    };

    /**
     * Clean up resources
     * @param {boolean} [removed] - true when the node was deleted (not just
     *   redeployed or stopped); deleting the node deletes its environment
     * @param {Function} [done] - callback when done
     */
    PixiWorkspaceNode.prototype.cleanup = async function(removed, done) {
        const cleanupDone = () => {
            if (done) {
                done();
            }
        };

        try {
            if (removed) {
                this.removed = true;
            }
            if (this.workerManager) {
                await this.workerManager.stop();
                this.workerManager = null;
            }

            if (removed && this.projectDir) {
                // Deleting the config node deletes the environment: remove
                // the workspace folder, but only if this node owns it (a
                // different node with the same name may share the folder)
                const deps = this.parseDependencies();
                if (ProjectManager.isWorkspaceOwner(this.projectDir, this.id, this.name, deps)) {
                    await ProjectManager.cleanupProject(this.projectDir);
                    this.log(`Deleted environment folder ${this.projectDir} (config node ${this.id} was removed)`);
                } else {
                    this.log(`Keeping ${this.projectDir}: owned by another config node`);
                }
            }
            // On redeploy/restart the workspace is persistent and named after
            // this node's name, so it is kept for reuse; only the worker
            // process is stopped above
            this.projectDir = null;

            this.workerStatus = 'stopped';
            this.updateStatus();
            cleanupDone();
        } catch (err) {
            this.error('Error during cleanup: ' + err.message);
            cleanupDone();
        }
    };
    RED.nodes.registerType("pixi-workspace", PixiWorkspaceNode);
};

