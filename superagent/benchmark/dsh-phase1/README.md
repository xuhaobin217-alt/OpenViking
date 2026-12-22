# Phase 1 benchmark: v1 channel arm vs v2 native lease arm (P0)

This directory holds the executable benchmark for the RFC #9663 Phase 1 design
(`dsh-rfc9663-phase1-benchmark.md`). It measures **framework overhead only**:
both arms run their own tree's real daemon-side adapter and process/IPC topology
(v1: `DshHost` manager + `channel.mjs` child + loopback TCP + driver/engine +
`WorkerExecutor`; v2: `DshSessionClient` + `SessionLease` + `DshSessionBook` +
`DshLeaseTransport` + driver/engine + `WorkerExecutor`/`DshWorkerPool` + real
`Store`), while the DSH process internals (stock server, OVSA host/bridge and
sessions plugins, model, tools) are replaced by `fakes/fake-dsh-*.mjs` over the
shared `fakes/backend.mjs`. **No model, tool, network, or real DSH is involved;
these are not real turn latencies.**

## Read this before reading numbers

- **worker and router are separate tables and are never combined into a single
  multiplier.** The worker-warm difference is attributed to **process topology**
  (v1 spawns one Node `channel.mjs` process per worker turn; v2 reuses a lease on
  the shared DSH process, 0 spawns per warm turn) — not to "lease RPC being
  faster". The router-warm conclusion only counts when it still holds against
  `v1+nodelay`; the stock `v1` router cell is dominated by the Nagle/delayed-ACK
  artifact (~40 ms/turn, see the diagnostic row).
- **CI contains 0 => 「无结论」.** P0 is pre-registered with R=5 fixed rounds,
  N=30 measured turns (2 warmups), no optional stopping. Rounds are never added
  to make a cell significant, and raw data is never pruned.
- **v1 is pinned** to `origin/feat/vika @ 78d4fef319`. `prepare-v1-tree.sh`
  exports that commit to `/tmp/ovsa-phase1-v1` and verifies that the wire/daemon
  files are byte-identical to `cf67c9ada` (empty `git diff --stat`). The v1 tree
  is never copied into the product tree; the product tree is not modified.
- **P0 -> P1 gate**: P0 = S1/S3/S4/S5/S7/S10 (+ `v1+nodelay` rows for S3/S5).
  P1 (S2/S5b/S6/S8/S9/S11/S12, `v1+W1(+nodelay)`, `v2-W2off`) is only declared
  here; `run.mjs --phase p1` refuses without an existing P0 report and P1
  runners are not implemented in this P0 delivery.
- All numbers are fake-DSH framework comparisons (a lower bound / topology
  comparison), not end-to-end turn latency. See the report's limitations
  section for the full list of deviations.

## Commands

```sh
# 1) Export the pinned v1 comparison tree (never modifies the product tree)
bash superagent/benchmark/dsh-phase1/prepare-v1-tree.sh   # -> /tmp/ovsa-phase1-v1

# 2) P0 (R=5, N=30): S1/S3/S4/S5/S7/S10 + v1+nodelay rows for S3/S5
node superagent/benchmark/dsh-phase1/run.mjs --phase p0 --rounds 5 --turns 30 \
  --v1-tree /tmp/ovsa-phase1-v1 --out /tmp/phase1-p0
# -> /tmp/phase1-p0/{meta.json,records.json,raw/,summaries/,runs/,report.md}

# Regenerate the report only
node superagent/benchmark/dsh-phase1/report.mjs --in /tmp/phase1-p0 --out /tmp/phase1-p0/report.md

# Quick validation (not evidence: R=1, 3 turns, 2 injections)
node superagent/benchmark/dsh-phase1/run.mjs --phase p0 --quick --out /tmp/phase1-quick
# Only S1 + S4 smoke
node superagent/benchmark/dsh-phase1/run.mjs --phase p0 --smoke --out /tmp/phase1-smoke

# P1 gate: refuses without an existing non-empty P0 report containing "P0 gate"
node superagent/benchmark/dsh-phase1/run.mjs --phase p1 --p0-report /tmp/phase1-p0/report.md
```

Requirements: Node v24.x (v24.22.1 used), `taskset`, `/usr/bin/time` (GNU time
with `-v`), Linux `/proc`. No real `dsh`, network or API key is needed. The
default affinity is `taskset -c 8-15` (override with `--taskset ''` to disable);
each round is a fresh runner process under a fresh temp `dataDir`/`workspace`.

## Files

| File | Purpose |
| --- | --- |
| `prepare-v1-tree.sh` | Export `78d4fef319` from the repo into `/tmp/ovsa-phase1-v1`; symlink `node_modules`; assert empty wire/daemon diff vs `cf67c9ada`; verify real v1 manager imports and fake `--version`. |
| `fixtures/turn-events.json` | The 27-event fixture turn, extracted from `superagent/packages/daemon/test/fixtures/dsh-0.3.0-rc.1-turn.json` (every `session.event` frame, `{type,data}`). |
| `fixtures.mjs` | Fixture hash/event hash, model/effort/prompt/task constants. |
| `fakes/backend.mjs` | Shared fake session state machine: sessions, bind/attempt/abandon/authority/release, open/resume, steer/prompt, 27-event replay (`user/message` ids rewritten; two `turn/end`s from the fixture), `session/wait` resolved after `turn/end`, `channel/close` resume/seal, optional durable session file, per-turn trace/hash/usage/CPU, fake stats. |
| `fakes/fake-dsh-host-v1.mjs` | v1 host wire adapter: stdin `{channel, method: bind|release|frame}` / stdout `{channel, frame}`; `host/bound`, bridge v2 hello, model info/select, initialize, working-directory/resume/steer/prompt/wait/cancel/close; `--version`. |
| `fakes/fake-dsh-v2.mjs` | v2 stdio JSON-RPC adapter: bridge v4 hello (methods: steer/cancel/models/modelInfo/modelSelect/bind/abandon/authority/release), initialize, `ovsa/session/*`, stock `session/*`, model info/select, shutdown; `--version`. |
| `arms/common.mjs` | Logger, temp root, spawn-counting injection seams, `/proc` tree snapshots (CPU ticks, RSS, procs), trace/stats parsers, medians. |
| `arms/v1.mjs` | Real v1 `DshHost`/`channel`/driver/engine/`WorkerExecutor`/`Store` wiring; `nodelay` diagnostic wraps `net.createServer` (no product change); host kill recovery. |
| `arms/v2.mjs` | Real v2 `DshSessionClient`/`SessionLease`/`DshSessionBook`/`DshLeaseTransport`/driver/engine/`WorkerExecutor`/`Store` wiring; mirrors daemon `ensureDshClient` and the single automatic client restart on connection loss. |
| `arms/runner.mjs` | One scenario x arm x round in a fresh process; per-turn wall and runner CPU, spawn deltas, trace alignment, recovery loop; writes summary JSON + per-turn JSONL. |
| `scenarios.mjs` | P0 declarations (S1/S3/S4/S5/S7-router/S7-worker/S10-router/S10-worker), P1 declarations, v1 pin/wire paths. |
| `sampler.mjs` | External `/proc` sampler for peak process count and peak summed RSS of the runner tree. |
| `orchestrator.mjs` | A/B interleaving per round (`v1`/`v1-nodelay`/`v2`; reversed on even rounds; A/A blocks a/b), runner under `taskset` + `/usr/bin/time -v`, meta collection (v1 pin/wire diff, v2 HEAD/dirty, env, loadavg), records. |
| `run.mjs` | CLI; P1 gate; runs P0 and writes `report.md`. |
| `report.mjs` | Markdown report: summary verdicts, worker/router separate tables, Nagle column, paired bootstrap CIs (round-level + turn-level hierarchical), A/A noise floor, parity/spawn checks, P0 gate, deviations, raw paths. |

## Measurement definitions

- **turn wall**: runner `hrtime` from `runtime.submit()` (router) or
  `executor.start()` (worker) to the terminal callback / `.done`; fake replay is
  synchronous (`setImmediate`), no sleep. `PHASE1_TURN_DELAY_MS` exists only as a
  future diagnostic and is unused in P0.
- **tree CPU**: `/usr/bin/time -v` user+system of the runner and waited
  descendants for the whole run (cold+warm+stop). **warm tree CPU/turn**:
  delta of `/proc/<pid>/stat` utime+stime+cutime+cstime over the live tree
  between the start and end of the measured turns, divided by N (10 ms jiffy
  granularity; v2's short turns are aggregated over the N rounds). **runner
  CPU/turn**: `process.cpuUsage()` delta around each turn (µs).
- **spawns**: injected seams — v1 engine `spawn` (probe/channel), `DshHost`
  `spawnHost` (host), `WorkerExecutor.spawn` (channel); v2 client `spawnChild`
  (DSH) and engine `spawn` (probe); plus fake trace spawn lines as cross-check.
- **procs / RSS**: runner-tree `/proc` sampling (external sampler every 15 ms for
  peak; runner snapshot before measured turns for idle). RSS is the sum of
  `VmRSS` over the tree (shared pages counted; not PSS).
- **recovery**: inject `SIGKILL` into the fake backend -> next successful turn's
  terminal; `killObservedMs` is until the arm observes the loss; per-round
  median and success count reported.
- **parity**: every turn's trace records `events=27`, a normalized
  `eventHash` (user/message id and seq normalized; equal across arms/restarts),
  `eventBytes`, assistant text and summed usage; the report checks all measured
  turns against the fixture hash and cross-arm event bytes.

## P0 scenarios

| id | title | arms | notes |
| --- | --- | --- | --- |
| S1 | router/cold-start | v1, v2 | fresh runner + dataDir; ready and first-turn; v2 calls `ensureDshClient()` before `runtime.start()` (mirrors daemon boot). |
| S3 | router/warm-turn | v1, v1-nodelay, v2 | 2 warmup + 30 measured turns, same session; `v1-nodelay` is diagnostic only. |
| S4 | worker/first-turn | v1, v2 | shared backend already up (v1: router engine start brings the host up; v2: client + router lease); new task first turn. |
| S5 | worker/warm-turn | v1, v1-nodelay, v2 | first turn (after S4 state) + 2 warmup + 30 measured; same task. |
| S7-router | restart/shared-backend-loss (router) | v1, v2 | warmup, then 5 x SIGKILL fake host/DSH; recovery time/success; v2 restart budget reset per injection (documented deviation). |
| S7-worker | restart/shared-backend-loss (worker) | v1, v2 | minimal backend (no router) to avoid router reconnect interference; v1 next channel bind restarts host; v2 waits for daemon client restart then next turn. |
| S10-router | control/aa (router warm) | v1, v1-nodelay, v2 | same warm workload, two independent blocks (a/b) per round; noise floor for S3. |
| S10-worker | control/aa (worker warm) | v1, v2 | same for S5. |

## Known confounds and deviations (also in the report)

1. `v1` stock loopback has a ~40 ms/turn Nagle/delayed-ACK stall; `v1+nodelay`
   only sets `setNoDelay(true)` on manager-accepted sockets from the harness
   (never the product tree). Router conclusions only count against the
   `v1+nodelay` cell.
2. Worker warm difference = per-turn Node channel process spawn (process
   topology), not lease RPC speed; never compose a single multiplier across
   worker and router.
3. S4/S5 start with one active router session (v1: host + router channel; v2:
   DSH + router lease on the same process). The router channel adds one idle
   Node process to v1's idle procs/RSS; this is real daemon boot topology.
4. S7 resets v2's one-automatic-restart budget per injection; S7-worker uses a
   minimal backend and a different trigger path for v1 vs v2, so its recovery
   difference is not a lease/protocol comparison.
5. `--version` probe is included in router cold start; fake version
   `0.3.0-rc.4` is tested in v1 and untested (log warning only) in v2.
6. Frames/bytes: per-turn `events` and `eventBytes` are checked; run-level
   wire totals come from fake stats. No independent trace pass and no v1
   loopback x2 derivation in P0.
7. R=5 on a shared machine: loadavg is recorded before/start/end; round-level
   bootstrap CIs are coarse. Wall verdicts additionally require the turn-level
   hierarchical CI to exclude 0; any CI containing 0 is written as 「无结论」.
8. P1, real DSH/model smoke, `v1+W1`, `v2-W2off`, W1 large frames, no-Store
   ledger diagnostic and Phase 2 are not run.
