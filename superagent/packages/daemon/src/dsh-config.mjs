// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// DSH's two configuration layouts and the skill roots setup lets the owner
// enable. Manifest values store logical root ids, not absolute paths: changing
// the workspace in setup must move workspace/project roots with it.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeDshBindSpec } from './dsh-contract.mjs';

export const DSH_HOME_ISOLATED = 'isolated';
export const DSH_HOME_SHARED = 'shared';
export const DSH_HOME_MODES = Object.freeze([DSH_HOME_ISOLATED, DSH_HOME_SHARED]);

export function dshHomeMode(value) {
  return value === DSH_HOME_SHARED ? DSH_HOME_SHARED : DSH_HOME_ISOLATED;
}

export function dshHostHome(environment = process.env, fallback = os.homedir()) {
  return environment?.HOME || environment?.USERPROFILE || fallback;
}

export function dshHomePath({ dataDir, mode = DSH_HOME_ISOLATED, homeDir = os.homedir() } = {}) {
  if (dshHomeMode(mode) === DSH_HOME_SHARED) return path.join(homeDir, '.dsh');
  if (typeof dataDir !== 'string' || !dataDir) throw new Error('dsh dataDir is required');
  return path.join(dataDir, 'dsh', 'home');
}

export function dshAgentsHomePath({ dataDir, mode = DSH_HOME_ISOLATED, homeDir = os.homedir() } = {}) {
  if (dshHomeMode(mode) === DSH_HOME_SHARED) return path.join(homeDir, '.agents');
  if (typeof dataDir !== 'string' || !dataDir) throw new Error('dsh dataDir is required');
  return path.join(dataDir, 'dsh', 'agents');
}

export const DSH_SKILL_ROOTS = Object.freeze([
  Object.freeze({ id: 'workspace-dsh', modes: DSH_HOME_MODES }),
  Object.freeze({ id: 'project-agents', modes: DSH_HOME_MODES }),
  Object.freeze({ id: 'host-agents', modes: DSH_HOME_MODES }),
  Object.freeze({ id: 'host-dsh', modes: DSH_HOME_MODES }),
  Object.freeze({ id: 'data-dsh', modes: Object.freeze([DSH_HOME_ISOLATED]) }),
  Object.freeze({ id: 'data-agents', modes: Object.freeze([DSH_HOME_ISOLATED]) }),
]);

export function dshSkillRootChoices(mode = DSH_HOME_ISOLATED) {
  const normalized = dshHomeMode(mode);
  return DSH_SKILL_ROOTS.filter(root => root.modes.includes(normalized)).map(root => root.id);
}

export function defaultDshSkillRoots(mode = DSH_HOME_ISOLATED) {
  const normalized = dshHomeMode(mode);
  return dshSkillRootChoices(normalized).filter(id => normalized === DSH_HOME_SHARED || !id.startsWith('host-'));
}

export function dshProjectRoot(workspace) {
  const resolved = path.resolve(workspace);
  let current = resolved;
  for (;;) {
    if (fs.existsSync(path.join(current, '.git'))) return current;
    const parent = path.dirname(current);
    if (parent === current) return resolved;
    current = parent;
  }
}

export function dshSkillDirectories({
  workspace, dataDir, mode = DSH_HOME_ISOLATED, selected,
  homeDir = os.homedir(),
} = {}) {
  if (typeof workspace !== 'string' || !workspace) throw new Error('dsh workspace is required');
  const choices = dshSkillRootChoices(mode);
  const enabled = new Set(selected === undefined ? defaultDshSkillRoots(mode) : selected.filter(id => choices.includes(id)));
  const projectRoot = dshProjectRoot(workspace);
  const directories = {
    'workspace-dsh': path.join(workspace, '.dsh', 'skills'),
    'project-agents': path.join(projectRoot, '.agents', 'skills'),
    'host-agents': path.join(homeDir, '.agents', 'skills'),
    'host-dsh': path.join(homeDir, '.dsh', 'skills'),
    'data-dsh': path.join(dshHomePath({ dataDir, mode, homeDir }), 'skills'),
    'data-agents': path.join(dshAgentsHomePath({ dataDir, mode, homeDir }), 'skills'),
  };
  return choices.filter(id => enabled.has(id)).map(id => directories[id]);
}

// The environment fields the daemon config exposes for DSH. `helpers` are the
// generic env readers (`enumEnv`, `intEnv`, `jsonStringArrayEnv`), passed in so
// this module owns the DSH keys without importing the config module back.
export function readDshConfigEnv(env, { enumEnv, intEnv, jsonStringArrayEnv }) {
  const dshHomeMode = enumEnv('OV_SUPERAGENT_DSH_HOME_MODE', 'isolated', ['isolated', 'shared']);
  const dshSkillRoots = jsonStringArrayEnv('OV_SUPERAGENT_DSH_SKILL_ROOTS', defaultDshSkillRoots(dshHomeMode));
  const allowedSkillRoots = new Set(dshSkillRootChoices(dshHomeMode));
  if (dshSkillRoots.some(root => !allowedSkillRoots.has(root)) || new Set(dshSkillRoots).size !== dshSkillRoots.length) {
    throw new Error('OV_SUPERAGENT_DSH_SKILL_ROOTS contains an unknown or repeated root for the selected DSH mode');
  }
  return {
    dshBin: env.DSH_BIN || 'dsh',
    dshVersion: env.OV_SUPERAGENT_DSH_VERSION || null,
    dshHomeMode,
    dshSkillRoots: Object.freeze([...dshSkillRoots]),
    // Model routes are DSH's own settings document, not a daemon setting and
    // not a manifest field: DSH's own settings service is the only writer, and
    // `ovsa dsh model` plus `/model` are the only callers. This is the effort a
    // fresh instance starts with; the union is what DSH understands for a route
    // (llm-pi-ai/src/catalog.ts).
    dshEffort: enumEnv(
      'OV_SUPERAGENT_DSH_EFFORT',
      'high',
      ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    ),
    // How long a start may take, measured from spawn to the end of the
    // handshake. A dsh launched from source is two `node --import tsx` runs
    // (the version probe and the process itself), and on a loaded machine that
    // is seconds of wall time for work that is milliseconds when idle -- long
    // enough to blow a 30 s bound while an unpack and a second instance start
    // at the same time. A start that times out fails the daemon, so the bound
    // is adjustable.
    dshStartTimeoutMs: intEnv('OV_SUPERAGENT_DSH_START_TIMEOUT_MS', 30_000, { min: 1_000 }),
    // Process recycling (SPEC §5.3, D3): once this many released sessions are
    // still resident, the shared process is replaced at an idle boundary.
    dshRecycleSealedSessions: intEnv('OV_SUPERAGENT_DSH_RECYCLE_SEALED_SESSIONS', 64, { min: 1, max: 10_000 }),
    // DSH worker turns running at once: 0 (absent) leaves them to the
    // scheduler's own slots, as for every other runtime; a positive value is an
    // optional cap bounded at 16, the ceiling the 0.3.0 measurements support.
    // dsh-worker.mjs clamps it again.
    dshWorkerConcurrency: intEnv('OV_SUPERAGENT_DSH_WORKER_CONCURRENCY', 0, { min: 0, max: 16 }),
  };
}

// The bind spec a DSH session is created with (SPEC §5.2): the role and owner
export function dshBindSpec({ config = {}, role, owner, workspace, policy, authority }) {
  const skillDirs = dshSkillDirectories({
    workspace, dataDir: config.dataDir, mode: config.dshHomeMode, selected: config.dshSkillRoots, homeDir: dshHostHome(),
  });
  return normalizeDshBindSpec({
    role, owner, policy, cwd: workspace, skillDirs, socketPath: config.actionSocketPath, authority,
  });
}
