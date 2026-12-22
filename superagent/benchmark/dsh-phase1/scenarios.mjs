// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Scenario declarations. P0 is pre-registered in
// dsh-rfc9663-phase1-benchmark.md §2/§4.3: S1/S3/S4/S5/S7/S10 plus the
// `v1+nodelay` diagnostic rows for S3/S5. P1 is declared but refused unless a
// valid P0 report is passed to `run.mjs --phase p1`.

export const PHASE1_VERSION = 'phase1-p0-v1';
export const ROUNDS = 5;
export const TURNS = 30;
export const WARMUP = 2;
export const INJECTIONS = 5;

export const P0_SCENARIOS = [
  {
    id: 'S1', title: 'router/cold-start', role: 'router', runner: 'S1',
    arms: ['v1', 'v2'], rounds: ROUNDS, turns: 1, warmup: 0,
    primary: 'ready / first-turn wall + tree CPU',
  },
  {
    id: 'S3', title: 'router/warm-turn', role: 'router', runner: 'S3',
    arms: ['v1', 'v1-nodelay', 'v2'], rounds: ROUNDS, turns: TURNS, warmup: WARMUP,
    primary: 'per-turn wall + tree CPU/turn (Nagle single column: v1+nodelay)',
  },
  {
    id: 'S4', title: 'worker/first-turn', role: 'worker', runner: 'S4',
    arms: ['v1', 'v2'], rounds: ROUNDS, turns: 1, warmup: 0,
    primary: 'first-turn wall + tree CPU + spawns',
  },
  {
    id: 'S5', title: 'worker/warm-turn', role: 'worker', runner: 'S5',
    arms: ['v1', 'v1-nodelay', 'v2'], rounds: ROUNDS, turns: TURNS, warmup: WARMUP,
    primary: 'per-turn wall + tree CPU/turn + spawns/turn (process topology: channel spawn vs lease reuse)',
  },
  {
    id: 'S7-router', title: 'restart/shared-backend-loss (router)', role: 'router', runner: 'S7-router',
    arms: ['v1', 'v2'], rounds: ROUNDS, injections: INJECTIONS,
    primary: 'inject -> next turn terminal recovery time, success rate',
  },
  {
    id: 'S7-worker', title: 'restart/shared-backend-loss (worker)', role: 'worker', runner: 'S7-worker',
    arms: ['v1', 'v2'], rounds: ROUNDS, injections: INJECTIONS,
    primary: 'inject -> next turn terminal recovery time, success rate',
  },
  {
    id: 'S10-router', title: 'control/aa (router warm)', role: 'router', runner: 'S10-router',
    arms: ['v1', 'v1-nodelay', 'v2'], rounds: ROUNDS, turns: TURNS, warmup: WARMUP, aa: true,
    primary: 'A/A noise floor for S3',
  },
  {
    id: 'S10-worker', title: 'control/aa (worker warm)', role: 'worker', runner: 'S10-worker',
    arms: ['v1', 'v2'], rounds: ROUNDS, turns: TURNS, warmup: WARMUP, aa: true,
    primary: 'A/A noise floor for S5',
  },
];

// Declared in the design (§2) but NOT run in P0. `run.mjs --phase p1` refuses
// without a P0 report; P1 is only started after the P0 gate is reviewed.
export const P1_SCENARIOS = [
  { id: 'S2', title: 'router/cold-session' },
  { id: 'S5b', title: 'worker/warm-turn-seal (v1 seal semantics)' },
  { id: 'S6', title: 'worker/concurrent-2 and concurrent-4' },
  { id: 'S8', title: 'restart/transport-loss' },
  { id: 'S9', title: 'restart/daemon-restart' },
  { id: 'S11', title: 'control/null' },
  { id: 'S12', title: 'wire/large-frame (W1 single column)' },
  { id: 'diag', title: 'v1+W1(+nodelay) and v2-W2off diagnostic cells' },
];

export const V1_PIN = '78d4fef319';
export const V1_WIRE_SAME_AS = 'cf67c9ada';
export const V2_PIN = '890df184e';
export const V1_WIRE_PATHS = [
  'superagent/packages/daemon/src/dsh-host',
  'superagent/packages/daemon/src/dsh-bridge',
  'superagent/packages/daemon/src/runtime/drivers/dsh.mjs',
  'superagent/packages/daemon/src/runtime/jsonrpc-peer.mjs',
  'superagent/packages/daemon/src/runtime/engine.mjs',
  'superagent/packages/daemon/src/worker-executor.mjs',
  'superagent/packages/daemon/src/dsh-worker.mjs',
  'superagent/packages/daemon/src/dsh-runtime.mjs',
  'superagent/managed-dsh.cjs',
];

export function armParts(arm) {
  if (arm === 'v1') return { arm: 'v1', variant: 'stock' };
  if (arm === 'v1-nodelay') return { arm: 'v1', variant: 'nodelay' };
  return { arm: 'v2', variant: 'stock' };
}

export function variantSort(arms) {
  return [...arms];
}
