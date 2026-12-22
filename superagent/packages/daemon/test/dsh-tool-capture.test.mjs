// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The real DSH 0.3.0-rc.3 tool turn: `dsh-0.3.0-rc.3-tool-turn.json` was
// captured by capture-dsh-tool-turn.mjs through the product worker path
// (DshSessionClient + DshSessionBook/DshWorkerPool, fake provider toolCall and
// fake action socket). These tests feed the captured tool/call and tool/result
// payloads to the one turn reducer both consumers use, then pin the reducer
// branches the capture could not exercise with synthetic payloads marked as
// such. No process is started and no network is touched here.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { DSH_BRIDGE_CLI_METHODS, DSH_BRIDGE_ID, DSH_BRIDGE_VERSION, assertSupportedDshVersion } from '../src/dsh-contract.mjs';
import { applyDshTurnEvent, dshTurnOutcome, dshTurnState } from '../src/dsh-turn.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixturePath = path.join(here, 'fixtures', 'dsh-0.3.0-rc.3-tool-turn.json');
const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
const rc1Path = path.join(here, 'fixtures', 'dsh-0.3.0-rc.1-turn.json');
const events = fixture.events;
const effect = (state, event) => applyDshTurnEvent(state, { event });

test('the rc.3 tool fixture is the captured 27-event / 17-type worker tool turn', () => {
  assert.equal(fixture.dshVersion, '0.3.0-rc.3');
  assert.equal(assertSupportedDshVersion(fixture.dshVersion), fixture.dshVersion);
  assert.match(fixture.capturedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
  assert.equal(typeof fixture.sourceRef, 'string');
  assert.ok(fixture.sourceRef.length > 0);
  assert.equal(fixture.bridge.id, DSH_BRIDGE_ID);
  assert.equal(fixture.bridge.version, DSH_BRIDGE_VERSION);
  assert.deepEqual([...fixture.bridge.methods].sort(), [...DSH_BRIDGE_CLI_METHODS].sort());

  assert.equal(fixture.sessionId, '00000000-0000-4000-8000-000000000001');
  assert.equal(fixture.workerResult.nativeSession, fixture.sessionId);
  assert.equal(fixture.workerResult.error, null);
  assert.equal(fixture.workerResult.truncated, false);

  assert.equal(events.length, 27);
  assert.deepEqual(events.map(event => event.seq), Array.from({ length: 27 }, (_, index) => index));
  const counts = {};
  for (const event of events) counts[event.type] = (counts[event.type] ?? 0) + 1;
  assert.equal(Object.keys(counts).length, 17);
  assert.deepEqual(counts, {
    'permission/preset': 1,
    'sandbox/mode': 1,
    'approval/policy': 1,
    'workspace-root/change': 1,
    'agent/inbox/spliced': 4,
    'turn/start': 1,
    'step/start': 2,
    'system/message': 1,
    'user/message': 5,
    'request/header': 1,
    'request/context': 1,
    'session/title': 1,
    'assistant/message': 2,
    'tool/call': 1,
    'tool/result': 1,
    'step/end': 2,
    'turn/end': 1,
  });
  // rc.3 vs rc.1 fixture classes are pinned in the last test; the two lines
  // here pin the capture they were observed in.
  assert.equal(Object.hasOwn(counts, 'workspace-root/change'), true);
  assert.equal(Object.hasOwn(counts, 'model/selection'), false);

  // Temp paths are normalized to the stable placeholder; the capture root
  // itself never reaches the checked-in fixture.
  assert.equal(events.find(event => event.type === 'workspace-root/change').data.cwd,
    '/tmp/ovsa-dsh-capture/workspace/tasks/tc1');
  assert.doesNotMatch(JSON.stringify(fixture), /\/tmp\/ovsa-capture-tool-/);
});

test('the captured tool/call and tool/result payloads are the rc.3 wire shape', () => {
  const call = events[20];
  const result = events[21];
  assert.equal(call.type, 'tool/call');
  assert.deepEqual(call.data, {
    turn: 1,
    step: 1,
    callId: 'call-1',
    name: 'mcp__personal_agent__task_report',
    arguments: '{}',
  });
  assert.equal(call.data.arguments, '{}');

  assert.equal(result.type, 'tool/result');
  assert.deepEqual(result.sourceEventSeqs, [20]);
  assert.equal(result.surfaceOp, 'append');
  assert.equal(result.data.turn, 1);
  assert.equal(result.data.step, 1);
  assert.equal(result.data.message.role, 'tool');
  assert.deepEqual(result.data.message.source, { kind: 'tool', callId: 'call-1' });
  assert.equal(result.data.message.toolCallId, 'call-1');
  assert.equal(result.data.message.isError, false);
  assert.deepEqual(result.data.message.content, [
    { type: 'text', text: 'tool task_report ok (authority=capture-authority-1)' },
  ]);
  assert.match(result.data.message.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  // data.error is absent on the captured success (the reducer's data.error
  // branch is covered with a synthetic payload below).
  assert.equal(Object.hasOwn(result.data, 'error'), false);

  assert.deepEqual(fixture.toolEvents, [call, result]);
});

test('the captured tool/call and tool/result reduce to the driver effects', () => {
  const state = dshTurnState({ sessionId: fixture.sessionId });
  const bySeq = new Map();
  for (const event of events) bySeq.set(event.seq, effect(state, event));

  const toolCall = bySeq.get(20);
  assert.deepEqual(toolCall, [{
    type: 'tool-call', id: 'call-1', name: 'task_report', server: 'personal_agent', input: {},
  }]);
  const toolResult = bySeq.get(21);
  assert.deepEqual(toolResult, [{
    type: 'tool-result', id: 'call-1', failed: false,
    output: 'tool task_report ok (authority=capture-authority-1)',
  }]);
  // The nested tool-call block in assistant/message is not a second effect;
  // only the dedicated tool/call event produces tool-call.
  const toolEffects = [...bySeq].flatMap(([seq, list]) =>
    list.filter(item => item.type === 'tool-call' || item.type === 'tool-result')
      .map(item => `${seq}:${item.type}`));
  assert.deepEqual(toolEffects, ['20:tool-call', '21:tool-result']);

  // The whole captured turn reduces the same way both consumers read it.
  const effectLog = [...bySeq].flatMap(([seq, list]) => list.map(item => `${seq}:${item.type}`));
  assert.deepEqual(effectLog, [
    '11:user-message', '12:user-message', '13:user-message', '14:user-message', '15:user-message',
    '19:usage', '20:tool-call', '21:tool-result', '24:text', '24:usage', '26:turn-end',
  ]);
  assert.deepEqual(bySeq.get(19), [{
    type: 'usage', usage: { inputTokens: 7, outputTokens: 5, reasoningTokens: 0 },
  }]);
  assert.deepEqual(bySeq.get(24), [
    { type: 'text', text: 'done' },
    { type: 'usage', usage: { inputTokens: 14, outputTokens: 10, reasoningTokens: 0 } },
  ]);
  assert.deepEqual(bySeq.get(26), [{ type: 'turn-end', reason: { kind: 'completed' } }]);

  const outcome = dshTurnOutcome(state);
  assert.equal(outcome.error, null);
  assert.equal(outcome.failure, null);
  assert.equal(outcome.truncated, false);
  assert.equal(outcome.terminal.kind, 'completed');
  assert.equal(outcome.text, 'done');
  assert.equal(outcome.reasoning, '');
  assert.deepEqual(outcome.usage, { inputTokens: 14, outputTokens: 10, reasoningTokens: 0 });
  assert.equal(Object.hasOwn(outcome.usage, 'cachedInputTokens'), false);
  assert.equal(outcome.nativeSession, fixture.sessionId);

  // The worker pool's recorded result agrees with this reducer replay.
  assert.equal(fixture.workerResult.text, outcome.text);
  assert.deepEqual(fixture.workerResult.usage, outcome.usage);
  // The prompt answer names the user/message event that reported consumption.
  const promptUser = events.find(event => event.type === 'user/message'
    && event.data.content?.[0]?.text === fixture.prompt.request.contentBlocks[0].text);
  assert.ok(promptUser, 'the prompt text is reported as a user/message event');
  assert.equal(promptUser.data.id, fixture.prompt.response.messageId);
  assert.equal(state.seen.has(promptUser.data.id), true);
});

test('non-JSON tool arguments fall back to the raw string (synthetic reducer payload, not capture evidence)', () => {
  // The rc.3 capture carries arguments:"{}"; this pins toolCall()'s JSON.parse
  // catch branch, not a captured wire value.
  const state = dshTurnState();
  const [fallback] = effect(state, {
    type: 'tool/call', seq: 0,
    data: { callId: 'c-raw', name: 'mcp__fs__read_file', arguments: '{"path": not-json' },
  });
  assert.deepEqual(fallback, {
    type: 'tool-call', id: 'c-raw', name: 'read_file', server: 'fs', input: '{"path": not-json',
  });

  // A name without the MCP prefix stays whole and has no server.
  const [plain] = effect(state, {
    type: 'tool/call', seq: 1,
    data: { callId: 'c-plain', name: 'plain_tool', arguments: '{}' },
  });
  assert.equal(plain.name, 'plain_tool');
  assert.equal(plain.server, undefined);
  assert.deepEqual(plain.input, {});
});

test('isError and data.error both mark a result failed (synthetic reducer payloads, not capture evidence)', () => {
  // The real rc.3 captured result has isError:false and no data.error; these
  // synthetic payloads pin toolResult()'s two failure branches.
  const state = dshTurnState();

  const [isError] = effect(state, {
    type: 'tool/result', seq: 0,
    data: { message: { toolCallId: 'c-err', content: [{ type: 'text', text: 'tool refused' }], isError: true } },
  });
  assert.deepEqual(isError, { type: 'tool-result', id: 'c-err', failed: true, output: 'tool refused' });

  const [dataError] = effect(state, {
    type: 'tool/result', seq: 1,
    data: {
      message: { toolCallId: 'c-data', content: [{ type: 'text', text: 'partial output' }], isError: false },
      error: { message: 'tool failed after side effect' },
    },
  });
  assert.deepEqual(dataError, { type: 'tool-result', id: 'c-data', failed: true, output: 'partial output' });

  // Neither marker: success (the shape the capture actually has).
  const [ok] = effect(state, {
    type: 'tool/result', seq: 2,
    data: { message: { toolCallId: 'c-ok', content: [{ type: 'text', text: 'ok' }] } },
  });
  assert.deepEqual(ok, { type: 'tool-result', id: 'c-ok', failed: false, output: 'ok' });

  // Text blocks join with '\n'; non-text blocks are ignored.
  const [joined] = effect(state, {
    type: 'tool/result', seq: 3,
    data: {
      message: {
        toolCallId: 'c-join',
        content: [{ type: 'text', text: 'one' }, { type: 'image', data: 'x' }, { type: 'text', text: 'two' }],
      },
    },
  });
  assert.equal(joined.output, 'one\ntwo');
});

test('the rc.3 tool fixture differs from the rc.1 fixture by its event classes only', () => {
  const rc1 = JSON.parse(fs.readFileSync(rc1Path, 'utf8'));
  const rc1Events = rc1.frames
    .filter(entry => entry.dir === 'dsh->daemon' && entry.method === 'session.event')
    .map(entry => entry.frame.params.event);
  const classes = list => [...new Set(list.map(event => event.type))].sort();
  const rc1Classes = classes(rc1Events);
  const rc3Classes = classes(events);

  assert.equal(rc1Events.length, 27);
  assert.equal(rc1Classes.length, 15);
  assert.equal(rc3Classes.length, 17);
  // rc.3 adds the tool events and workspace-root/change; it does not emit
  // model/selection because this capture never sends model/select.
  assert.deepEqual(rc3Classes.filter(type => !rc1Classes.includes(type)),
    ['tool/call', 'tool/result', 'workspace-root/change']);
  assert.deepEqual(rc1Classes.filter(type => !rc3Classes.includes(type)), ['model/selection']);
});
