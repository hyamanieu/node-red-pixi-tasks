# node-red-python-tasks

**Call Python from your Node-RED flows — on this machine, in a container, or on a cloud GPU —
without changing the flow.**

> **Status: pre-alpha.** Nothing is published to npm yet. This repository is public early so the
> design can be discussed in the open. See [ROADMAP.md](./ROADMAP.md) for the plan.

**Roadmap status:**

- [x] **Phase 0:** containerised development environment
- [x] **Phase 1:** local execution (MVP) — call Python functions and commands from your flows
- [ ] **Phase 2:** ergonomics — in progress: parallel call processing (worker modes) is done
- [ ] **Phase 3:** container execution
- [ ] **Phase 4:** orchestrator-backed execution (optional)
- [ ] **Phase 5:** cloud execution

## The idea

Node-RED is very good at talking to the physical world: PLCs, serial buses, MQTT brokers, OPC-UA
servers, REST APIs. It is much less comfortable when the next step is *compute* — fitting a model,
resampling a few million rows, running an image through a vision pipeline. That work belongs in
Python.

Today the answer is an `exec` node running `python script.py`. This package replaces that with
something you can actually put in production:

```
[ MQTT in ] → [ python-function: detect_anomaly ] → [ switch ] → [ alert ]
```

You write a normal Python function. The node calls it. The return value comes out of the node.
Exceptions become Node-RED errors you can handle with a `catch` node.

## What you get over an `exec` node

**It is fast.** The Python process stays alive between messages, so you pay for interpreter
start-up and imports once, not on every message. `exec` costs hundreds of milliseconds to several
seconds per call; that is fine once an hour and unusable at 10 Hz.

**It works the same everywhere.** Your flow depends on a specific set of Python packages —
including the compiled ones with system-level dependencies that break when you move between a
laptop, a factory gateway and a server. This package pins all of that behind the scenes, so an
environment that works here works there.

**It can move to bigger hardware without a rewrite.** When a function outgrows the machine running
Node-RED, you change where the environment runs — not the flow:

| Where the code runs | Good for |
| --- | --- |
| The Node-RED host | The common case: fast, low-latency, no extra infrastructure |
| A container | Isolation, resource limits, heavy dependency trees |
| A cloud machine, on demand | Jobs needing a GPU or far more RAM than your gateway has |

Same node, same wiring, same Python function. Only the environment's configuration changes.

**The contract is data, not text.** Values are converted at the boundary. You are not serialising
to a command line and parsing stdout by hand.

## Three nodes

- **`python-workspace`** (configuration node) — describes a Python environment: which packages it needs,
  and where it runs. Owned once, referenced by many nodes.
- **`python-function`** — references a `python-workspace` and stores a Python function body as text, authored
  in the edit dialog (like Node-RED's core function node, but Python). You can also specify a list of
  modules to pre-import, making them available in the function body without explicit import statements.
- **`python-run`** — references a `python-workspace` and stores a command name (and optionally fixed arguments),
  resolved on the environment's PATH. The command is executed via `pixi run` inside the `python-workspace`.
  This covers CLI tools with no Python API and packages too large to write inline.

Reusable logic is installed as a dependency (PyPI, conda-forge, git URL, or a private index), then
referenced either by importing it in a `python-function` body, or by calling its CLI entry point with
`python-run`. **Hand-placing files directly on the Node-RED host is not supported and is out of scope**.

## How it works under the hood

You do not need to read this section to use the package.

Environments are managed with [pixi](https://pixi.sh), which resolves dependencies against
conda-forge and writes a lockfile. That is the machinery behind "it works the same everywhere": a
lockfile pins compiled and system-level libraries that `pip` and `venv` cannot, and it is what makes
it possible to reproduce an environment inside a container image or on a remote machine from the
same definition you used locally.

If you already maintain a `pixi.toml`, point the config node at it and it will be used as-is. If you
do not, declare your dependencies in the node and one is generated for you. Either way, pixi is an
implementation detail you do not need to think about — but it is also the reason the same flow can
run unchanged on three very different machines.

Cloud execution is planned via [SkyPilot](https://skypilot.readthedocs.io/).

## Design principles

1. **The common case needs nothing extra.** Node-RED plus this package should be enough to run
   Python locally. No broker, no database, no orchestrator.
2. **The flow should not encode where code runs.** Moving a function to a container or a GPU node is
   a configuration change.
3. **Built for unattended operation.** These flows run for months with nobody logged in. Workers
   restart, failures are visible, and a broken environment fails loudly at deploy time rather than
   silently at 03:00.
4. **No JavaScript required.** You write Python. The Node-RED side is configuration.

## Non-goals

- Replacing Node-RED's `function` node for ordinary message munging.
- Being a workflow orchestrator. If you need retries, schedules, backfills and run history, use a
  real orchestrator — the container tier is designed to be able to delegate to one later.
- Shipping a Python distribution.

## Related work

Several existing packages run Python from Node-RED — `node-red-pythonshell`,
`node-red-python-venv`, `node-red-python-function` and others. The better ones
already keep a worker process alive. They rely on `venv`/`pip`, so environments are only as
reproducible as the host they land on, and none offer a path to running the same function on other
hardware. If those packages already meet your needs, use them — they are mature and this one is not,
yet.

## Installation

Not yet publishable. Once released:

```bash
cd ~/.node-red
npm install @hyamanieu/node-red-python-tasks
```

[pixi](https://pixi.sh/latest/#installation) will be installed automatically on the host (or inside the container
running Node-RED). It is a single static binary with no dependencies of its own. 
If you copy the files by hand instead, install pixi yourself.

*note:* if you are running Node-RED on its base docker image, Alpine is used. Compatibility with glibc not ideal: installing python >= 3.14 or using libraries with c-compiled code like `numpy` will fail.

## Developer setup

This project uses Docker Compose for development. No local Node-RED or pixi installation is required.

1. Clone this repository
2. Run `docker compose up -d`
3. Open http://localhost:1880 in your browser

The package is installed in development mode. Changes to files in `nodes/`, `lib/`,
`python/` will be picked up on Node-RED restart (currently requires manual restart
via the menu or `docker compose restart node-red`).

To stop: `docker compose down`.

### Running the unit tests

The tests run inside the development container, which is how CI runs them:

```bash
docker compose exec node-red bash -c 'cd /data/node-red-node-red-python-tasks && npm test'
```

`npm test` runs two layers in sequence:

| Layer | Runner | Location |
| --- | --- | --- |
| Node.js: nodes, workspace/environment manager, worker supervision, protocol, example flows loaded in a real Node-RED runtime | mocha (+ `node-red-node-test-helper`) | `test/lib/`, `test/nodes/` |
| Python worker: execution-mode resolution, pool sizing, request dispatch, pool-process function cache | stdlib `unittest` — no `pytest`, no extra dependency | `python/tests/` |

Both layers run Python on the same interpreter: the pixi environment pinned by
[`test/pixi.toml`](./test/pixi.toml), **Python 3.14** by default, not whatever `python3` happens to
be on `PATH`. That manifest is test-only — the package never reads it, and the environments it
manages live under `~/.node-red-python/workspaces`. It also defines `py312` and `py315`, used to
check that the worker behaves the same across versions:

```bash
# same suite on another Python version
docker compose exec node-red bash -c 'cd /data/node-red-node-red-python-tasks && NRPYRUN_TEST_PYTHON_ENV=py312 npm test'
```

Each layer can be run on its own:

```bash
# Node.js layer (or a single spec, e.g. test/lib/worker_modes_spec.js)
docker compose exec node-red bash -c 'cd /data/node-red-node-red-python-tasks && npx mocha test/*/*_spec.js'

# Python layer, exactly as scripts/run-python-tests.js invokes it
docker compose exec node-red bash -c 'cd /data/node-red-node-red-python-tasks && PYTHONPATH=python pixi run --manifest-path test/pixi.toml -e py314 python -m unittest discover -s python/tests -v'
```

Notes:

- Both layers in one command are joined with `&&`, so a failing Node.js spec stops the run before
  the Python tests start — run the Python layer separately to see its result.
- `NRPYRUN_TEST_PYTHON=<interpreter>` skips pixi and runs the tests on that interpreter instead
  (useful off Linux, or for a free-threaded build); `NRPYRUN_TEST_PYTHON_ENV` selects an
  environment from `test/pixi.toml`. With neither set, a host without pixi skips the Python tests
  with a message; an explicitly requested environment that cannot start is an error instead.
- The Node.js specs stub `ProjectManager.createProject` and `WorkerManager.start`: a real start would
  spawn pixi and keep its restart-backoff timers alive after the results print. Process-boundary
  behaviour (the real worker over stdio, spawn pools) is covered by the specs that spawn the test
  interpreter directly.
- CI runs the same suite for Node-RED 4.1, 5 and `latest`, on Python 3.12 and 3.14; the `latest` +
  Python 3.15 combination is advisory and reports its result without failing the build.

## Examples

End-to-end examples — a full industrial stack with ingestion, storage and dashboards — live in a
separate repository so this one stays focused on the nodes: **`node-red-python-tasks-examples`**
(published once the first release works).

## Contributing

Issues and design discussion are welcome now. Code contributions will be easier to accept once the
interfaces have stopped moving. See [CONTRIBUTING.md](./CONTRIBUTING.md).

## Licence

[MIT](./LICENSE)
