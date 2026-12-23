// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
// The v5 bridge surface: every daemon-visible method is bridge-owned. The six
// formerly stock-owned methods are proxied internally and normalized; unknown
// methods are refused with -32601 and no native method is forwarded verbatim.

import { expectedBridgeCapabilities } from './dsh-capabilities-fixture.mjs';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { test } from './dsh-node-gate.mjs';
import { createBridgeHandlers, wireDshBridge } from '../src/dsh-bridge/protocol.mjs';
import { DshSessionClient } from '../src/dsh-client.mjs';
import { waitForDshTurn } from '../src/dsh-turn.mjs';
import {
  DSH_BRIDGE_CLI_METHODS, DSH_BRIDGE_DAEMON_METHODS, DSH_BRIDGE_ID, DSH_BRIDGE_VERSION,
  DSH_ERROR_CODES, DSH_METHOD_OWNER, DSH_METHODS, DSH_OVSA_EVENT_TYPES, DSH_PROTOCOL,
  DSH_STOCK_METHODS, DSH_UPSTREAM_METHODS, FORWARDED_NATIVE_METHODS, bridgeHelloSupports,
} from '../src/dsh-contract.mjs';

const createUserMessage = ({ content, source } = {}) => ({ id: 'message-1', role: 'user', content, source });
const frameText = (frame) => `${JSON.stringify(frame)}\n`;

function request(method, params, id) {
  return frameText({ jsonrpc: '2.0', id, method, params });
}

async function until(predicate, label = 'condition', timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

// A bridge wired over PassThrough stdin/stdout with a recording stock stub. The
// stub reads the forwarded input lines and writes stock frames to the bridge's
// output tap, exactly as the real sdk-jsonrpc-server transport does.
function harness(t, { agents = new Map() } = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const ctx = { agents, get: () => undefined };
  let outputText = '';
  output.on('data', (chunk) => { outputText += chunk.toString('utf8'); });
  let applied = null;
  let inputBuffer = Buffer.alloc(0);
  const forwardedLines = [];
  const forwardedChunks = [];
  const stock = {
    apply(gotCtx, config) {
      assert.equal(gotCtx, ctx);
      applied = config;
      config.input.on('data', (chunk) => {
        forwardedChunks.push(Buffer.from(chunk));
        inputBuffer = Buffer.concat([inputBuffer, Buffer.from(chunk)]);
        for (;;) {
          const newline = inputBuffer.indexOf(0x0a);
          if (newline < 0) break;
          forwardedLines.push(inputBuffer.subarray(0, newline).toString('utf8'));
          inputBuffer = inputBuffer.subarray(newline + 1);
        }
      });
      return config;
    },
  };
  wireDshBridge({ ctx, stock, createUserMessage, config: {}, input, output });
  t.after(() => { input.destroy(); output.destroy(); });
  return {
    input, output, ctx,
    applied: () => applied,
    frames: () => outputText.trim().split('\n').filter(Boolean).map(line => JSON.parse(line)),
    outputText: () => outputText,
    forwardedLines: () => [...forwardedLines],
    forwardedText: () => Buffer.concat(forwardedChunks).toString('utf8'),
    forwardedRequests: (method) => forwardedLines.map(line => JSON.parse(line)).filter(frame => frame.method === method),
    respond: (id, result) => { applied.output.write(frameText({ jsonrpc: '2.0', id, result })); },
    fail: (id, error) => { applied.output.write(frameText({ jsonrpc: '2.0', id, error })); },
    notify: (method, params) => { applied.output.write(frameText({ jsonrpc: '2.0', method, params })); },
  };
}

test('bridge v5 advertises the protocol, capabilities and session/wait, and gates old hellos', () => {
  const handlers = createBridgeHandlers({ ctx: { get() {} }, agents: new Map(), createUserMessage });
  const hello = handlers[DSH_METHODS.hello]({ capabilities: { events: true, rawEvents: true } });
  assert.equal(hello.bridge, DSH_BRIDGE_ID);
  assert.equal(hello.version, 5);
  assert.equal(hello.version, DSH_BRIDGE_VERSION);
  assert.deepEqual(hello.protocol, { name: 'ovsa-session', version: 1 });
  assert.deepEqual(hello.protocol, DSH_PROTOCOL);
  assert.deepEqual(hello.capabilities, expectedBridgeCapabilities([]), 'no hub means no subscription; the manifest is complete');
  assert.ok(hello.methods.includes(DSH_METHODS.wait));
  const advertised = Object.keys(handlers).filter(method => method !== DSH_METHODS.hello).sort();
  assert.equal(hello.methods.length, 19);
  assert.deepEqual([...hello.methods].sort(), advertised);
  assert.deepEqual([...hello.methods].sort(), [...DSH_BRIDGE_CLI_METHODS].sort());
  for (const method of hello.methods) assert.equal(DSH_METHOD_OWNER[method], 'bridge', method);

  const base = { bridge: DSH_BRIDGE_ID, version: 5, protocol: DSH_PROTOCOL, methods: [...DSH_BRIDGE_CLI_METHODS] };
  assert.equal(bridgeHelloSupports(base, DSH_BRIDGE_DAEMON_METHODS), true);
  assert.equal(bridgeHelloSupports({ ...base, version: 4 }, DSH_BRIDGE_DAEMON_METHODS), false, 'v4 is refused');
  assert.equal(bridgeHelloSupports({ ...base, version: 4, protocol: undefined }, DSH_BRIDGE_CLI_METHODS), false);
  assert.equal(bridgeHelloSupports({ ...base, protocol: undefined }, DSH_BRIDGE_DAEMON_METHODS), false, 'protocol is required');
  assert.equal(bridgeHelloSupports({ ...base, protocol: { name: 'ovsa-session', version: 2 } }, DSH_BRIDGE_DAEMON_METHODS), false);
  assert.equal(bridgeHelloSupports({ ...base, protocol: { name: 'other', version: 1 } }, DSH_BRIDGE_DAEMON_METHODS), false);
  assert.equal(bridgeHelloSupports({ ...base, methods: base.methods.filter(method => method !== DSH_METHODS.wait) }, DSH_BRIDGE_DAEMON_METHODS), false);
  assert.equal(bridgeHelloSupports({ ...base, bridge: 'other' }, DSH_BRIDGE_DAEMON_METHODS), false);
  assert.equal(bridgeHelloSupports(null, DSH_BRIDGE_DAEMON_METHODS), false);
});

test('all 20 methods are bridge-owned and none are forwarded verbatim', () => {
  assert.equal(DSH_METHOD_OWNER[DSH_METHODS.wait], 'bridge');
  const stockOwned = Object.entries(DSH_METHOD_OWNER).filter(([, owner]) => owner === 'stock').map(([method]) => method);
  assert.deepEqual(stockOwned, []);
  assert.deepEqual([...FORWARDED_NATIVE_METHODS], []);
  assert.equal(DSH_STOCK_METHODS, FORWARDED_NATIVE_METHODS, 'the deprecated alias is the retired empty list');
  assert.equal(DSH_UPSTREAM_METHODS, FORWARDED_NATIVE_METHODS);
  for (const method of [DSH_METHODS.prompt, DSH_METHODS.resume, DSH_METHODS.workingDirectoryGet,
    DSH_METHODS.initialize, DSH_METHODS.shutdown, DSH_METHODS.wait]) {
    assert.equal(DSH_METHOD_OWNER[method], 'bridge', method);
  }
  const advertised = Object.values(DSH_METHODS).filter(method => method !== DSH_METHODS.hello).sort();
  // Daemon session set = 15; CLI/control/settings handshake = all 19.
  assert.equal(DSH_BRIDGE_DAEMON_METHODS.length, 15);
  assert.equal(DSH_BRIDGE_CLI_METHODS.length, 19);
  assert.deepEqual([...DSH_BRIDGE_CLI_METHODS].sort(), advertised);
  assert.ok(DSH_BRIDGE_DAEMON_METHODS.every(method => advertised.includes(method)));
  assert.ok(!DSH_BRIDGE_DAEMON_METHODS.includes(DSH_METHODS.credentialsSet));
  assert.ok(!DSH_BRIDGE_DAEMON_METHODS.includes(DSH_METHODS.settingsMutate));
  // The owner table is a partition of DSH_METHODS.
  assert.deepEqual(Object.keys(DSH_METHOD_OWNER).sort(), Object.values(DSH_METHODS).sort());
});

test('wire hello answers protocol and capabilities and admits the five event types when subscribed', async (t) => {
  const h = harness(t);
  h.input.write(request(DSH_METHODS.hello, { capabilities: { events: true, rawEvents: true } }, 'hello-1'));
  await until(() => h.frames().length === 1, 'hello response');
  const [hello] = h.frames();
  assert.equal(hello.id, 'hello-1');
  assert.equal(hello.result.version, 5);
  assert.deepEqual(hello.result.protocol, DSH_PROTOCOL);
  assert.deepEqual(hello.result.capabilities, expectedBridgeCapabilities(DSH_OVSA_EVENT_TYPES));
  assert.ok(hello.result.methods.includes(DSH_METHODS.wait));
  assert.equal(h.forwardedLines().length, 0, 'hello is never forwarded');
});

test('session/wait is proxied under an internal id and normalized to {idle:true}', async (t) => {
  const h = harness(t);
  const clientId = 'wait-client-1';
  h.input.write(request(DSH_METHODS.wait, { sessionId: 'session-a' }, clientId));
  await until(() => h.forwardedRequests(DSH_METHODS.wait).length === 1, 'stock wait request');
  const proxied = h.forwardedRequests(DSH_METHODS.wait)[0];
  assert.deepEqual(proxied.params, { sessionId: 'session-a' });
  assert.notEqual(proxied.id, clientId, 'stock receives an internal id, not the client id');
  assert.equal(proxied.id.startsWith('ovsa-bridge-wait-'), true);
  assert.equal(h.forwardedText().includes(clientId), false, 'the client frame is not forwarded');
  assert.equal(h.frames().length, 0, 'nothing is answered until stock answers');

  // Stock emits a notification before its wait response: it must be forwarded
  // before the normalized wait response.
  h.notify('session.event', { sessionId: 'session-a', seq: 1 });
  h.respond(proxied.id, {});
  await until(() => h.frames().length === 2, 'notification and normalized response');
  assert.deepEqual(h.frames(), [
    { jsonrpc: '2.0', method: 'session.event', params: { sessionId: 'session-a', seq: 1 } },
    { jsonrpc: '2.0', id: clientId, result: { idle: true } },
  ]);
  assert.equal(h.forwardedLines().filter(line => line.includes('"session/wait"')).length, 1,
    'the stock response for the internal id is consumed, not leaked');
  assert.equal(h.outputText().includes(proxied.id), false, 'the internal id never reaches the daemon');
});

test('stock wait errors are normalized only for the two known cases; others keep their shape', async (t) => {
  const h = harness(t);
  const cases = [
    {
      id: 'missing', sessionId: 'missing', error: { code: -32603, message: 'unknown SDK session: missing' },
      expected: { code: -32603, message: 'unknown SDK session: missing', data: { code: 'SESSION_NOT_FOUND' } },
    },
    {
      id: 'not-ready', sessionId: 'session-b', error: { code: -32603, message: 'SDK server is not initialized' },
      expected: { code: -32603, message: 'SDK server is not initialized', data: { code: 'NOT_INITIALIZED' } },
    },
    {
      id: 'failed', sessionId: 'session-c', error: { code: -32603, message: 'agent failed' },
      expected: { code: -32603, message: 'agent failed', data: { code: 'BRIDGE_ERROR' } },
    },
    {
      id: 'stock-not-found', sessionId: 'session-e', error: { code: -32603, message: 'session "session-e" not found' },
      expected: { code: -32603, message: 'session "session-e" not found', data: { code: 'SESSION_NOT_FOUND' } },
    },
    {
      id: 'stock-exists', sessionId: 'session-f',
      error: { code: -32603, message: 'SDK session is already open or opening: session-f' },
      expected: {
        code: -32603, message: 'SDK session is already open or opening: session-f',
        data: { code: 'SESSION_EXISTS' },
      },
    },
    {
      id: 'custom', sessionId: 'session-d',
      error: { code: -32050, message: 'stock custom failure', data: { code: 'STOCK_CUSTOM', detail: 7 } },
      expected: { code: -32050, message: 'stock custom failure', data: { code: 'STOCK_CUSTOM', detail: 7 } },
    },
  ];
  for (const entry of cases) h.input.write(request(DSH_METHODS.wait, { sessionId: entry.sessionId }, entry.id));
  await until(() => h.forwardedRequests(DSH_METHODS.wait).length === cases.length, 'stock wait requests');
  for (const entry of cases) {
    const proxied = h.forwardedRequests(DSH_METHODS.wait).find(frame => frame.params.sessionId === entry.sessionId);
    assert.ok(proxied, entry.id);
    h.fail(proxied.id, entry.error);
  }
  await until(() => h.frames().length === cases.length, 'error responses');
  for (const entry of cases) {
    const answer = h.frames().find(frame => frame.id === entry.id);
    assert.deepEqual(answer, { jsonrpc: '2.0', id: entry.id, error: entry.expected }, entry.id);
    assert.equal('result' in answer, false, `${entry.id} must not be turned into idle`);
  }
});

test('session/wait validates sessionId as a non-empty string before touching stock', async (t) => {
  const h = harness(t);
  const invalids = [
    ['missing', undefined],
    ['number', 7],
    ['null', null],
    ['empty', ''],
    ['spaces', '   '],
  ];
  for (const [id, sessionId] of invalids) {
    h.input.write(request(DSH_METHODS.wait, sessionId === undefined ? {} : { sessionId }, id));
  }
  await until(() => h.frames().length === invalids.length, 'validation responses');
  for (const [id] of invalids) {
    const answer = h.frames().find(frame => frame.id === id);
    assert.equal(answer?.error?.code, -32602, id);
    assert.equal(answer?.error?.message, 'sessionId must be a non-empty string', id);
    assert.deepEqual(answer?.error?.data, { code: 'INVALID_PARAMS' }, id);
    assert.equal('result' in answer, false, id);
  }
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(h.forwardedLines().length, 0, 'invalid waits never reach stock');
});

test('a pending wait is released with a clear error on input EOF and never hangs', async (t) => {
  const h = harness(t);
  h.input.write(request(DSH_METHODS.wait, { sessionId: 'session-a' }, 'pending'));
  await until(() => h.forwardedRequests(DSH_METHODS.wait).length === 1, 'pending stock request');
  const proxied = h.forwardedRequests(DSH_METHODS.wait)[0];
  h.input.end();
  await until(() => h.frames().length === 1, 'released wait response');
  const [answer] = h.frames();
  assert.equal(answer.id, 'pending');
  assert.equal(answer.error?.code, -32603);
  assert.match(answer.error?.message, /the DSH bridge input closed before the stock server answered/);
  assert.deepEqual(answer.error?.data, { code: DSH_ERROR_CODES.connectionLost });
  // A late stock answer for the abandoned internal id is swallowed, not leaked.
  h.respond(proxied.id, {});
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(h.frames().length, 1);
  assert.equal(h.outputText().includes(proxied.id), false);
});

test('a pending wait is released with a clear error when the stock output closes', async (t) => {
  const h = harness(t);
  h.input.write(request(DSH_METHODS.wait, { sessionId: 'session-a' }, 'pending-output'));
  await until(() => h.forwardedRequests(DSH_METHODS.wait).length === 1, 'pending stock request');
  h.applied().output.end();
  await until(() => h.frames().length === 1, 'released wait response');
  const [answer] = h.frames();
  assert.equal(answer.id, 'pending-output');
  assert.equal(answer.error?.code, -32603);
  assert.match(answer.error?.message, /the DSH bridge (?:output|input) closed/);
  assert.deepEqual(answer.error?.data, { code: DSH_ERROR_CODES.connectionLost });
});

test('unknown requests get -32601; unknown notifications are dropped; malformed frames keep the old path', async (t) => {
  const h = harness(t);
  h.input.write(request('session/query', { sessionId: 'session-a' }, 'unknown-1'));
  h.input.write(frameText({ jsonrpc: '2.0', method: 'session/query', params: { sessionId: 'session-a' } }));
  await until(() => h.frames().length === 1, 'unknown-method response');
  assert.deepEqual(h.frames()[0], {
    jsonrpc: '2.0', id: 'unknown-1', error: { code: -32601, message: 'method not found: session/query' },
  });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(h.forwardedLines().length, 0, 'neither the unknown request nor its notification is forwarded');

  // Responses to stock server->client requests and non-JSON frames keep the old
  // forwarding path. (Bridge-owned server requests are intercepted before this.)
  h.input.write(frameText({ jsonrpc: '2.0', id: 'approval-1', result: { approved: true } }));
  h.input.write('not-json\n');
  await until(() => h.forwardedLines().length === 2, 'response and malformed frame forwarded');
  assert.ok(h.forwardedLines().includes('not-json'));
  assert.equal(h.outputText().trim().split('\n').filter(Boolean).length, 1, 'only the unknown-method response is on stdout');
});

test('the five absorbed methods are proxied, validated and normalized; nothing is forwarded verbatim', async (t) => {
  const h = harness(t);
  // Subscribe first so initialize reports the OVSA event capability.
  h.input.write(request(DSH_METHODS.hello, { capabilities: { events: true } }, 'hello'));
  await until(() => h.frames().length === 1, 'hello');
  const hello = h.frames()[0].result;
  assert.equal(hello.methods.length, 19);
  assert.ok(hello.methods.includes(DSH_METHODS.initialize));
  assert.ok(hello.methods.includes(DSH_METHODS.prompt));

  // initialize: validates required fields, owns approvalRequests and
  // normalizes the stock serverInfo with protocol/capabilities.
  h.input.write(request(DSH_METHODS.initialize, { cwd: '/workspace', provider: 'deepseek-official', model: 'deepseek-flash', approvalRequests: false }, 'init'));
  await until(() => h.forwardedRequests(DSH_METHODS.initialize).length === 1, 'stock initialize');
  let stockRequest = h.forwardedRequests(DSH_METHODS.initialize)[0];
  assert.deepEqual(stockRequest.params, {
    cwd: '/workspace', provider: 'deepseek-official', model: 'deepseek-flash', approvalRequests: true,
  });
  h.respond(stockRequest.id, { serverInfo: { name: 'deepseek-harness-sdk-runtime', version: '0.0.1' } });
  await until(() => h.frames().some(frame => frame.id === 'init'), 'initialize response');
  assert.deepEqual(h.frames().find(frame => frame.id === 'init').result, {
    serverInfo: { name: 'deepseek-harness-sdk-runtime', version: '0.0.1' },
    protocol: DSH_PROTOCOL,
    capabilities: expectedBridgeCapabilities(DSH_OVSA_EVENT_TYPES),
  });
  for (const [id, params] of [
    ['init-empty', {}],
    ['init-unknown', { cwd: '/workspace', provider: 'p', model: 'm', extra: 1 }],
    ['init-bad-max', { cwd: '/workspace', provider: 'p', model: 'm', maxTokens: 0 }],
  ]) {
    h.input.write(request(DSH_METHODS.initialize, params, id));
    await until(() => h.frames().some(frame => frame.id === id), `${id} response`);
    const frame = h.frames().find(frame => frame.id === id);
    assert.equal(frame.error?.code, -32602, id);
    assert.deepEqual(frame.error?.data, { code: 'INVALID_PARAMS' }, id);
  }
  assert.equal(h.forwardedRequests(DSH_METHODS.initialize).length, 1, 'invalid initialize never reaches stock');

  // session/prompt: text-only, validates before proxying, normalizes messageId.
  h.input.write(request(DSH_METHODS.prompt, {
    sessionId: ' session-p ', contentBlocks: [{ type: 'text', text: 'hello' }], timeZone: 'UTC',
  }, 'prompt'));
  await until(() => h.forwardedRequests(DSH_METHODS.prompt).length === 1, 'stock prompt');
  stockRequest = h.forwardedRequests(DSH_METHODS.prompt)[0];
  assert.deepEqual(stockRequest.params, {
    sessionId: 'session-p', contentBlocks: [{ type: 'text', text: 'hello' }], timeZone: 'UTC',
  });
  h.respond(stockRequest.id, { messageId: 'message-1' });
  await until(() => h.frames().some(frame => frame.id === 'prompt'), 'prompt response');
  assert.deepEqual(h.frames().find(frame => frame.id === 'prompt').result, { messageId: 'message-1' });
  for (const [id, params] of [
    ['prompt-empty', { sessionId: 'session-p', contentBlocks: [] }],
    ['prompt-image', { sessionId: 'session-p', contentBlocks: [{ type: 'image', data: 'x' }] }],
    ['prompt-unknown', { sessionId: 'session-p', contentBlocks: [{ type: 'text', text: 'hi' }], extra: true }],
  ]) {
    h.input.write(request(DSH_METHODS.prompt, params, id));
    await until(() => h.frames().some(frame => frame.id === id), `${id} response`);
    const frame = h.frames().find(frame => frame.id === id);
    assert.equal(frame.error?.code, -32602, id);
    assert.deepEqual(frame.error?.data, { code: 'INVALID_PARAMS' }, id);
  }
  assert.equal(h.forwardedRequests(DSH_METHODS.prompt).length, 1, 'invalid prompt never reaches stock');

  // session/resume: stock `{}` -> {sessionId,resumed:true}; errors are mapped.
  h.input.write(request(DSH_METHODS.resume, { sessionId: 'session-r' }, 'resume'));
  await until(() => h.forwardedRequests(DSH_METHODS.resume).length === 1, 'stock resume');
  stockRequest = h.forwardedRequests(DSH_METHODS.resume)[0];
  assert.deepEqual(stockRequest.params, { sessionId: 'session-r' });
  h.respond(stockRequest.id, {});
  await until(() => h.frames().some(frame => frame.id === 'resume'), 'resume response');
  assert.deepEqual(h.frames().find(frame => frame.id === 'resume').result, { sessionId: 'session-r', resumed: true });
  const resumeErrors = [
    ['resume-missing', 'session-r', 'session "session-r" not found', -32603, { code: 'SESSION_NOT_FOUND' }],
    ['resume-open', 'session-r', 'SDK session is already open or opening: session-r', -32603, { code: 'SESSION_EXISTS' }],
    ['resume-subagent', 'session-r', 'subagent session "session-r" cannot be resumed directly; resume its root session instead', -32602, { code: 'INVALID_PARAMS' }],
  ];
  for (const [id, sessionId, message, code, data] of resumeErrors) {
    const before = h.forwardedRequests(DSH_METHODS.resume).length;
    h.input.write(request(DSH_METHODS.resume, { sessionId }, id));
    await until(() => h.forwardedRequests(DSH_METHODS.resume).length === before + 1, `${id} forwarded`);
    const forwarded = h.forwardedRequests(DSH_METHODS.resume).at(-1);
    h.fail(forwarded.id, { code: -32603, message });
    await until(() => h.frames().some(frame => frame.id === id), `${id} response`);
    assert.deepEqual(h.frames().find(frame => frame.id === id).error, { code, message, data }, id);
  }
  h.input.write(request(DSH_METHODS.resume, { sessionId: 'session-r', bogus: true }, 'resume-bad'));
  await until(() => h.frames().some(frame => frame.id === 'resume-bad'), 'resume bad params');
  assert.deepEqual(h.frames().find(frame => frame.id === 'resume-bad').error?.data, { code: 'INVALID_PARAMS' });

  // session/working-directory/get: stock {cwd} -> {sessionId,cwd}.
  h.input.write(request(DSH_METHODS.workingDirectoryGet, { sessionId: 'session-w' }, 'cwd'));
  await until(() => h.forwardedRequests(DSH_METHODS.workingDirectoryGet).length === 1, 'stock cwd');
  stockRequest = h.forwardedRequests(DSH_METHODS.workingDirectoryGet)[0];
  assert.deepEqual(stockRequest.params, { sessionId: 'session-w' });
  h.respond(stockRequest.id, { cwd: '/work' });
  await until(() => h.frames().some(frame => frame.id === 'cwd'), 'cwd response');
  assert.deepEqual(h.frames().find(frame => frame.id === 'cwd').result, { sessionId: 'session-w', cwd: '/work' });

  // shutdown: {ok:true} is flushed before stock sees the native shutdown; the
  // stock answer settles the proxy internally and is not forwarded twice.
  h.input.write(request(DSH_METHODS.shutdown, {}, 'sd'));
  await until(() => h.forwardedRequests(DSH_METHODS.shutdown).length === 1, 'stock shutdown');
  assert.deepEqual(h.frames().find(frame => frame.id === 'sd')?.result, { ok: true },
    'response is already flushed when stock receives shutdown');
  stockRequest = h.forwardedRequests(DSH_METHODS.shutdown)[0];
  h.respond(stockRequest.id, {});
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(h.frames().filter(frame => frame.id === 'sd').length, 1, 'stock answer is not forwarded');
  h.input.write(request(DSH_METHODS.shutdown, { extra: true }, 'sd-bad'));
  await until(() => h.frames().some(frame => frame.id === 'sd-bad'), 'invalid shutdown response');
  assert.equal(h.frames().find(frame => frame.id === 'sd-bad').error?.code, -32602);
  assert.equal(h.forwardedRequests(DSH_METHODS.shutdown).length, 1, 'invalid shutdown never reaches stock');
});

test('session/wait strict success payload: empty shapes normalize, any non-empty shape is an error', async (t) => {
  const h = harness(t);
  const cases = [
    ['empty', {}, { result: { idle: true } }],
    ['null', null, { result: { idle: true } }],
    ['undefined', undefined, { result: { idle: true } }],
    ['explicit-idle', { idle: true }, { result: { idle: true } }],
    ['weird', { weird: 1 }, { error: { code: -32603, message: 'session/wait returned an unexpected success payload', data: { code: 'BRIDGE_ERROR' } } }],
    ['array', [], { error: { code: -32603, message: 'session/wait returned an unexpected success payload', data: { code: 'BRIDGE_ERROR' } } }],
    ['idle-false', { idle: false }, { error: { code: -32603, message: 'session/wait returned an unexpected success payload', data: { code: 'BRIDGE_ERROR' } } }],
  ];
  for (const [id, result, expected] of cases) {
    h.input.write(request(DSH_METHODS.wait, { sessionId: `s-${id}` }, id));
    await until(() => h.forwardedRequests(DSH_METHODS.wait).some(frame => frame.params.sessionId === `s-${id}`), `${id} forwarded`);
    const forwarded = h.forwardedRequests(DSH_METHODS.wait).find(frame => frame.params.sessionId === `s-${id}`);
    h.respond(forwarded.id, result);
    await until(() => h.frames().some(frame => frame.id === id), `${id} response`);
    const frame = h.frames().find(frame => frame.id === id);
    if (expected.result !== undefined) {
      assert.deepEqual(frame.result, expected.result, id);
      assert.equal(frame.error, undefined, id);
    } else {
      assert.deepEqual(frame.error, expected.error, id);
      assert.equal(frame.result, undefined, id);
    }
  }
});

test('createBridgeHandlers accepts an injected proxy and normalizes success and failures in isolation', async () => {
  const calls = [];
  const handlers = createBridgeHandlers({
    ctx: {}, agents: new Map(), createUserMessage,
    proxy: async (method, params) => { calls.push([method, params]); return {}; },
  });
  assert.deepEqual(await handlers[DSH_METHODS.wait]({ sessionId: '  session-a  ' }), { idle: true });
  assert.deepEqual(calls, [[DSH_METHODS.wait, { sessionId: 'session-a' }]]);
  await assert.rejects(
    () => handlers[DSH_METHODS.wait]({ sessionId: '' }),
    error => error.code === -32602 && error.data?.code === 'INVALID_PARAMS',
  );
  assert.equal(calls.length, 1);

  const failing = (error) => createBridgeHandlers({
    ctx: {}, agents: new Map(), createUserMessage, proxy: async () => { throw error; },
  })[DSH_METHODS.wait];
  await assert.rejects(
    () => failing(new Error('unknown SDK session: gone'))({ sessionId: 'gone' }),
    error => error.code === -32603 && error.message === 'unknown SDK session: gone'
      && error.data?.code === 'SESSION_NOT_FOUND',
  );
  await assert.rejects(
    () => failing(new Error('SDK server is not initialized'))({ sessionId: 'session-a' }),
    error => error.code === -32603 && error.data?.code === 'NOT_INITIALIZED',
  );
  const stockError = Object.assign(new Error('agent failed'), { code: -32603, data: { code: 'STOCK_FAILED' } });
  await assert.rejects(
    () => failing(stockError)({ sessionId: 'session-a' }),
    error => error === stockError && error.data?.code === 'STOCK_FAILED',
  );
  const noProxy = createBridgeHandlers({ ctx: {}, agents: new Map(), createUserMessage })[DSH_METHODS.wait];
  await assert.rejects(
    () => noProxy({ sessionId: 'session-a' }),
    error => error.code === -32603 && /cannot reach the stock server/.test(error.message)
      && error.data?.code === 'BRIDGE_ERROR',
  );
});

test('DshSessionClient refuses a v4 hello with PROTOCOL_UNSUPPORTED and accepts v5', async (t) => {
  function scriptedChild(hello) {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.pid = 424242;
    child.exitCode = null;
    child.kill = () => {
      if (child.exitCode !== null) return;
      child.exitCode = 0;
      child.emit('exit', 0, null);
    };
    let buffer = '';
    child.stdin.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      for (let index; (index = buffer.indexOf('\n')) >= 0;) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (!line.trim()) continue;
        let frame;
        try { frame = JSON.parse(line); } catch { continue; }
        child.stdout.write(frameText({
          jsonrpc: '2.0', id: frame.id,
          result: frame.method === DSH_METHODS.hello ? hello : {},
        }));
        if (frame.method === DSH_METHODS.shutdown) queueMicrotask(() => child.kill());
      }
    });
    return child;
  }
  const clientFor = (hello) => new DshSessionClient({
    launch: { bin: 'dsh', args: [], cwd: process.cwd(), env: {} },
    initialize: false,
    spawnChild: () => scriptedChild(hello),
    timeouts: { startTimeoutMs: 1_000, controlTimeoutMs: 500 },
  });

  const v4 = clientFor({ bridge: DSH_BRIDGE_ID, version: 4, methods: [...DSH_BRIDGE_DAEMON_METHODS] });
  await assert.rejects(
    () => v4.start(),
    (error) => error.code === 'PROTOCOL_UNSUPPORTED'
      && /incompatible DSH SDK bridge/.test(error.message)
      && /ovsa-session\/1/.test(error.message),
  );

  // A v4 hello that also lacks the protocol is refused even if it claims v5.
  const noProtocol = clientFor({ bridge: DSH_BRIDGE_ID, version: DSH_BRIDGE_VERSION, methods: [...DSH_BRIDGE_DAEMON_METHODS] });
  await assert.rejects(() => noProtocol.start(), error => error.code === 'PROTOCOL_UNSUPPORTED');

  const v5 = clientFor({
    bridge: DSH_BRIDGE_ID, version: DSH_BRIDGE_VERSION, protocol: DSH_PROTOCOL,
    methods: [...DSH_BRIDGE_DAEMON_METHODS],
  });
  await v5.start();
  assert.equal(v5.stateName, 'running');
  assert.deepEqual(v5.serverInfo?.protocol, DSH_PROTOCOL);
  await v5.stop();
  t.after(() => { v4.stop().catch(() => {}); noProtocol.stop().catch(() => {}); });
});

test('waitForDshTurn treats the normalized {idle:true} as an idle turn and surfaces wait errors', async () => {
  const calls = [];
  const turn = { forked: 0 };
  const idle = await waitForDshTurn({
    request: async (method, params) => { calls.push([method, params]); return { idle: true }; },
    sessionId: 'session-a', turn, entries: [], isCurrent: () => true,
  });
  assert.deepEqual(idle, { status: 'idle' });
  assert.deepEqual(calls, [[DSH_METHODS.wait, { sessionId: 'session-a' }]]);

  const notFound = Object.assign(new Error('session not found'), {
    code: -32603, data: { code: 'SESSION_NOT_FOUND' },
  });
  const failed = await waitForDshTurn({
    request: async () => { throw notFound; },
    sessionId: 'missing', turn, entries: [], isCurrent: () => true,
  });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error, notFound);
  assert.equal(failed.error.data.code, 'SESSION_NOT_FOUND');
});
