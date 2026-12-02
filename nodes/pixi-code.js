// pixi-code node - one file's name and content, as a message
// Writes nothing itself: pixi-source-files turns the message into a file

module.exports = function(RED) {
    /**
     * Code File Node
     * Emits the code held in the editor as msg.payload, and the file name it is
     * meant for as msg.filename, so a pair of them describes the sources an
     * environment compiles or imports
     */
    function PixiCodeNode(config) {
        RED.nodes.createNode(this, config);

        this.name = config.name || '';
        this.filename = typeof config.filename === 'string' ? config.filename.trim() : '';
        // Only selects the editor's highlighting: it changes nothing about the
        // bytes this node emits
        this.language = config.language || 'text';
        this.code = typeof config.code === 'string' ? config.code : '';

        const node = this;
        this.on('input', function(msg, send, done) {
            msg.payload = node.code;
            // A blank field leaves the name the message already carries
            if (node.filename.length > 0) {
                msg.filename = node.filename;
            }
            send(msg);
            // Nothing asynchronous happens here, so the message is complete
            if (done) {
                done();
            }
        });
    }

    RED.nodes.registerType('pixi-code', PixiCodeNode);
};
