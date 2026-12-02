# Roadmap

Where `node-red-pixi-tasks` is going, and what it is deliberately not doing yet. Written for
humans evaluating the project and for coding agents that need context beyond the task in front of
them.

Read this before proposing or implementing changes. A change that is technically sound but belongs
to a later phase should be filed as an issue, not implemented early.

## Current release

**1.0.0** is the first published version, and it closes Phases 0, 1 and 2: the containerised
development environment, local execution, and the Phase 2 ergonomics. It is published to npm as
`@hyamanieu/node-red-pixi-tasks`. Phase 3 starts from that tag; nothing from a later phase is in
1.0.0.

The package is named after the environment manager rather than the language, and its nodes are
`pixi-workspace`, `python-function`, `pixi-run`, `pixi-code` and `pixi-source-files`. The focus does
not move: Python is what the project is for, and the worker, its parallel modes and the function
editor exist for it. The naming says instead that the *environment* is a pixi environment, which
leaves a door open: a workspace defined by its manifest with `rust` (or anything else pixi installs)
and its **worker mode** set to `deactivated` has no Python in it, and `pixi-run` compiles and runs
that code like any other CLI. The sources that workspace compiles are kept in the flow by `pixi-code`
and `pixi-source-files`, which write plain files into the workspace's `src` folder — useful for Python
as well, and no reason to grow a package tree in Node-RED.
That is an escape hatch for people who need a compiled language, not a second supported language: no
worker, no function node, no new protocol. It also keeps the later phases honest — what moves to a
container or a remote machine in Phase 3 and Phase 5 is the environment, whatever runs inside it.

## Guiding constraint

This is a small project maintained by one person. Scope is the main risk to it, not difficulty.
Each phase must produce something independently useful and shippable. A phase is not started until
the previous one is released, documented, and has survived contact with real flows.

## Development approach

For development and testing, everything runs in containers, including Node-RED itself, so the
environment is reproducible and dependencies stay isolated. In production, the package runs wherever
Node-RED is deployed (which may itself be a container, but that is transparent to the node).

## Positioning, and what it implies

The value proposition is *"Python in your flows, anywhere, without a rewrite"*. Reproducible
environments are how that is achieved, not what is being sold. Concretely:

- User-facing names, documentation and error messages talk about **Python environments**, not about
  pixi. `pixi` belongs in package keywords, in the "how it works" section, and in code.
- A user who has never heard of pixi must be able to get to a working flow. If a phase's design
  requires the user to understand the environment manager, that design is wrong.
- Conversely, a user who already maintains a `pixi.toml` must be able to point at it and have it
  used as-is. Power users are not forced through a simplified abstraction.

## Phase 0: Development environment ✅

Goal: a reproducible containerised development environment so work on Phase 1 can begin.

- Docker Compose configuration running Node-RED with this package installed in development mode
- pixi available inside the container for environment resolution
- Hot-reload or symlink setup so code changes are picked up without container rebuild
- Verification that the basic Node-RED + package install works in this setup

Definition of done:

- [x] Clone the repository and run one command (`docker compose up -d`) to get a working Node-RED
  instance with this package installed in development mode
- [x] The nodes are available in the palette of that instance, ready for Phase 1 implementation

## Phase 1: Local execution (MVP) ✅

Goal: replace the `exec`-node pattern with something reproducible and fast, on a single host.

In production, Python runs directly on the host where Node-RED is running. In development and
testing, everything (including Node-RED) runs in containers as established in Phase 0.

- `pixi-workspace` configuration node: define an environment by listing dependencies with version specs
  (e.g., `["python=3.9", "numpy=1"]`), internally create and manage a pixi project, resolve and install
  it, report status in the editor. Users do not need filesystem access to the host.
- `python-function` node: references an environment and stores a Python function body as text; executed
  via a persistent worker process per environment using a JSON-lines protocol for low latency. The
  worker is a synchronous, single-threaded loop: it fully processes one request from a given
  environment before starting the next.
- `pixi-run` node: references an environment and stores a command name (and optionally fixed arguments);
  executed as one process per invocation via `pixi run -e <environment> -x <command> [args...]`.
  Payload passed via stdin or argv, result captured from stdout. Non-zero exit status mapped to a
  catchable Node-RED error.
- Persistent worker process per environment for `python-function`, so start-up and imports are paid once.
- Structured request/response protocol with correlation IDs for `python-function`.
- Python exceptions (`python-function`) and non-zero exit codes (`pixi-run`) become Node-RED errors
  catchable with a `catch` node.
- Worker supervision: restart on crash, backoff, clear node status.
- Test suite with `node-red-node-test-helper`, and CI.

Definition of done:

- [x] Install the package into a `~/.node-red` directory; `pixi-workspace`, `python-function` and
  `pixi-run` appear in the palette under a `pixi` category
- [x] Declare dependencies in the node UI; the Python environment is created, resolved and installed
  internally, with status reported in the editor, and no filesystem access to the host is needed
- [x] Call a function from a flow at a few hundred messages per second:
  `test/nodes/throughput_spec.js` runs `examples/throughput.json` in a real Node-RED runtime
  (`node-red-node-test-helper`): 1000 messages through `python-function` on a single worker at
  ~3000 msg/s (threshold: 200 msg/s)
- [x] Leave it running for a week: the worker is supervised (crash → restart with backoff), Python
  exceptions and non-zero exit codes are catchable with a `catch` node, redeploy leaves no orphaned
  processes; `npm test` passes (unit + `node-red-node-test-helper` runtime tests) and CI runs it on
  every PR

Implementation instructions: [docs/agent/MVP.md](./docs/agent/MVP.md).

## Phase 2: Ergonomics ✅

Driven by whatever Phase 1 users complain about first. Two items, in rough priority order:

- [x] Parallel call processing. Phase 1 ran one call at a time per
  environment. A `pixi-workspace` now chooses how its worker executes `call` requests, with a
  **Worker mode** field in the node UI (`NRPYRUN_WORKER_MODE` in the worker; pool sizes come from
  `NRPYRUN_WORKER_MAX_THREADS` / `NRPYRUN_WORKER_MAX_PROCESSES`):
    - `auto` (default): `threads` on a no-GIL (free-threaded) build, `processes` on a regular GIL
      build, so CPU-bound functions run in parallel either way.
    - `threads`: a thread pool inside the worker. Real parallelism only without the GIL, but
      I/O-bound calls overlap regardless.
    - `processes`: a `spawn` process pool, so CPU-bound calls run in parallel with the GIL. Payload
      and result cross the boundary by pickle, one interpreter per process, no shared state.
    - `sequential`: the Phase 1 behaviour, one request at a time on the reader thread. Lowest
      latency and highest throughput for cheap calls, and the only mode where all calls share one
      interpreter's state.
    - `deactivated`: no worker process at all, for a workspace whose environment has no Python
      interpreter (the Rust escape hatch above). `pixi-run` works in it, `python-function` reports
      an error instead of queueing behind a worker that will never arrive. Covered by
      `test/nodes/pixi-workspace_spec.js`.

  Responses are correlated by request id, so parallel calls may complete out of order; `define` and
  `ping` stay on the reader thread, so a definition always precedes the calls behind it. A pool
  process rebuilds a redefined function from its source, keyed by a definition version. Covered by
  `test/lib/worker_modes_spec.js` (spawns the real worker), `python/tests/` (stdlib unittest) and
  `examples/parallel_task_test.json`.
- [x] Direct TOML editing: the workspace node has a **Define the environment by** choice between the
  simple dependency list and writing the complete `pixi.toml` in a TOML-highlighted editor. The
  manifest is written to the workspace and installed with `pixi install` (never `pixi add`, which
  would rewrite it); a workspace that already exists hands its own `pixi.toml` to the editor, so
  switching modes shows the file that is really in use. The two editors are not convertible, and the
  dialog says so where the field is read: saving a manifest takes over the environment definition,
  and going back to the dependency list discards that text. Neither code editor Node-RED can use
  knows TOML out of the box — its Ace build ships a fixed list of modes (Python, YAML, properties,
  …) with no TOML among them, and its Monaco bundle has no TOML language — so the node defines both
  grammars itself, which is what makes the manifest highlighted rather than plain text. Covered by
  `test/lib/project-manager_spec.js` (creation from a manifest, with the real pixi CLI for one case)
  and `test/nodes/pixi-workspace_spec.js` (mode, validation, startup reconciliation, the manifest
  endpoint the editor reads), with the dependency-list tests left as they were;
  `test/nodes/pixi-workspace_editor_spec.js` pins the highlighting on both editors.

Both items are in **1.0.0**. Because that tag is the first release, the Phase 2 behaviour reaches
users together with the Phase 1 one rather than as a separate version; the parallel execution has
not yet been through months of unattended flows, so treat a new workspace's worker mode as something
to watch in production.

## Phase 3: Container execution (next)

Goal: create separate containers to execute Python code, with one image per Python environment. In
development and testing, that means several containers running at once: the container holding
Node-RED (as in Phase 0/1) plus separate containers executing individual Python functions or tests.

- Build a container image from an environment definition; the lockfile makes this reproducible and cacheable.
- Run each Python worker in its own isolated container, talking over a socket or HTTP instead of stdio.
- Resource limits, restart policies, health checks per container.
- Attach to an already-running container, for users who deploy images themselves.

The Phase 1 wire protocol is deliberately transport-agnostic so this phase is a new transport, not a
new protocol.

## Phase 4: Orchestrator-backed execution (optional)

For users who already run an orchestrator and want retries, concurrency limits, run history and an
observability UI without this project reimplementing any of it: allow the container tier to dispatch
to an existing orchestrator deployment instead of to a directly managed container.

This phase is optional. Requiring an orchestrator for the common case would violate design
principle 1 and would not be welcome in the Node-RED ecosystem.

## Phase 5: Cloud execution

Goal: run a job too heavy for the gateway somewhere else, without the flow author learning cloud
infrastructure.

- Dispatch a function to a cloud instance via SkyPilot, on-demand and spot.
- Ship the environment and inputs, retrieve outputs, tear down.
- Guardrails: cost ceilings, timeouts, explicit opt-in.

This is where the project stops being incrementally better than the `exec` node and becomes
something with no real equivalent. It also has the most unknowns, which is why it is last.

## Phase 6: Payload and schema ergonomics (optional)

None of this is needed for the common case, so it sits outside the main sequence and is not
scheduled. Phase 2 covers concurrency and TOML editing only; these three items can be picked up in
any order once someone asks for one.

- [ ] Optional input/output schemas, validated at the boundary and surfaced in the editor.
- [ ] Streaming and generator support: one input message producing many output messages.
- [ ] Efficient handling of non-JSON payloads (arrays, dataframes, bytes) without a JSON round-trip.

## Possible side artifacts

Not part of this package, but natural by-products worth publishing separately:

- A SkyPilot-backed worker type for a Python orchestrator (useful outside Node-RED entirely).
- A reference industrial stack (ingestion, storage, dashboards) as the flagship example.

## Out of scope, indefinitely

- Managing Node-RED instances themselves (fleet management, multi-tenancy). Other projects do this.
- Bundling or installing the environment manager.
- Windows-specific process management beyond what works out of the box. Linux is the primary target;
  other platforms are best-effort.
- Any feature that makes local execution require infrastructure beyond Node-RED and pixi.
