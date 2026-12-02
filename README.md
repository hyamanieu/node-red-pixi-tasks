# node-red-pixi-tasks

[![CI](https://github.com/hyamanieu/node-red-python-tasks/actions/workflows/ci.yml/badge.svg)](https://github.com/hyamanieu/node-red-python-tasks/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@hyamanieu/node-red-pixi-tasks.svg)](https://www.npmjs.com/package/@hyamanieu/node-red-pixi-tasks)
[![Node-RED](https://img.shields.io/badge/Node--RED-4%20to%205-red.svg)](#compatibility)
[![Node.js](https://img.shields.io/badge/Node.js-20%20to%2024-green.svg)](#compatibility)
[![Python](https://img.shields.io/badge/Python-3.12%20to%203.15-blue.svg)](#compatibility)
[![Licence: MIT](https://img.shields.io/badge/Licence-MIT-yellow.svg)](./LICENSE)

**Call Python from your Node-RED flows, on this machine, in a container or on a cloud GPU,
without changing the flow.**

> **Status: released, version 1.0.0.** Phases 0 to 2 are complete and the package is published to
> npm. Phase 3 (container execution) is next; see [ROADMAP.md](./ROADMAP.md) for the plan.

Roadmap status:

- [x] **Phase 0:** containerised development environment
- [x] **Phase 1:** local execution (MVP): call Python functions and commands from your flows
- [x] **Phase 2:** ergonomics: parallel call processing and direct TOML editing (in 1.0.0)
- [ ] **Phase 3:** container execution
- [ ] **Phase 4:** orchestrator-backed execution (optional)
- [ ] **Phase 5:** cloud execution
- [ ] **Phase 6:** payload and schema ergonomics (optional, unscheduled)

## The idea

Node-RED is very good at talking to the physical world: PLCs, serial buses, MQTT brokers, OPC-UA
servers, REST APIs. It is much less comfortable when the next step is *compute*: fitting a model,
resampling a few million rows, running an image through a vision pipeline. That work belongs in
Python.

Today the answer is an `exec` node running `python script.py`. This package replaces that with
something you can put in production:

```
[ MQTT in ] → [ python function: detect_anomaly ] → [ switch ] → [ alert ]
```

You write a normal Python function. The node calls it. The return value comes out of the node.
Exceptions become Node-RED errors you can handle with a `catch` node.

## What you get over an `exec` node

The Python process stays alive between messages, so you pay for interpreter start-up and imports
once, not on every message. `exec` costs hundreds of milliseconds to several seconds per call; that
is fine once an hour and unusable at 10 Hz.

Your flow depends on a specific set of Python packages, including the compiled ones whose
system-level dependencies break when you move between a laptop, a factory gateway and a server.
This package pins all of that behind the scenes, so an environment that works here works there.

When a function outgrows the machine running Node-RED, you change where the environment runs, not
the flow:

| Where the code runs | Good for |
| --- | --- |
| The Node-RED host | The common case: fast, low-latency, no extra infrastructure |
| A container | Isolation, resource limits, heavy dependency trees |
| A cloud machine, on demand | Jobs needing a GPU or far more RAM than your gateway has |

The node, the wiring and the Python function stay the same; only the environment's configuration
changes.

Arguments and return values are converted at the boundary, so you are not serialising to a command
line and parsing stdout by hand.

## Five nodes

- **pixi workspace** (configuration node): describes an environment, meaning which packages it needs,
  and builds it as a pixi workspace. Owned once, referenced by many nodes. Its dependencies can be
  listed one per line, or the environment can be defined by writing its complete manifest
  (`pixi.toml`) for cases the list cannot express, such as extra channels, several platforms or
  optional features.
- **python function**: references a **pixi workspace** and stores a Python function body as text,
  authored in the edit dialog (like Node-RED's core function node, but Python). You can also list
  modules to pre-import, so the function body can use them without import statements. This node needs
  the workspace's Python worker.
- **pixi run**: references a **pixi workspace** and stores a command name (and optionally fixed
  arguments), resolved on the environment's PATH. The command is executed via `pixi run` inside the
  workspace, and needs no worker at all. This covers CLI tools with no Python API, packages too large
  to write inline, and compiled languages.
- **pixi code**: holds one file's name and content, and emits them as `msg.filename` and
  `msg.payload`. It writes nothing itself. A **Highlight** selector picks the editor's mode for JSON,
  YAML, Python, TOML or Rust; whether a mode lights the text up depends on the editor build Node-RED
  ships, exactly as for the core template node's own formats.
- **pixi source files**: references a **pixi workspace** and writes the files a message describes
  into that workspace's `src` folder, one plain file name each — a string payload with
  `msg.filename`, or an array of `{ filename, payload }`. An empty payload deletes that file. Its
  output reports what `src` holds afterwards: every file's name, creation and modification time, and
  whether this message created it, modified it or left it alone, plus the names it deleted. Needs no
  worker either.

Calls run in parallel when the environment can support it: the **pixi workspace** node chooses a
**worker mode** (`auto`, `threads`, `processes`, `sequential` or `deactivated`), and `auto` uses
process parallelism on a regular Python build and thread parallelism on a no-GIL one. Responses are
matched to their request, so parallel calls may reach the node out of order. The node's help tab
explains the trade-offs.

Reusable logic is installed as a dependency (PyPI, conda-forge, git URL, or a private index), then
referenced either by importing it in a **python function** body, or by calling its CLI entry point
with **pixi run**. Sources you keep in the flow are written into the workspace's `src` folder by
**pixi source files**, and reached from there by name. Putting files elsewhere on the Node-RED host
by hand is not supported and is out of scope.

## Rust, and other compiled languages

Python is what this package is for: the worker, the parallel modes and the editor are built around
it. The environment is a general [pixi](https://pixi.sh) environment, though, so a compiled language
is not blocked — it just does not get a worker.

A Rust workspace, end to end — this is the [pixi Rust
tutorial](https://pixi.prefix.dev/latest/tutorials/rust/) with one node per command:

1. **pixi workspace**, **Define the environment by** → *writing the manifest*, with `rust` in the
   dependencies:

   ```toml
   [workspace]
   name = "rust-env"
   channels = ["conda-forge"]
   platforms = ["linux-64"]

   [dependencies]
   rust = "*"
   ```

2. **Worker mode** → `deactivated`. There is no Python interpreter in this environment, so no worker
   is started and the workspace stays usable by **pixi run** instead of failing to start.
3. **pixi run**, command `cargo`, fixed arguments `init`. That is the tutorial's
   `pixi run cargo init`: cargo creates `Cargo.toml` and a hello-world `src/main.rs` inside the
   workspace folder, so you do not write a manifest for the crate by hand. Cargo refuses a folder
   that already holds a crate, so this node is for a fresh workspace — click it once.
4. **pixi code** → **pixi source files**, twice: once for `main.rs`, once for `utils.rs`. Each
   **pixi code** node holds one file's text and name in the flow, and the **pixi source files** node
   writes it into the workspace's `src` folder, replacing the generated `main.rs` and adding the
   module next to it. A file whose text did not change is not rewritten, so the build stays
   incremental.
5. **pixi run**, command `cargo`, fixed argument `build`, then **pixi run** with `run`. `cargo run`
   compiles first when a source changed, so a single node with the argument `run` is enough if you
   would rather have fewer parts; a separate `build` at deploy keeps the first message fast — about
   36 ms per message once built, against about 0.4 s after an edit, on this container.

`examples/rust_task.json` wires exactly that flow: three injects, one per step, so you can click
`cargo init` once, write the sources, and then run the program on a timer.

The program reads the payload as its first argument (`std::env::args()`).

Payload handling is the same as for any command: the payload becomes arguments (an object becomes a
single JSON string) and stdout becomes `msg.payload`. Two consequences worth knowing. An inject that
only triggers a command carries no payload at all, because a timestamp would arrive as an argument to
cargo. And a **pixi run** node that follows **pixi source files** sets **Payload** to *Ignore*: what
that node reports is a folder listing, not an argument for the compiler. A failing command is a
catchable error, and its message carries the end of the tool's stderr: running `cargo build` before
anything was written reads `Command failed with exit code 101: error: could not find 'Cargo.toml' in
…`, which is cargo telling you it has nothing to compile. `msg.error.stderr` holds the whole output.

One workspace can serve both languages: list `python` and `rust` in the same manifest, keep the
worker active, and use **python function** for Python and **pixi run** for the compiled program.
Since the environment is reproducible and locked, moving it to a container or a remote machine later
is a configuration change, not a rewrite of the flow.

A Rust environment is large — about 1.6 GB in `.pixi` for the toolchain, against 80–180 MB for a
typical Python one — and the first build needs network access to crates.io.

## Sources kept in the flow

A pair of small nodes keeps a handful of files in the flow rather than in a folder on the host, which
is what makes a compiled language practical in Node-RED and is just as useful for Python.

**pixi code** holds one file — its plain name, and its text — and emits them as `msg.filename` and
`msg.payload`. **pixi source files** names a workspace and writes whatever arrives into that
workspace's `src` folder: a string or Buffer payload with `msg.filename`, or an array of
`{ filename, payload }` entries, one file each. A content that is already there is not rewritten, so a
compiler behind it does not rebuild for nothing, and an empty payload deletes the file — that is how a
flow drops a source it used to write. Its output is the report of the folder afterwards:

```json
{
  "files": [
    { "filename": "main.rs", "created": "2026-01-14T09:12:03.114Z", "modified": "2026-01-14T09:12:03.114Z", "status": "created" }
  ],
  "workspace": "rust-env",
  "deleted": []
}
```

`status` is `created`, `modified` or `unchanged`; a file this message did not touch is `unchanged`.
`created` is the file's birth time, which not every filesystem records — it is `null` there rather
than a wrong date.

`src` stays flat on purpose. Node-RED is not the place to grow a package tree: it is for a couple of
files an environment compiles or imports, so a file name containing a directory is refused. From
there, the files are reached the ordinary way: `cargo build` and `cargo run` for Rust,
`python src/report.py` through **pixi run** for Python, or `import sys; sys.path.insert(0, "src")` in a
**python function** body — noting that the worker imports a module once and keeps it, so redeploy
after editing one.

## How it works under the hood

You do not need to read this section to use the package.

Environments are managed with [pixi](https://pixi.sh), which resolves dependencies against
conda-forge and writes a lockfile. That lockfile is what makes an environment reproducible: it pins
compiled and system-level libraries that `pip` and `venv` cannot, so you can rebuild the same
environment inside a container image or on a remote machine from the definition you used locally.

If you already maintain a `pixi.toml`, paste it into the config node and it is used as-is. If you
do not, declare your dependencies in the node and one is generated for you. Either way, you never
have to think about pixi, though it is also the reason the same flow can run unchanged on three very
different machines.

Cloud execution is planned via [SkyPilot](https://skypilot.readthedocs.io/).

## Design principles

1. The common case needs nothing extra. Node-RED plus this package should be enough to run Python
   locally. It needs no broker, no database and no orchestrator.
2. The flow should not encode where code runs. Moving a function to a container or a GPU node is a
   configuration change.
3. Built for unattended operation. These flows run for months with nobody logged in. Workers
   restart, failures are visible, and a broken environment fails loudly at deploy time rather than
   silently at 03:00.
4. No JavaScript required. You write Python. The Node-RED side is configuration.

## Non-goals

- Replacing Node-RED's `function` node for ordinary message munging.
- Being a workflow orchestrator. If you need retries, schedules, backfills and run history, use a
  real orchestrator; the container tier is designed to be able to delegate to one later.
- Shipping a Python distribution.

## Related work

Several existing packages run Python from Node-RED, among them `node-red-pythonshell`,
`node-red-python-venv` and `node-red-python-function`. The better ones already keep a worker
process alive. They rely on `venv`/`pip`, so environments are only as reproducible as the host they
land on, and none offer a path to running the same function on other hardware. If those packages
already meet your needs, use them: they are older and have seen far more use than this one.

## Installation

```bash
cd ~/.node-red
npm install @hyamanieu/node-red-pixi-tasks
```

Restart Node-RED: the three nodes appear in the palette under the `python` category.

[pixi](https://pixi.sh/latest/#installation) is installed automatically during `npm install`, into
`~/.pixi`. It is a single static binary with no dependencies of its own. Set `PIXI_HOME` to put it
somewhere else, or to point at an installation you already have. The bootstrap step needs network
access and `curl`; if you install with `--ignore-scripts`, or you would rather manage pixi yourself,
that works too — the nodes look for `PIXI_HOME` first, then `~/.pixi`, then `pixi` on `PATH`.

*Note:* the Node-RED base Docker image runs on Alpine, which uses musl rather than glibc. On that
image, installing Python 3.14 or later, or using libraries with C-compiled code such as `numpy`,
fails.

## Compatibility

| | Supported |
| --- | --- |
| Node-RED | 4.1 to 5, plus `latest` |
| Node.js | 20 (with Node-RED 4.1) to 24 (with Node-RED 5) |
| Python | 3.12 to 3.15, on Linux x86-64, with the matrix running 3.12, 3.14 and 3.15 |

Every version in that table is exercised by the suite on each pull request and each push to `main`,
and the badge at the top of this page reports the result. The top of the matrix is a moving target —
Node-RED `latest` with Python 3.15 — so it runs on an advisory job that reports its result without
failing the build. Linux is the primary target: other platforms are best-effort, and a host without
pixi skips the Python layer of the suite.

## Developer setup

This project uses Docker Compose for development. No local Node-RED or pixi installation is required.

1. Clone this repository
2. Run `docker compose up -d`
3. Open http://localhost:1880 in your browser

The package is installed in development mode. Changes to files in `nodes/`, `lib/`,
`python/` are picked up on Node-RED restart, which currently means a manual restart via the menu or
`docker compose restart node-red`.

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
| Python worker: execution-mode resolution, pool sizing, request dispatch, pool-process function cache | stdlib `unittest`, with no `pytest` or other extra dependency | `python/tests/` |

Both layers run Python on the same interpreter: the pixi environment pinned by
[`test/pixi.toml`](./test/pixi.toml), **Python 3.14** by default rather than whatever `python3`
happens to be on `PATH`. That manifest is test-only, since the package never reads it, and the
environments it manages live under `~/.node-red-pixi/workspaces`. It also defines `py312` and
`py315`, which the suite uses to check that the worker behaves the same across versions:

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
  the Python tests start. Run the Python layer separately to see its result.
- `NRPYRUN_TEST_PYTHON=<interpreter>` skips pixi and runs the tests on that interpreter instead
  (useful off Linux, or for a free-threaded build); `NRPYRUN_TEST_PYTHON_ENV` selects an
  environment from `test/pixi.toml`. With neither set, a host without pixi skips the Python tests
  with a message; an explicitly requested environment that cannot start is an error instead.
- The Node.js specs stub `ProjectManager.createProject` and `WorkerManager.start`, because a real
  start would spawn pixi and keep its restart-backoff timers alive after the results print.
  Process-boundary behaviour (the real worker over stdio, spawn pools) is covered by the specs that
  spawn the test interpreter directly.
- CI runs the same suite for Node-RED 4.1, 5 and `latest`, on Python 3.12 and 3.14. The `latest` plus
  Python 3.15 combination is advisory: it reports its result without failing the build.

## Examples

[`examples/`](./examples) holds the flows the tests load: a minimal call, a throughput benchmark and
a parallel task, plus `rust_task.json`, which follows the pixi Rust tutorial command by command, and
`python_src_files.json`, which keeps two Python modules in the flow and runs them from `src` (see the
Rust and `src` sections above). End-to-end examples, including a full industrial stack with ingestion,
storage and dashboards, live in a separate repository so this one stays focused on the nodes:
`node-red-pixi-tasks-examples`.

## Contributing

Issues and pull requests are welcome. With 1.0.0 released the node interfaces are stable, so
behaviour changes are expected to come with a test and a note in the pull request. See
[CONTRIBUTING.md](./CONTRIBUTING.md).

## Licence

[MIT](./LICENSE)
