# Spike: executing Rust code in a workspace

Branch `spike/rust-workspaces`, branched from `release/v1.0.0`. Question asked: *can
`python-workspace` / `python-function` simply become `task-workspace` / `task-function` so a flow
author uses Python or Rust interchangeably, without a rework?*

**Verdict: not by renaming. Three of the five layers already are language-agnostic and were proven
to work with Rust untouched; the function node is where the cost sits, and it is concentrated
enough that it can stay Python-only while Rust ships through the command node.**

No shipped code was changed by this spike. Nothing here is a roadmap item yet: it would need an
entry before any of it is implemented (see [ROADMAP.md](../../ROADMAP.md), Phase 3 is containers).

## What was measured

Everything below ran in the development container (`nodered/node-red:5.0.9-debian`, glibc, x86-64,
pixi 0.81.0), against a throwaway workspace built exactly the way the node's TOML mode builds one:
`mkdir`, write `pixi.toml`, `pixi install` — no `pixi init`, no `pixi add`.

The workspace manifest, written by hand:

```toml
[workspace]
name = "rust-probe"
channels = ["conda-forge"]
platforms = ["linux-64"]

[dependencies]
rust = "*"
```

and a minimal worker binary: `serde_json` plus a `mod user;` whose `run(Value) -> Result<Value,
String>` is the "function body", reading JSON lines on stdin and answering them on stdout with the
protocol's `id` / `op` / `ok` / `result` / `error` frames.

| What | Measured |
| --- | --- |
| `pixi install` on the hand-written manifest, cold | 43 s, rustc 1.100.0 / cargo 1.100.0 |
| cold `cargo build --release` (serde_json, 11 crates) | 3.5–5.0 s |
| incremental rebuild after a one-line body change | 385–465 ms (cargo: 0.35–0.38 s) |
| same rebuild with `--offline` | 387 ms |
| failed compile (type error in the body) | 84–141 ms |
| worker ready, spawned as `pixi run -e default ./target/release/rust_probe` | 24 ms (2 ms for the bare binary) |
| sequential `call` round trips, shipped `lib/protocol.js` as the client | 15.8k calls/s, 0.063 ms/call |
| 1000 pipelined `call`s, same client | 78k calls/s, 1000/1000 ok |
| user-level `Err` in the body | `ok: false` error frame with the message, worker stays alive |
| `panic!` in the body | process exits 101, stderr carries the panic, in-flight call rejected only when its own timeout fires (5 s in the probe) |
| killing the `pixi run` parent | child binary dies with it: no orphan |
| disk, one Rust workspace | `.pixi` 1.6 GB, `target/` 21 MB, `CARGO_HOME` 4.6 MB for one dependency |
| disk, for comparison, the five existing Python workspaces | 83–182 MB each |

## Layer by layer

| Layer | File | Verdict |
| --- | --- | --- |
| Environment: folders, metadata, reconciliation, ownership, cleanup | `lib/project-manager.js` | Reusable as-is. Nothing in it looks at the language. |
| Environment: manifest mode (`syncWorkspaceFromManifest`) | `lib/project-manager.js` | Reusable as-is, proven: hand-written manifest, `pixi install`, works. |
| Environment: seeded manifest (`renderManifest`) | `lib/project-manager.js` | The one Python assumption: it appends `python = "*"` when the list has no interpreter. Language-aware seeding, ~10 lines. |
| Wire protocol (framing, correlation, timeouts, readiness) | `lib/protocol.js` | Reusable unchanged, proven: the shipped codec drove the Rust binary with no modification. |
| Supervision (restart, backoff, stop, no orphans) | `lib/worker.js` | Reusable, except the launch: `buildWorkerArgs()`, `buildWorkerEnv()` and `defineFunction()` hardcode `python -m nrpyrun_worker`, `PYTHONPATH`, and "define sends source text". |
| Command execution | `nodes/python-run.js` | Already language-agnostic, proven: its argv is `pixi run -e <env> -x <command> [args]`, and `-x ./target/release/rust_probe` with the payload on stdin worked first try. |
| Function execution | `nodes/python-function.js` | **Not reusable.** See below. |
| Identity (`python-*` node types in `flows.json`, i18n keys, palette category, package name) | `package.json`, `nodes/*` | Renaming breaks every existing flow unless aliases and a migration are registered. |

## Why the function node is the expensive part

1. **`define` becomes a compile.** Python's define is a `compile()` of the body, milliseconds. Rust's
   is a cargo build: 3.5–5 s cold, ~0.4 s per edit, and the workspace therefore has to own a
   generated crate (`Cargo.toml`, `src/main.rs`, `src/user.rs`), not just a manifest.
2. **Cargo dependencies are not pixi dependencies.** `cargo add serde_json` wrote a `Cargo.toml` and
   `Cargo.lock` into the workspace. In manifest mode the user's `pixi.toml` is the environment's
   source of truth, so crates need a second surface — either a node field or a crate manifest the
   workspace manages — which breaks the "one manifest describes the environment" story that the
   TOML mode is built on.
3. **The body contract differs.** "Text that sees `payload`, with imports pre-imported" cannot compile
   as Rust. The user's code becomes a `fn` with a signature, the boundary value is
   `serde_json::Value` unless conversion helpers are hand-written, and "Imports" becomes `use`
   statements. The node can wrap a body in a template, but the help text, the fields and the errors
   all change.
4. **Panics are not exceptions.** A Python exception is per call. A Rust panic killed the worker
   (exit 101) and left the in-flight request hanging until its timeout, which under today's
   supervision means a 5 s stall plus a restart-with-backoff — and panics are how Rust reports index,
   bounds and overflow bugs. Catching them needs `catch_unwind` in the generated wrapper, or a
   process-per-call mode with a different throughput profile.
5. **Compile errors need a UI.** Feedback is fast (84–141 ms), but rustc diagnostics have to reach the
   node status and the editor, which is new surface.

Two costs also sit outside the node's logic: a Rust workspace is ~9–19× the size of a Python one
(1.6 GB vs 83–182 MB), which cuts against "light enough to install on a gateway", and `CARGO_HOME`
needs pinning per workspace or to the pixi root, otherwise cargo writes into `$HOME/.cargo` and
workspaces leak into each other.

## Recommendation

- Keep the **workspace** language-neutral if the naming is worth a breaking change: a `task-workspace`
  whose manifest decides what is installed, with the seeded manifest no longer injecting `python`.
  The environment layer supports this today.
- Keep the **function** node Python-only.
- Give Rust the **command** node, which needs no new code: it already runs
  `pixi run -e <env> -x <command>`, so `cargo run --release` or a built binary is a workspace
  command. Rust users get the environment guarantees (locked toolchain, no system OpenSSL hunting,
  reproducible on a gateway) that are the reason to use this package at all, and a compile they
  explicitly ask for rather than one hidden inside a deploy.
- Add a `rust-function` node only if in-flow Rust *functions* are genuinely wanted, as a sibling of
  `python-function` with its own build lifecycle, not as a generalization of it.

That answer means "interchangeably" holds where the user's mental model puts it — one workspace, add
`rust` or `python`, use either — and stops at the point where a compiled language changes what a
function node is.

## Reproducing

The probe lived in `.scratch/` (gitignored, deleted after the spike). To rebuild it: create a
workspace with the manifest above, `pixi install`, write the crate (a `mod user;` plus a stdin
JSON-lines loop that answers `ping` / `call` and reports `{"op": "ready", "protocol": 1}` first),
`pixi run -e default cargo build --release`, then drive it with `lib/protocol.js` from Node. Set
`CARGO_HOME` inside the workspace to keep the registry cache out of `$HOME`.
