# AGENTS.md

This file guides coding agent to develop a new node-red library  called `node-red-pixi-tasks` as described in ./README.md.

## Skills to develop new node-red nodes

```
.agents/skills/
├── node-red-node-development/         # START HERE: workflow, principles, definition of done
├── node-red-scaffold-node/            # generate a new node package (scripts/scaffold.js)
├── node-red-runtime-js/               # the node's .js file (runtime behaviour)
├── node-red-editor-ui/                # the node's .html file (editor, properties, help)
├── node-red-config-and-credentials/   # config nodes + credentials
├── node-red-packaging-publishing/     # package.json, README, examples, i18n, npm (scripts/validate-package.js)
├── node-red-testing/                  # node-red-node-test-helper + local install
└── node-red-subflow-module/           # packaging a subflow as an npm module
```

## How an agent should use the skills

1. When asked to create or modify a Node-RED node, read
   `.agents/skills/node-red-node-development/SKILL.md` first. It routes to the other skills.
2. Load only the skill(s) relevant to the current step. Each `SKILL.md` links to deeper files in its
   own `references/` folder; read those only when needed.
3. Run bundled scripts rather than re-writing their logic:
   - `node .agents/skills/node-red-scaffold-node/scripts/scaffold.js --help`
   - `node .agents/skills/node-red-packaging-publishing/scripts/validate-package.js <package-dir>`
4. Where a skill and the live official documentation disagree, the official documentation wins.
   Report the discrepancy and propose a skill update.

## Conventions for editing this repo

- Skill folder name == `name` in frontmatter (lowercase letters, digits, hyphens).
- Keep each `SKILL.md` under ~500 lines; move detail into `references/`.
- `description` must say both *what* the skill does and *when* to use it.
- Scripts must be dependency-free Node.js (>= 18) so they run anywhere Node-RED can.
- Do not duplicate content between skills; link to the owning skill instead.

## Tooling support

Tools that read skills from a different directory can use a symlink, for example:

```sh
ln -s .agents/skills .claude/skills     # Claude Code
ln -s ../.agents/skills .github/skills  # GitHub Copilot (if your version expects it)
```

## Setup commands

**Note:** For development and testing (Phase 1 and beyond), everything runs in containers. See Phase 0
in [ROADMAP.md](./ROADMAP.md) for the containerised development environment setup.

For development, use the following commands:

```bash
# Start the development environment
docker compose up -d

# View logs
docker compose logs -f node-red

# Execute commands in the running container
docker compose exec node-red bash

# Verify pixi is available
docker compose exec node-red pixi --version

# Stop the development environment
docker compose down
```

The `compose.yml` file uses a custom Docker image (built from `Dockerfile`) that includes:
- Node-RED 5
- pixi v0.85.0 installed at `/usr/src/node-red/.pixi`
- The `node-red-pixi-tasks` package installed in development mode
- The repository mounted as a volume at `/data/node-red-pixi-tasks` for live code changes

Changes to files in `nodes/`, `lib/`, or `python/` will be visible in the container immediately.
To pick up changes, restart Node-RED via the editor menu or run:

```bash
docker compose restart node-red
```

## Scratch files

Throwaway work stays inside the repository, never in `/tmp` or elsewhere on the host: probe scripts,
redirected test output, one-off checks, downloaded data, notes.

- Use `.scratch/` at the repo root. It is gitignored; create it with `mkdir -p .scratch`.
- Inside the dev container it is the same folder, `/data/node-red-pixi-tasks/.scratch/`,
  because the repository is mounted. Paths in commands can use either form.
- Before `npm install`-ing anything there, put a `{"private": true}` `package.json` in `.scratch/`:
  without one npm walks up to the package's own manifest and adds your probe dependency to the
  package's `dependencies`, which is exactly what this project does not want.
- Delete it when the task is done: `rm -rf .scratch`. Leave nothing behind, and never commit anything
  from it, reference it from `package.json`, or rely on it being there.

## Running tests and code (no local Node.js)

The host has no `node` on PATH — run everything inside the dev container:

```bash
# full suite, exactly as CI runs it (Python on the pixi environment from test/pixi.toml)
docker compose exec node-red bash -c 'cd /data/node-red-pixi-tasks && npm test'

# the same suite on another Python version from test/pixi.toml (py312 | py314 | py315)
docker compose exec node-red bash -c 'cd /data/node-red-pixi-tasks && NRPYRUN_TEST_PYTHON_ENV=py312 npm test'

# a single spec
docker compose exec node-red bash -c 'cd /data/node-red-pixi-tasks && npx mocha test/lib/project-manager_spec.js'

# Python layer only
docker compose exec node-red bash -c 'cd /data/node-red-pixi-tasks && PYTHONPATH=python pixi run -e py314 python -m unittest discover -s python/tests -v'

# long runs: redirect into .scratch/ (never /tmp), then read it
# (piping through `docker compose exec` can stall until the tool timeout)
docker compose exec node-red bash -c 'cd /data/node-red-pixi-tasks && mkdir -p .scratch && timeout 100 npx mocha test/**/*_spec.js > .scratch/mocha.txt 2>&1; grep -E "passing|failing" .scratch/mocha.txt'

# docker logs runs on the HOST, not inside the container (no docker socket there)
docker logs node-red-dev
```

Container facts (from `Dockerfile`, `entrypoint.sh`, `compose.yml`):

- The repo is mounted at `/data/node-red-pixi-tasks` and symlinked to
  `/data/node_modules/@hyamanieu/node-red-pixi-tasks`; host edits are live in the container.
- `HOME=/data`; Node-RED's userDir is `/data`; the flows file is `/data/flows.json`
  (the base image sets `ENV FLOWS=flows.json` and `entrypoint.sh` passes it as the CLI arg,
  so `settings.flowFile === "flows.json"`).
- pixi is at `/usr/src/node-red/.pixi/bin/pixi` (`PIXI_HOME`), already on PATH; version v0.85.0.
- Node-RED's own source is readable at `/usr/src/node-red/node_modules/@node-red/...` — grep it
  to answer runtime questions instead of guessing (see the facts below, already verified there).
- Managed workspaces live in `/data/.node-red-pixi/workspaces`
  (`~/.node-red-pixi/workspaces`; override with `NODE_RED_PIXI_ENV_DIR`).

## Code style

- Node.js 18+, target Node.js >= 22.13, CommonJS (`require` / `module.exports`) — no ESM, matching Node-RED's
  own runtime convention.
- Every node ships as a matched pair with the same base name:
  `nodes/<type>.js` (runtime) + `nodes/<type>.html` (editor UI, help text, edit
  dialog). Node-RED's loader depends on this pairing.
- Register each node `.js` file once under the `node-red.nodes` key in
  `package.json`; if a single file defines multiple node types, list it once.
- Any npm package a node needs at runtime goes in `package.json`'s `dependencies`
  — never assume something is globally installed.
- Do not add the `node-red` keyword to `package.json` until a node is stable,
  documented, and works end to end — this is Node-RED's own packaging guidance,
  not a project-specific rule.
- Package name: scoped, per Node-RED's post-2022 naming rules
  (e.g. `@scope/node-red-pixi-run`), not the older unscoped
  `node-red-*` pattern.
- Importable example flows live in an `examples/` directory at the package
  **root** (Node-RED requires this location), one JSON file per flow.
- Match surrounding code style; do not reformat files you are not otherwise
  changing.

## Node-RED runtime facts

Sources: `@node-red/registry/lib/util.js`, `@node-red/runtime/lib/index.js`,
`@node-red/runtime/lib/flows/util.js`, `@node-red/runtime/lib/storage/localfilesystem/projects/index.js`.

- **Startup order:** `runtime.start()` → storage/settings init → `redNodes.load()` (each node
  module's exported function is called with `RED`) → … → `startFlows()`, which reads the flows
  from disk. Work done at the top level of a node module (e.g. reconciling the flows file on
  disk) therefore happens *before* Node-RED loads the flows and is picked up on that start.
- **The `RED` object given to node modules** exposes only: `nodes.createNode/getNode/eachNode/
  registerType/registerSubflow` plus the credentials helpers, `settings` (plain property access
  works, e.g. `RED.settings.userDir`, `RED.settings.flowFile`), `events`, `hooks` (message-routing
  and module-install hooks only — there is no flow-mutation hook), `httpAdmin`, `httpNode`,
  `server`, `log`, `_`. **There is no public API to add a config node to the already-loaded
  flows;** the only reliable injection point is the flows file on disk at module-load time.
- **Config nodes in the flow array:** an entry without `x`/`y` (and no tab `z`) is parsed as a
  global config node (`flow.configs` in `flows/util.js parseConfig`) — instantiated at deploy and
  shown in the editor's configuration sidebar. Inject config nodes as plain
  `{id, type, name, ...}` with no `z`/`x`/`y`/`wires`.
- **Flows file resolution:** `settings.flowFile` if set — absolute path as-is; `./name` relative
  to cwd; otherwise cwd if the file exists there; otherwise `<userDir>/<flowFile>`. If unset,
  Node-RED uses `<userDir>/flows_<hostname>.json`. Node-RED rewrites the flows file on every
  deploy and keeps a `.flows.json.backup`.
- **Editor visibility:** the editor reads the in-memory flow config via `GET /flows`; changes
  made to the flows file on disk appear after a process restart.
- **Config nodes are constructed before flow nodes**, and a `pixi-workspace` node stays in
  `initializing` until its async pixi setup resolves — execution nodes (`pixi-python`,
  `pixi-run`) must wait for the workspace's worker instead of erroring immediately.
- **The `close` event tells deletion from redeploy**: a close callback that declares two
  parameters is called as `function(removed, done)` (`nodes/Node.js` `close(removed)`);
  `removed` is true only when the user deleted the node, false on redeploy/shutdown. Use it to
  run destructive cleanup only on real deletion.

## pixi CLI gotchas (verified with pixi v0.85.0 in the container)

`pixi run --help` shows pixi owns the flags *before* the command: `-e/--environment`,
`-m/--manifest-path`, `-x/--executable`. Therefore:

- Never write `pixi run -e default -m python -m nrpyrun_worker`: the first `-m` is consumed by
  pixi as `--manifest-path` and fails with `unable to canonicalize 'python'`. The worker is
  spawned as `pixi run -e <env> python -m nrpyrun_worker` (python's own `-m` comes after the
  executable). `lib/worker.js buildWorkerArgs()` builds this argv and is pinned by a test.
- `pixi-run` uses `pixi run -e <env> -x <command> [args...]` so the command is executed
  directly, not resolved as a pixi task.
- To check a workspace manually:
  `docker compose exec node-red bash -c 'cd /data/.node-red-pixi/workspaces/<name> && PYTHONPATH=/data/node-red-pixi-tasks/python pixi run -e default python -m nrpyrun_worker'`
  should print `{"op": "ready", "protocol": 1, "python": "..."}`.

## What this project is

A Node-RED package that lets users call Python functions from their flows, with environments managed
reproducibly so the same flow runs on a laptop, a gateway, a container or a cloud machine.

Read [README.md](./README.md) for the user-facing framing and [ROADMAP.md](./ROADMAP.md) for the
phased plan. **The roadmap is binding**: do not implement features belonging to a later phase, even
if they are easy. File an issue instead.

## Where task briefs live

Detailed, task-scoped implementation contracts are in `docs/agent/`. They are written for agents, not
for users, and are not linked from the user documentation except where a human might want to see the
plan.

Current brief: [docs/agent/MVP.md](./docs/agent/MVP.md).

When a brief and this file disagree, this file wins on conventions; the brief wins on scope.

## Positioning rule

The user-facing value proposition is "Python in your flows, anywhere, without a rewrite", plus "or
anything else pixi can install, Rust included". pixi is named openly: in the tagline, in installation,
in the nodes' own names, and in any prose where the word earns its place. What stays binding is the
narrower claim: a user who has never heard of pixi must still reach a working Python flow, so no
design may require understanding the environment manager to get there.

- The package and all node labels are named after pixi (`@hyamanieu/node-red-pixi-tasks`, **pixi
  workspace**, **pixi python**, **pixi run**, **pixi code**, **pixi source files**), because the
  abstraction being sold is the *environment*, not the language. Palette labels carry no dash and are
  set with `paletteLabel`; the type ids keep the dashed form (`pixi-workspace`, `pixi-python`, …)
  so existing flows do not break. `pixi-python` is the type that is about Python specifically:
  the worker, its parallel modes and the function editor exist for Python only.
- Python stays the focus. Do not grow a second language into the function node, the worker or the
  protocol. A non-Python environment is supported through the manifest plus **worker mode**
  `deactivated`, and runs through `pixi-run` like any other CLI: no worker, no function node, no new
  protocol.
- A field whose value is literally a path to a `pixi.toml` may name the file. Documentation prose
  (README, docs) may name pixi wherever it aids understanding. Do not scrub the word out of
  explanatory text, and do not wrap it in euphemisms: the requirement is that using a Python flow
  never depends on knowing it.
- Code, comments, internal identifiers and `docs/agent/` may name pixi freely.
- A user who has never heard of pixi must still be able to reach a working Python flow: the Pixi
  name must never be the reason they cannot.

## Conventions

- **Language/runtime:** Node.js 18+, CommonJS. Python 3.11+ for the worker.
- **Layout:** node runtime files in `nodes/` as `<type>.js` + `<type>.html` pairs (Node-RED requires
  matching base names); shared runtime logic in `lib/`; the Python worker in `python/`.
- **Dependencies:** no new runtime npm dependency without justification in the PR description. The
  package must stay light enough to install on a gateway.
- **Tests:** `node-red-node-test-helper` with mocha, in `test/`. New behaviour needs a test. Pure-Python worker logic (`python/nrpyrun_worker`) is unit-tested with stdlib `unittest` in `python/tests/`, run by `npm test` via `scripts/run-python-tests.js`; process-boundary behaviour stays in the mocha spawn specs. Both layers get their interpreter from `test/helpers/python-interpreter.js` — the pixi environment pinned by `test/pixi.toml` (Python 3.14 by default, `NRPYRUN_TEST_PYTHON_ENV` to pick another, `NRPYRUN_TEST_PYTHON` to bypass pixi) — never from bare `python3` on PATH. A host without pixi skips the Python tests; an explicitly requested environment that cannot start fails.
- **Branches:** one branch per roadmap item, named `phase<N>/<item>`
  (`phase2/multithreading`, `phase2/toml-editing`), branched from the previous item's branch. Never
  stack a second item onto a branch that already carries one: create the branch before the first
  commit of the new item, and keep the finished item's branch history clean.
- **Commits:** logical units, meaningful messages. Do not squash an entire task into one commit.
- **Releases:** `npm version <bump>` from `main`, so the tag and the `package.json` version move
  together. The README version badge is the shields.io npm badge, so the README holds no version of
  its own — do not add a static one.
- **Style:** match the surrounding code. No reformatting of files you are not otherwise changing.

## Package internals map

- `lib/project-manager.js` owns everything about on-disk workspaces: pixi root dir
  (`NODE_RED_PIXI_ENV_DIR` or `~/.node-red-pixi/workspaces`), the pixi CLI wrapper
  (`runPixi`), workspace folder naming (`getWorkspaceName(name, deps)` — sanitized user-given
  name, dependency-hash fallback), creation/update (`createProject`), per-workspace metadata
  (`.node-red-workspace.json` via `saveWorkspaceMeta`/`readWorkspaceMeta`), discovery
  (`listWorkspaces`), manifest dependency recovery (`parseDependenciesFromManifest`), ownership
  (`isWorkspaceOwner`), removal (`cleanupProject`), the sources kept in a workspace (`src` folder:
  `resolveSourceFile`, `writeSourceFile`, `deleteSourceFile`, `listSourceFiles` — flat names only,
  content-unchanged writes skipped), and flow-file reconciliation
  (`reconcileFlows`, `reconcileFlowsFile`, `getFlowsFilePath`).
  Reconciliation is **one-directional: folders → config nodes**. The workspaces on disk are the
  source of truth for which environments exist; every folder gets exactly one config node at
  startup. Config nodes without a folder are never removed (an unmounted volume must not
  delete nodes). Deletion works the other way at runtime: deleting the config node
  (`close(removed=true)`) deletes its folder via `isWorkspaceOwner` + `cleanupProject`, so it
  is not resurrected on the next start.
- `nodes/pixi-workspace.js` is the config node: at module load it calls
  `ProjectManager.reconcileFlowsFile(RED.settings)` (guarded, never throws); on deploy it calls
  `createProject(this.name, deps)` then `saveWorkspaceMeta(...)`, then starts one `WorkerManager`
  unless `workerMode === 'deactivated'`: then the environment is installed, the node goes `ready`
  with no worker at all, and only `pixi-run` nodes can use it (an environment with no Python in it,
  e.g. Rust);
  on `close(removed, done)` with `removed=true` it deletes the workspace folder it owns.
- `nodes/pixi-code.js` holds one file's name and text and emits them as `msg.filename` and
  `msg.payload`; it touches no disk. `nodes/pixi-source-files.js` writes what a message describes
  into the selected workspace's `src` folder through `ProjectManager.writeSourceFile` /
  `deleteSourceFile` / `listSourceFiles`, so the sources a workspace compiles or imports live in the
  flow rather than in a folder an operator has to find. Two payload shapes: a string or Buffer with
  `msg.filename`, or an array of `{filename, payload}`; an empty payload deletes that file, and every
  entry is validated before the first write. `src` stays flat — a name containing a directory is
  refused, because Node-RED is not the place to grow a package tree. Content that did not change is
  not rewritten (mtime stability keeps builds incremental). Do not reintroduce a flow that leaves the
  program on disk only.
- `lib/worker.js` spawns and supervises the pixi worker process; `lib/protocol.js` is the
  JSON-lines framing. `lib/pixi.js` resolves the pixi executable once for its three callers:
  `PIXI_HOME` when set, then `~/.pixi/bin/pixi` (where the `preinstall` bootstrap puts it), then
  bare `pixi` for a host that installed it on `PATH`. It also answers whether pixi can be run at
  all, and words the missing-pixi error so an operator is told how to install it: npm does not
  always run the `preinstall` (npm 11 warns about `allowScripts`, npm 12 blocks dependency scripts
  unless allowlisted), so a successful install can leave a host without pixi. `nodes/pixi-python.js`
  talks to the
  workspace's `WorkerManager`; `nodes/pixi-run.js` never does — it spawns
  `pixi run -e <env> -x <command> [args]` per message and works whether or not a worker runs.
- Tests: `test/lib/*_spec.js` (set `NODE_RED_PIXI_ENV_DIR` to a fresh tmp dir per test),
  `test/nodes/*_spec.js`. `test/helpers/python-interpreter.js` is the only place that decides how
  the tests run Python (pixi environments from `test/pixi.toml`); that manifest is
  test-only and unrelated to the per-workspace manifests the package generates under
  `~/.node-red-pixi/workspaces`.

## Test-writing notes

- `npm test` runs `mocha test/**/*_spec.js`; the shell glob expands to `test/*/*_spec.js`, so
  specs must live exactly one directory under `test/`.
- Node specs: capture the real constructor by having the mock `registerType` store it, then
  `new ctor(config)`; the mock `createNode` must add `on`, `status`, `error`, `warn`, etc.
  Node init is async — poll for a terminal `workerStatus` rather than a fixed number of ticks.
- In node specs, stub `ProjectManager.createProject` and `WorkerManager.prototype.start`:
  a real `start()` spawns pixi and its restart-backoff timers keep the mocha process alive
  (the suite hangs after printing its results).
- pixi-dependent tests self-skip when pixi is unavailable; in the dev container pixi IS
  available, so the `pixi CLI integration` tests run for real.
- Do not deploy flows through the running container's admin API (`POST /flows`) from an agent:
  it mutates shared runtime state and gets blocked by approval. Verify behaviour via unit tests,
  or by calling `ProjectManager` directly inside the container with a temp
  `NODE_RED_PIXI_ENV_DIR`.

## Non-negotiables

- Never leave orphaned child processes. Every spawned process is cleaned up on node close and
  redeploy.
- Never let malformed input crash the worker. Bad input produces an error response.
- Errors reach the user through `node.error(err, msg)` so they are catchable, not only logged.
- This package is aimed at systems running unattended for months. Prefer boring, supervised,
  observable behaviour over clever behaviour.

## When to stop and ask

- A requirement appears to need a feature from a later roadmap phase.
- A brief conflicts with this file or with the roadmap.
- An acceptance criterion cannot be met without a design change.

Do not resolve these unilaterally.
