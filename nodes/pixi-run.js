// pixi-run node - execute commands inside a workspace's environment
// Executes commands via pixi run

const childProcess = require('child_process');
const path = require('path');
const { resolvePixiPath, isPixiAvailable, missingPixiMessage, isMissingExecutable } = require('../lib/pixi');

/**
 * Summarise a command's stderr for an error message
 *
 * A non-zero exit code on its own is not actionable, and the reason is
 * normally at the end of stderr: most tools print progress first and the
 * failure last. Returns '' when there is nothing to add.
 *
 * @param {string} stderr - collected stderr of the command
 * @returns {string} - the last few non-empty lines, capped in length
 */
function summariseStderr(stderr) {
    const lines = String(stderr || '')
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(line => line.length > 0);
    if (lines.length === 0) {
        return '';
    }
    const tail = lines.slice(-3).join(' | ');
    return tail.length > 500 ? '...' + tail.slice(-500) : tail;
}

module.exports = function(RED) {
    /**
     * Run Command Execution Node
     * Executes commands via pixi run
     */
    function PixiRunNode(config) {
        RED.nodes.createNode(this, config);

        // Store configuration
        this.name = config.name || '';
        this.workspace = config.workspace || '';
        this.command = config.command || '';
        this.args = config.args || '';
        // Whether the payload becomes arguments ('append', the default) or only
        // triggers the command ('ignore')
        this.payloadMode = config.payloadMode === 'ignore' ? 'ignore' : 'append';
        this.timeout = parseInt(config.timeout) || 30000;

        // Get the workspace config node
        this.workspaceNode = RED.nodes.getNode(this.workspace);

        // Node status
        this.nodeStatus = 'initializing';

        // Timer of the waitForWorkspace poll, cleared on close
        this.workspacePollTimer = null;

        // Commands currently running, as {child, timer} records, so close can
        // kill them instead of orphaning child processes
        this.activeProcesses = new Set();

        // Validate configuration. The workspace config node is constructed
        // before this node but sets up its environment asynchronously, so a
        // not-yet-valid workspace is not an error here: wait for it (like
        // pixi-python does) instead of logging an error on every restart.
        // Only a missing workspace node or a missing command is an error now;
        // handleInput re-checks the workspace when a message actually arrives.
        if (!this.workspaceNode) {
            this.error(RED._('pixi-run.errors.invalidWorkspace', { defaultValue: 'Invalid workspace configuration' }));
            this.nodeStatus = 'error';
            this.updateStatus();
        } else if (!this.command) {
            this.error(RED._('pixi-run.errors.noCommand', { defaultValue: 'Command is required' }));
            this.nodeStatus = 'error';
            this.updateStatus();
        } else {
            this.waitForWorkspace();
        }

        // Handle input messages
        const node = this;
        this.on('input', function(msg) {
            node.handleInput(msg);
        });

        // Handle node close
        this.on('close', function(done) {
            node.cleanup(done);
        });
    }

    /**
     * Wait for the workspace config node to finish its asynchronous setup,
     * then mark this node ready. The workspace node may still be initializing
     * when this node is constructed (config nodes are built first, their setup
     * resolves later), so poll instead of failing; if the workspace reports
     * an error, surface it here.
     */
    PixiRunNode.prototype.waitForWorkspace = function() {
        const node = this;
        const timeoutMs = (node.workspaceNode && node.workspaceNode.startupTimeout) || 120000;
        const deadline = Date.now() + timeoutMs;

        const check = function() {
            if (!node.workspaceNode) {
                node.nodeStatus = 'error';
                node.error(RED._('pixi-run.errors.invalidWorkspace', { defaultValue: 'Invalid workspace configuration' }));
                node.updateStatus();
                return;
            }
            if (node.workspaceNode.isValid() && node.workspaceNode.projectDir) {
                node.nodeStatus = 'ready';
                node.updateStatus();
                return;
            }
            if (node.workspaceNode.workerStatus === 'error') {
                node.nodeStatus = 'error';
                node.error(RED._('pixi-run.errors.invalidWorkspace', { defaultValue: 'Invalid workspace configuration' }));
                node.updateStatus();
                return;
            }
            if (Date.now() < deadline) {
                node.workspacePollTimer = setTimeout(check, 500);
            } else {
                node.nodeStatus = 'error';
                node.error(RED._('pixi-run.errors.invalidWorkspace', { defaultValue: 'Invalid workspace configuration' }));
                node.updateStatus();
            }
        };
        check();
    };

    /**
     * Handle input message
     * @param {object} msg - input message
     */
    PixiRunNode.prototype.handleInput = function(msg) {
        const node = this;

        // Check if we have a valid environment
        if (!node.workspaceNode || !node.workspaceNode.isValid()) {
            const err = new Error(RED._('pixi-run.errors.invalidWorkspace', { defaultValue: 'Invalid workspace configuration' }));
            node.error(err, msg);
            return;
        }

        if (!node.command) {
            const err = new Error(RED._('pixi-run.errors.noCommand', { defaultValue: 'Command is required' }));
            node.error(err, msg);
            return;
        }

        node.nodeStatus = 'running';
        node.updateStatus();

        // Parse fixed args (comma-separated string)
        const fixedArgs = node.args
            .split(',')
            .map(arg => arg.trim())
            .filter(arg => arg.length > 0);

        // Build the argument list based on payload type
        let processArgs = [];

        if (node.payloadMode === 'ignore') {
            // The payload triggered the command but says nothing to it: a
            // report from an upstream node, a button press, a timestamp
            processArgs = [];
        } else if (Array.isArray(msg.payload)) {
            // Array payload: each element becomes a positional argument
            processArgs = msg.payload.map(arg => String(arg));
        } else if (typeof msg.payload === 'object' && msg.payload !== null) {
            // Object payload: pass as single JSON string
            processArgs = [JSON.stringify(msg.payload)];
        } else if (msg.payload !== undefined && msg.payload !== null) {
            // Scalar payload: pass as string
            processArgs = [String(msg.payload)];
        }

        // Combine fixed args and payload args
        const allArgs = [...fixedArgs, ...processArgs];

        // Execute via pixi run
        const environment = node.workspaceNode.environment || 'default';
        const projectDir = node.workspaceNode.projectDir;

        // Get pixi path
        const pixiPath = resolvePixiPath();

        const pixiArgs = ['run', '-e', environment, '-x', node.command, ...allArgs];

        // Set PYTHONPATH to include the python directory
        const env = {
            ...process.env,
            PYTHONPATH: path.join(__dirname, '..', 'python')
        };

        node.log(`Executing: ${node.command} ${allArgs.join(' ')} in ${projectDir}`);

        const child = childProcess.spawn(pixiPath, pixiArgs, {
            cwd: projectDir,
            env,
            stdio: ['ignore', 'pipe', 'pipe']
        });
        const record = { child, timer: null };
        node.activeProcesses.add(record);

        // Set up timeout
        let timedOut = false;
        const timeoutMs = node.timeout === 0 ? 0 : node.timeout;

        if (timeoutMs > 0) {
            record.timer = setTimeout(() => {
                timedOut = true;
                child.kill();
                const err = new Error(`Command timed out after ${timeoutMs}ms`);
                err.name = 'TimeoutError';
                node.error(err, msg);
                node.nodeStatus = 'error';
                node.updateStatus();
            }, timeoutMs);
        }

        // Collect stdout and stderr
        let stdout = '';
        let stderr = '';

        child.stdout.on('data', (data) => {
            stdout += data.toString();
        });

        child.stderr.on('data', (data) => {
            stderr += data.toString();
        });

        child.on('close', (code) => {
            node.activeProcesses.delete(record);
            if (record.timer) {
                clearTimeout(record.timer);
            }

            if (timedOut) {
                return; // Already handled timeout
            }

            if (code === 0) {
                // Success - send stdout as payload
                const newMsg = { ...msg, payload: stdout.trim() };
                node.send(newMsg);
                node.nodeStatus = 'ready';
                node.updateStatus();
            } else {
                // Error - create error with exit code, and say why: most tools
                // (cargo, pip, python) print progress first and the actual
                // reason on the last lines of stderr, and without them the
                // message is just "exit code 101"
                const summary = summariseStderr(stderr);
                const err = new Error(`Command failed with exit code ${code}` + (summary ? `: ${summary}` : ''));
                err.exitCode = code;
                err.stderr = stderr;
                err.stdout = stdout;
                node.error(err, msg);
                node.nodeStatus = 'error';
                node.updateStatus();
            }
        });

        child.on('error', (err) => {
            node.activeProcesses.delete(record);
            if (record.timer) {
                clearTimeout(record.timer);
            }

            if (!timedOut) {
                // A spawn failure is the one error that never reaches stderr,
                // so say which executable is missing rather than "spawn ENOENT"
                node.error(isMissingExecutable(err) && !isPixiAvailable()
                    ? new Error(missingPixiMessage(pixiPath))
                    : err, msg);
                node.nodeStatus = 'error';
                node.updateStatus();
            }
        });
    };

    /**
     * Update node status display
     */
    PixiRunNode.prototype.updateStatus = function() {
        let statusText = '';
        let statusClass = '';

        switch (this.nodeStatus) {
            case 'initializing':
                statusText = 'Initializing';
                statusClass = 'yellow';
                break;
            case 'running':
                statusText = 'Running';
                statusClass = 'blue';
                break;
            case 'ready':
                statusText = 'Ready';
                statusClass = 'green';
                break;
            case 'error':
                statusText = 'Error';
                statusClass = 'red';
                break;
            default:
                statusText = 'Unknown';
                statusClass = 'grey';
        }

        this.status({ fill: statusClass, shape: 'dot', text: statusText });
    };

    /**
     * Clean up resources
     * @param {Function} [done] - callback when done
     */
    PixiRunNode.prototype.cleanup = function(done) {
        // Stop polling for the workspace if the node is closed mid-startup
        if (this.workspacePollTimer) {
            clearTimeout(this.workspacePollTimer);
            this.workspacePollTimer = null;
        }

        // Kill commands still running so no child process is left orphaned
        // when the node is closed (redeploy or deletion)
        for (const record of this.activeProcesses) {
            if (record.timer) {
                clearTimeout(record.timer);
            }
            record.child.kill();
        }
        this.activeProcesses.clear();

        if (done) {
            done();
        }
    };

    RED.nodes.registerType("pixi-run", PixiRunNode);
};

