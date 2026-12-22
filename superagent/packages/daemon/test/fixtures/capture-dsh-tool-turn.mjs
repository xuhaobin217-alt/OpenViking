#!/usr/bin/env node
// Capture one real DSH 0.3.0-rc.3 worker turn that calls the personal_agent
// MCP tool, through the product's own DSH path: PersonalAgentDaemon's real
// DshSessionClient (OVSA overlay), a DshWorkerPool turn over a DshSessionBook
// worker lease, the real plugin -> MCP -> action API socket, and a local fake
// OpenAI-compatible provider scripted to emit one tool call. Everything stays
// on 127.0.0.1 and Unix sockets under a temp root; no network, no API keys.
//
// Rerun with: node capture-dsh-tool-turn.mjs [output-dir] [fixture-path]
//
// Defaults:
//   output-dir    $TMPDIR/ovsa-dsh-tool-turn
//   fixture-path  ./dsh-0.3.0-rc.3-tool-turn.json beside this script
//   DSH_BIN       /home/bennett/.local/opt/node-v24.22.1-linux-x64/bin/dsh
//
// Outputs:
//   <output-dir>/tool-trace.json  raw capture (unsanitized session id/paths)
//   <output-dir>/meta.json        run summary and evidence (provider/action calls)
//   <output-dir>/notes.md         how to rerun + what happened
//   <fixture-path>                sanitized fixture written beside this script
//
// A real capture is a contract artifact: review the fixture diff before
// committing it. Temp root paths are replaced with /tmp/ovsa-dsh-capture and
// the generated session id with a stable placeholder; event payloads are
// otherwise exactly as DSH emitted them. The authority is a fixed fake value
// (`capture-authority-1`) chosen by this script, never an operator token.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startActionApi, stopActionApi } from '../../src/actions/api.mjs';
import { PersonalAgentDaemon } from '../../src/daemon.mjs';
import { DshSessionBook } from '../../src/dsh-session-book.mjs';
import { DshWorkerPool } from '../../src/dsh-worker.mjs';
import { createLogger } from '../../src/logger.mjs';
import { localSocketPath } from '../../src/platform/index.mjs';
import { startFakeProvider } from '../fake-provider.mjs';
import { liveWorkerDaemonConfig, prepareLiveWorkerRoot, realDshAvailability } from '../real-dsh.mjs';

const CAPTURE_DIR = path.dirname(fileURLToPath(import.meta.url));
const EXPECTED_DSH_VERSION = '0.3.0-rc.3';
const DEFAULT_DSH_BIN = '/home/bennett/.local/opt/node-v24.22.1-linux-x64/bin/dsh';
const DSH_BIN = process.env.DSH_BIN || DEFAULT_DSH_BIN;
const OUTPUT_DIR = path.resolve(process.argv[2] || path.join(os.tmpdir(), 'ovsa-dsh-tool-turn'));
const FIXTURE_PATH = path.resolve(process.argv[3] || path.join(CAPTURE_DIR, 'dsh-0.3.0-rc.3-tool-turn.json'));
const PLACEHOLDER_ROOT = '/tmp/ovsa-dsh-capture';
const SESSION_PLACEHOLDER = '00000000-0000-4000-8000-000000000001';
const AUTHORITY = 'capture-authority-1';
const PROMPT = 'call the task_report tool, then answer done';
const TOOL = 'mcp__personal_agent__task_report';
const TRACE_PATH = path.join(OUTPUT_DIR, 'tool-trace.json');
const META_PATH = path.join(OUTPUT_DIR, 'meta.json');
const NOTES_PATH = path.join(OUTPUT_DIR, 'notes.md');
const logger = createLogger('error');
const log = (...args) => console.error('[capture-tool]', ...args);

// The worker pool creates its lease through the book; subclassing the book
// attaches the capture listener before `open()` so session-creation events
// (permission/preset, workspace-root/change) are recorded too.
class CaptureBook extends DshSessionBook {
  constructor({ client, logger, onLease }) {
    super({ client, logger });
    this.onLease = onLease;
  }

  createLease(scope, owner, spec) {
    const entry = super.createLease(scope, owner, spec);
    this.onLease(entry.lease);
    return entry;
  }
}

// One tool call per turn: only when the tool list carries our MCP tool and the
// last message is not already its tool_result. The id is fixed so the fixture's
// tool/call and tool/result pairing is stable across runs.
function toolCall(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const last = messages.at(-1);
  const hasToolResult = Array.isArray(last?.content) && last.content.some(part => part?.type === 'tool_result');
  const hasTool = Array.isArray(body?.tools) && body.tools.some(tool => tool?.name === TOOL);
  if (!hasTool || hasToolResult) return null;
  return { id: 'call-1', name: TOOL, input: {} };
}

function sourceRef() {
  if (process.env.OVSA_SOURCE_REF) return process.env.OVSA_SOURCE_REF;
  const git = args => spawnSync('git', ['-C', CAPTURE_DIR, ...args], { encoding: 'utf8' });
  const branch = (git(['rev-parse', '--abbrev-ref', 'HEAD']).stdout || '').trim();
  const head = (git(['rev-parse', '--short', 'HEAD']).stdout || '').trim();
  const dirty = (git(['status', '--porcelain']).stdout || '').trim().length > 0;
  if (!branch || !head) return 'working tree';
  return `${branch} @ ${head}${dirty ? ' (working tree)' : ''}`;
}

function countTypes(events) {
  const counts = {};
  for (const event of events) counts[event.type] = (counts[event.type] ?? 0) + 1;
  return counts;
}

function escapeForJson(value) {
  return JSON.stringify(value).slice(1, -1);
}

// Replace the capture temp root and the generated session id with stable
// placeholders. Everything else in the event payloads stays as captured.
function sanitize(raw, { roots, sessionId }) {
  let text = JSON.stringify(raw);
  const replacement = escapeForJson(PLACEHOLDER_ROOT);
  for (const root of [...roots].filter(Boolean).sort((a, b) => b.length - a.length)) {
    text = text.split(escapeForJson(root)).join(replacement);
  }
  if (sessionId) text = text.split(escapeForJson(sessionId)).join(escapeForJson(SESSION_PLACEHOLDER));
  const clean = JSON.parse(text);
  const leaked = JSON.stringify(clean);
  for (const root of roots.filter(Boolean)) {
    if (leaked.includes(root)) throw new Error(`sanitizer left a capture root in the fixture: ${root}`);
  }
  if (sessionId && leaked.includes(sessionId)) throw new Error('sanitizer left the capture session id in the fixture');
  return clean;
}

const capturedAt = new Date().toISOString();
const source = sourceRef();
const provider = { close: null };
let api = null;
let client = null;
let rootInfo = null;
let previousEnv = null;
let notifications = [];
let actionCalls = [];
let sessionId = null;
let bridge = null;
let promptResult = null;
let waitResult = null;
let workerResult = null;
let caretaker = null;
let pool = null;

try {
  const availability = await realDshAvailability({ bin: DSH_BIN });
  if (!availability.ok) throw new Error(`real dsh is unavailable: ${availability.reason}`);
  if (availability.version !== EXPECTED_DSH_VERSION) {
    throw new Error(`capture expects DSH ${EXPECTED_DSH_VERSION} at ${DSH_BIN}, found ${availability.version}`);
  }
  log('dsh', availability.version, availability.bin);

  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  rootInfo = prepareLiveWorkerRoot({ prefix: 'ovsa-capture-tool-', taskId: 'tc1' });
  const { root, dataDir, workspace, home, taskDir } = rootInfo;

  previousEnv = {
    HOME: process.env.HOME,
    DEEPSEEK_BASE_URL: process.env.DEEPSEEK_BASE_URL,
    DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY,
  };
  process.env.HOME = home;
  const fakeProvider = await startFakeProvider({ reply: 'done', toolCall });
  provider.close = () => fakeProvider.close();
  process.env.DEEPSEEK_BASE_URL = fakeProvider.baseURL;
  process.env.DEEPSEEK_API_KEY = 'capture-key';

  const socketPath = localSocketPath(dataDir);
  api = await startActionApi({
    socketPath,
    logger,
    service: {
      tools: () => [{
        name: 'task_report',
        description: 'report',
        inputSchema: { type: 'object', properties: {} },
      }],
      async call(tool, input, { authority }) {
        const call = { tool, input, authority };
        actionCalls.push(call);
        return { text: `tool ${tool} ok (authority=${authority})` };
      },
    },
  });

  const daemon = new PersonalAgentDaemon(
    liveWorkerDaemonConfig({ dataDir, workspace, socketPath, bin: availability.bin }), logger);
  client = daemon.createDshClient();
  await client.start();
  const hello = client.serverInfo;
  bridge = {
    id: hello?.bridge ?? null,
    version: hello?.version ?? null,
    methods: Array.isArray(hello?.methods) ? [...hello.methods] : [],
  };

  // The real worker path: DshWorkerPool opens a task-scoped lease through
  // DshSessionBook (role worker, owner task:tc1, cwd taskDir, explicit empty
  // skillDirs, action socket and the fixed fake authority token), sends
  // session/prompt and waits for idle through the product's turn reducer.
  const book = new CaptureBook({
    client,
    logger,
    onLease(lease) {
      sessionId = lease.sessionId;
      lease.onNotification(frame => { notifications.push({ ts: Date.now(), frame }); });
      const request = lease.request.bind(lease);
      lease.request = async (method, params, timeout) => {
        const result = await request(method, params, timeout);
        if (method === 'session/prompt') promptResult = result;
        else if (method === 'session/wait') waitResult = result;
        return result;
      };
    },
  });
  pool = new DshWorkerPool({
    client,
    book,
    logger,
    config: { dataDir, dshHomeMode: 'isolated', dshSkillRoots: [], actionSocketPath: socketPath },
  });
  const turn = pool.start({
    task: { id: 'tc1', runtime: 'dsh', workdir: taskDir, native_session: null, turns: 1 },
    prompt: PROMPT,
    authority: AUTHORITY,
    policy: 'capture tool policy',
    model: null,
    effort: null,
  });
  workerResult = await Promise.race([
    turn.done,
    new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error('worker turn did not settle within 180000ms')), 180_000);
      timer.unref?.();
    }),
  ]);
  log('worker turn settled', JSON.stringify({
    text: workerResult?.text, error: workerResult?.error ?? null,
    nativeSession: workerResult?.nativeSession ?? null,
  }));
  if (!workerResult || workerResult.error) throw new Error(`worker turn failed: ${workerResult?.error ?? 'no result'}`);
  // session/wait resolves at idle; give the last notification a turn of the
  // event loop to land before the tree is torn down.
  await new Promise(resolve => setImmediate(resolve));

  const rawEvents = notifications
    .filter(({ frame }) => frame?.method === 'session.event')
    .map(({ frame }) => frame.params.event);
  const rawToolEvents = rawEvents.filter(event => event.type === 'tool/call' || event.type === 'tool/result');
  if (rawEvents.length !== 27) {
    throw new Error(`expected 27 session.event payloads from the rc.3 tool turn, captured ${rawEvents.length}`);
  }
  if (rawToolEvents.length !== 2 || rawToolEvents[0].type !== 'tool/call' || rawToolEvents[1].type !== 'tool/result') {
    throw new Error(`expected one tool/call followed by one tool/result, captured ${JSON.stringify(rawToolEvents.map(e => e.type))}`);
  }
  for (let i = 0; i < rawEvents.length; i += 1) {
    if (rawEvents[i].seq !== i) throw new Error(`non-contiguous rc.3 event seq at index ${i}: ${rawEvents[i].seq}`);
  }

  // Every path in this capture lives under the temp root (dataDir, workspace,
  // home, taskDir and the action socket); replacing the root prefix keeps the
  // relative layout (workspace vs workspace/tasks/tc1) visible in the fixture.
  const roots = [root, ...(() => { try { return [fs.realpathSync(root)]; } catch { return []; } })()];
  const raw = {
    dshVersion: availability.version,
    capturedAt,
    sourceRef: source,
    sessionId,
    authority: AUTHORITY,
    promptRequest: { contentBlocks: [{ type: 'text', text: PROMPT }] },
    promptResponse: promptResult,
    waitResult,
    workerResult,
    bridge,
    events: rawEvents,
    toolEvents: rawToolEvents,
  };
  const clean = sanitize(raw, { roots, sessionId });

  const eventTypes = countTypes(clean.events);
  const fixture = {
    dshVersion: clean.dshVersion,
    capturedAt: clean.capturedAt,
    sourceRef: clean.sourceRef,
    source: 'A real DSH 0.3.0-rc.3 process ran one DshWorkerPool turn over a DshSessionBook worker lease through the daemon\'s DshSessionClient with the OVSA overlay; the model route was a local fake OpenAI-compatible endpoint scripted to call mcp__personal_agent__task_report once, and the tool call hit a local fake daemon action socket. Temp root paths, the generated session id and the fake authority token are normalized to stable placeholders; every event payload field is otherwise as captured. Unlike dsh-0.3.0-rc.1-turn.json (raw stdio frames), `events` holds the session.event payloads the product lease received.',
    bridge: clean.bridge,
    sessionId: SESSION_PLACEHOLDER,
    authority: AUTHORITY,
    prompt: {
      request: clean.promptRequest,
      response: clean.promptResponse,
      waitResult: clean.waitResult,
    },
    workerResult: clean.workerResult,
    events: clean.events,
    toolEvents: clean.toolEvents,
  };

  const rawEventsFile = {
    dshVersion: availability.version,
    capturedAt,
    sourceRef: source,
    sessionId,
    authority: AUTHORITY,
    promptResponse: promptResult,
    waitResult,
    workerResult,
    bridge,
    events: rawEvents,
    toolEvents: rawToolEvents,
  };
  fs.writeFileSync(TRACE_PATH, `${JSON.stringify(rawEventsFile, null, 2)}\n`);
  fs.writeFileSync(FIXTURE_PATH, `${JSON.stringify(fixture, null, 2)}\n`);

  const meta = {
    dshVersion: availability.version,
    dshBin: DSH_BIN,
    capturedAt,
    sourceRef: source,
    outputDir: OUTPUT_DIR,
    fixturePath: FIXTURE_PATH,
    sessionId,
    authority: AUTHORITY,
    roots: { root, dataDir, workspace, home, taskDir, socketPath },
    bridge,
    promptResponse: promptResult,
    waitResult,
    workerResult,
    eventCount: clean.events.length,
    eventTypes,
    toolEvents: clean.toolEvents.map(event => ({ type: event.type, seq: event.seq })),
    actionCalls,
    fakeProviderRequests: fakeProvider.requests.map(({ method, path: requestPath }) => ({ method, path: requestPath })),
    sanitization: {
      placeholderRoot: PLACEHOLDER_ROOT,
      sessionPlaceholder: SESSION_PLACEHOLDER,
      authority: 'fixed fake placeholder chosen by this script',
      preserved: 'event payload fields, random message/event UUIDs and event times as captured',
    },
  };
  fs.writeFileSync(META_PATH, `${JSON.stringify(meta, null, 2)}\n`);

  const notes = [
    '# DSH rc.3 tool-turn capture',
    '',
    `Captured ${capturedAt} from DSH ${availability.version} at \`${DSH_BIN}\``,
    `with the OVSA overlay (sdk-preset profile + bridge + sessions plugin) and a local fake provider.`,
    '',
    '## Rerun',
    '',
    '```sh',
    `cd ${CAPTURE_DIR}`,
    'node capture-dsh-tool-turn.mjs /tmp/ovsa-dsh-tool-turn',
    '```',
    '',
    `- real \`DshSessionClient\` (\`PersonalAgentDaemon.createDshClient()\`), real \`DshWorkerPool\` turn over a \`DshSessionBook\` worker lease`,
    `- fake provider: \`startFakeProvider({ reply: 'done', toolCall })\`, tool \`${TOOL}\``,
    '- fake action API socket: `GET /v1/tools` lists `task_report`; `POST /v1/call` returns its text',
    `- events: ${clean.events.length} session.event payloads, seq ${clean.events[0]?.seq}..${clean.events.at(-1)?.seq}; tool/call seq ${rawToolEvents[0]?.seq}, tool/result seq ${rawToolEvents[1]?.seq}`,
    `- raw capture kept at \`${TRACE_PATH}\`; sanitized fixture written to \`${FIXTURE_PATH}\``,
    '',
    '## Normalization',
    '',
    `- temp root -> \`${PLACEHOLDER_ROOT}\`; session id -> \`${SESSION_PLACEHOLDER}\`; authority is the fixed fake \`${AUTHORITY}\``,
    '- event payload fields (including random message/event UUIDs and event times) are as captured',
    '',
  ];
  fs.writeFileSync(NOTES_PATH, notes.join('\n'));
  log('captured', clean.events.length, 'events;', rawToolEvents.length, 'tool events; fixture:', FIXTURE_PATH);
  console.log(JSON.stringify({
    dshVersion: availability.version,
    eventCount: clean.events.length,
    eventTypes,
    toolEvents: clean.toolEvents.map(event => ({ type: event.type, seq: event.seq })),
    fixturePath: FIXTURE_PATH,
    outputDir: OUTPUT_DIR,
  }, null, 2));
} catch (error) {
  caretaker = error;
  log('fatal:', error.stack || error.message);
  try {
    fs.mkdirSync(OUTPUT_DIR, { recursive: true });
    fs.writeFileSync(META_PATH, `${JSON.stringify({
      dshVersion: EXPECTED_DSH_VERSION,
      capturedAt,
      sourceRef: source,
      error: { message: error.message, stack: error.stack },
      notifications: notifications.length,
      sessionId,
      actionCalls,
    }, null, 2)}\n`);
  } catch {}
  throw error;
} finally {
  try { await pool?.close(); } catch {}
  try { await client?.stop({ graceMs: 5_000 }); } catch {}
  try { await provider.close?.(); } catch {}
  try { if (api) await stopActionApi(api); } catch {}
  if (previousEnv) {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  if (!caretaker && rootInfo?.root) {
    try { fs.rmSync(rootInfo.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }
}
