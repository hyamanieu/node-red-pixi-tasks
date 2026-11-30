# Base Node-RED runtime. The default is what developers run (compose.yml); CI
# overrides it to test the package against several Node-RED versions, e.g.
# nodered/node-red:4.1-debian, nodered/node-red:5-debian, nodered/node-red:latest-debian
ARG NODE_RED_IMAGE=nodered/node-red:5.0.9-debian
FROM ${NODE_RED_IMAGE}

# Switch to root to perform installation
USER root

# The package's preinstall script bootstraps pixi with `curl | sh`, and the
# slimmer Node-RED base images do not all ship curl, so make sure it is there
RUN command -v curl >/dev/null 2>&1 || (apt-get update \
    && apt-get install -y --no-install-recommends curl ca-certificates \
    && rm -rf /var/lib/apt/lists/*)

# Copy package.json and entrypoint first
COPY package.json /data/node-red-node-red-python-tasks/
COPY entrypoint.sh /usr/src/node-red/entrypoint.sh
RUN chmod +x /usr/src/node-red/entrypoint.sh

# Set up pixi home directory (this must be set before npm install)
ENV PIXI_HOME=/usr/src/node-red/.pixi

# Install pixi via npm preinstall script
WORKDIR /data/node-red-node-red-python-tasks
RUN npm install --include=dev

# Add pixi to PATH
ENV PATH="$PIXI_HOME/bin:$PATH"

# Copy the nodes directory
COPY nodes/ /data/node-red-node-red-python-tasks/nodes/

# Copy lib, python, and examples directories
COPY lib/ /data/node-red-node-red-python-tasks/lib/
COPY python/ /data/node-red-node-red-python-tasks/python/
COPY examples/ /data/node-red-node-red-python-tasks/examples/
COPY CONTRIBUTING.md /data/node-red-node-red-python-tasks/

# The entrypoint script will create the symlink from node_modules to the mounted package

# Switch back to the node-red user
USER node-red

# Set HOME to /data so Node-RED uses it as the user directory
ENV HOME=/data

# Switch to the Node-RED working directory
WORKDIR /data


# Use the custom entrypoint
ENTRYPOINT ["/usr/src/node-red/entrypoint.sh"]
