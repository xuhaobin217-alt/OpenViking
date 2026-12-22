// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The fixed fixture and task/prompt set both arms share.

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { eventStreamHash } from './fakes/backend.mjs';

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const FIXTURE_PATH = path.join(HERE, 'fixtures', 'turn-events.json');
export const FIXTURE = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8'));
export const EVENTS = FIXTURE.events;
export const FIXTURE_SHA256 = createHash('sha256').update(fs.readFileSync(FIXTURE_PATH)).digest('hex');
export const FIXTURE_EVENT_HASH = eventStreamHash(EVENTS);
export const FIXTURE_EVENT_BYTES = EVENTS.reduce((sum, event) => sum
  + Buffer.byteLength(JSON.stringify({
    jsonrpc: '2.0', method: 'session.event',
    params: { sessionId: '00000000-0000-0000-0000-000000000000', event: { type: event.type, seq: 0, data: event.data } },
  })) + 1, 0);

export const MODEL = 'deepseek-official/deepseek-flash';
export const EFFORT = 'high';
export const FAKE_VERSION = '0.3.0-rc.4';
export const TASK_ID = 'bench-task-1';
export const ROUTER_AUTHORITY = 'bench-router-token';
export const WORKER_POLICY_AUTHORITY = 'bench-worker-token';
export const PROMPT = 'Benchmark turn: reply in one short sentence.';

export function promptFor(index) {
  return `${PROMPT} (turn ${index})`;
}

export function taskFor(root, { nativeSession = null } = {}) {
  return {
    id: TASK_ID,
    runtime: 'dsh',
    workdir: path.join(root.workspace, 'tasks', TASK_ID),
    native_session: nativeSession,
    model: MODEL,
    effort: EFFORT,
  };
}
