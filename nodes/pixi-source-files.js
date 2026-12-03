// pixi-source-files node - write a workspace's src files from messages
// Source files stay flat: one plain file name per file, no package tree

const ProjectManager = require('../lib/project-manager');

/**
 * Check whether a content value asks for the file to be deleted
 * @param {string|Buffer} content - what to write
 * @returns {boolean} - true when the content is empty
 */
function isEmptyContent(content) {
    if (Buffer.isBuffer(content)) {
        return content.length === 0;
    }
    return content.length === 0;
}

module.exports = function(RED) {
    /**
     * Source Files Node
     * Writes msg.payload into the selected workspace's src folder under
     * msg.filename, and reports what the folder now holds
     */
    function PixiSourceFilesNode(config) {
        RED.nodes.createNode(this, config);

        this.name = config.name || '';
        this.workspace = config.workspace || '';

        // Get the workspace config node
        this.workspaceNode = RED.nodes.getNode(this.workspace);

        // Node status
        this.nodeStatus = 'initializing';

        // Timer of the waitForWorkspace poll, cleared on close
        this.workspacePollTimer = null;

        const node = this;

        // The workspace config node is constructed before this node but sets up
        // its environment asynchronously, so a not-yet-valid workspace is not an
        // error here: wait for it, like pixi-run does.
        if (!this.workspaceNode) {
            this.nodeStatus = 'error';
            this.error(RED._('pixi-source-files.errors.invalidWorkspace', { defaultValue: 'Invalid workspace configuration' }));
            this.updateStatus();
        } else {
            this.waitForWorkspace();
        }

        this.on('input', function(msg) {
            node.handleInput(msg);
        });

        this.on('close', function(done) {
            node.cleanup(done);
        });
    }

    /**
     * Wait for the workspace config node to finish its asynchronous setup
     */
    PixiSourceFilesNode.prototype.waitForWorkspace = function() {
        const node = this;
        const timeoutMs = (node.workspaceNode && node.workspaceNode.startupTimeout) || 120000;
        const deadline = Date.now() + timeoutMs;

        const check = function() {
            if (!node.workspaceNode) {
                node.nodeStatus = 'error';
                node.error(RED._('pixi-source-files.errors.invalidWorkspace', { defaultValue: 'Invalid workspace configuration' }));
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
                node.error(RED._('pixi-source-files.errors.invalidWorkspace', { defaultValue: 'Invalid workspace configuration' }));
                node.updateStatus();
                return;
            }
            if (Date.now() < deadline) {
                node.workspacePollTimer = setTimeout(check, 500);
            } else {
                node.nodeStatus = 'error';
                node.error(RED._('pixi-source-files.errors.invalidWorkspace', { defaultValue: 'Invalid workspace configuration' }));
                node.updateStatus();
            }
        };
        check();
    };

    /**
     * Turn the message into the list of files it describes
     *
     * Two shapes are accepted: an array of { filename, payload } entries, where
     * each entry names its own file, and a single string or Buffer, which is
     * written to the name in msg.filename. Everything is validated before the
     * first write, so a bad entry cannot leave a half-written set behind.
     *
     * @param {object} msg - input message
     * @param {string} projectDir - the workspace folder
     * @returns {Array<{filename: string, content: string|Buffer}>}
     * @throws on a payload or a file name that cannot be used
     */
    PixiSourceFilesNode.prototype.parseEntries = function(msg, projectDir) {
        const build = function(filename, content, source) {
            if (typeof filename !== 'string' || filename.trim().length === 0) {
                throw new Error(source + ' must name the file to write, as a plain file name such as main.py');
            }
            const name = filename.trim();
            if (ProjectManager.resolveSourceFile(projectDir, name) === null) {
                throw new Error('Invalid file name "' + name + '": src/ holds plain file names, not paths');
            }
            if (typeof content !== 'string' && !Buffer.isBuffer(content)) {
                throw new Error('The content of ' + name + ' must be a string or a Buffer');
            }
            return { filename: name, content: content };
        };

        const payload = msg.payload;

        if (Array.isArray(payload)) {
            // Every entry carries its own file name, so msg.filename is ignored
            return payload.map(function(entry, index) {
                const where = 'msg.payload[' + index + ']';
                if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
                    throw new Error(where + ' must be an object with a "filename" and a "payload"');
                }
                return build(entry.filename, entry.payload, where + '.filename');
            });
        }

        if (typeof payload === 'string' || Buffer.isBuffer(payload)) {
            return [build(msg.filename, payload, 'msg.filename')];
        }

        throw new Error('msg.payload must be a string, a Buffer, or an array of { filename, payload } objects');
    };

    /**
     * Write the files a message carries, then report what src/ holds
     * @param {object} msg - input message
     */
    PixiSourceFilesNode.prototype.handleInput = async function(msg) {
        const node = this;

        if (!node.workspaceNode || !node.workspaceNode.isValid() || !node.workspaceNode.projectDir) {
            node.error(new Error(RED._('pixi-source-files.errors.invalidWorkspace', { defaultValue: 'Invalid workspace configuration' })), msg);
            return;
        }

        const projectDir = node.workspaceNode.projectDir;

        let entries = [];
        try {
            entries = node.parseEntries(msg, projectDir);
        } catch (err) {
            node.error(err, msg);
            return;
        }

        const written = [];
        const deleted = [];
        try {
            for (const entry of entries) {
                if (isEmptyContent(entry.content)) {
                    // An empty content is how a flow removes a file it used to write
                    if (await ProjectManager.deleteSourceFile(projectDir, entry.filename)) {
                        deleted.push(entry.filename);
                    }
                    continue;
                }
                const status = await ProjectManager.writeSourceFile(projectDir, entry.filename, entry.content);
                written.push({ filename: entry.filename, status: status });
            }
        } catch (err) {
            node.error(err, msg);
            return;
        }

        const statuses = new Map(written.map(entry => [entry.filename, entry.status]));
        let files = [];
        try {
            const listed = await ProjectManager.listSourceFiles(projectDir);
            files = listed.map(file => ({
                filename: file.filename,
                created: file.created,
                modified: file.modified,
                // 'created' and 'modified' are this message's doing; everything
                // else in the folder was already there and stays as it is
                status: statuses.get(file.filename) || 'unchanged'
            }));
        } catch (err) {
            node.error(err, msg);
            return;
        }

        msg.payload = {
            files: files,
            workspace: node.workspaceNode.name || '',
            deleted: deleted
        };

        const changed = written.filter(entry => entry.status !== 'unchanged').length;
        if (changed > 0 || deleted.length > 0) {
            node.status({ fill: 'green', shape: 'dot', text: changed + ' written, ' + deleted.length + ' deleted' });
        } else {
            node.status({ fill: 'green', shape: 'dot', text: files.length + ' files, unchanged' });
        }

        node.send(msg);
    };

    /**
     * Update node status display
     */
    PixiSourceFilesNode.prototype.updateStatus = function() {
        let statusText = '';
        let statusClass = '';

        switch (this.nodeStatus) {
            case 'initializing':
                statusText = 'Initializing';
                statusClass = 'yellow';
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
    PixiSourceFilesNode.prototype.cleanup = function(done) {
        // Stop polling for the workspace if the node is closed mid-startup
        if (this.workspacePollTimer) {
            clearTimeout(this.workspacePollTimer);
            this.workspacePollTimer = null;
        }
        if (done) {
            done();
        }
    };

    RED.nodes.registerType('pixi-source-files', PixiSourceFilesNode);
};
