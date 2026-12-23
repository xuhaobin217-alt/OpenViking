// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The bridge's wire layer: LF framing, the method handlers, the error taxonomy
// and the stdin/stdout router. Everything here runs inside the DSH process, so it
// imports only Node built-ins and the contract.

import { randomUUID } from 'node:crypto';
import { PassThrough, Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import {
  DSH_BRIDGE_ID, DSH_BRIDGE_VERSION, DSH_ERROR_CODES, DSH_FRAME_LIMIT_BYTES, DSH_METHODS,
  DSH_NOT_READY_CODE, DSH_NOTIFICATIONS, DSH_OVSA_EVENT_TYPES, DSH_OVSA_GAP_REASONS,
  DSH_OVSA_NOTIFICATIONS, DSH_PRESET_IDS, DSH_PROTOCOL,
  DSH_SESSION_SERVICE, DSH_SETTINGS_METHOD_PREFIX, DSH_SETTINGS_NS, FORWARDED_NATIVE_METHODS,
} from '../dsh-contract.mjs';
// The hello/initialize capability manifest publishes the exact native tool
// surface OVSA exposes through the DSH-side overlay (single source: the
// profile declaration; the bridge imports it read-only).
import { DSH_TOOL_SURFACE } from '../dsh-profile.mjs';

export const BRIDGE_ID = DSH_BRIDGE_ID;
export const BRIDGE_VERSION = DSH_BRIDGE_VERSION;
export const NOT_READY_CODE = DSH_NOT_READY_CODE;
// One provider query may hit the network, so one hung route must not hold the list.
const MODELS_ROUTE_TIMEOUT_MS = 10_000;
const MODEL_INFO_TIMEOUT_MS = 10_000;
const CREDENTIAL_REF = /^[A-Za-z_][A-Za-z0-9_]*$/;
const LF = 0x0a;
const CR = 0x0d;
const EMPTY = Buffer.alloc(0);
const OVERSIZED_PREFIX_CHARS = 512;
const LF_BYTES = Buffer.from('\n');

// their newline so one bad peer cannot grow this process without bound.
export const MAX_FRAME_BYTES = DSH_FRAME_LIMIT_BYTES;
// Outbound frames are buffered by the stream when a peer reads slowly; beyond
// this bound the bridge disconnects instead of growing without limit.
export const MAX_PENDING_OUTPUT_BYTES = 2 * MAX_FRAME_BYTES;

// A resolved filesystem path as the file: URL `import()` accepts (Windows drive letters).
export const importableModuleUrl = resolved => pathToFileURL(resolved).href;

export class DshBridgeError extends Error {
  constructor(code, message, data = undefined) {
    super(message);
    this.code = code;
    if (data !== undefined) this.data = data;
  }
}

// The hello subscription latch shared by the bridge and the sessions plugin.
// The bridge owns the writer; the plugin receives this hub through the modules
// service it is injected with. `notify` returns a delivery verdict instead of
// throwing: a serialization/oversize miss becomes a gap from the plugin, a
// transport failure disconnects and never becomes a gap.
export function createBridgeEvents() {
  let subscribed = false;
  let publish = null;
  return {
    /** Latch the hello subscription (`capabilities.events: true`). */
    subscribe() {
      subscribed = true;
      return subscribed;
    },
    isSubscribed() {
      return subscribed;
    },
    notify(method, params) {
      if (!subscribed) return { ok: false, reason: 'not_subscribed' };
      if (typeof publish !== 'function') throw new Error('bridge events are not connected to the wire writer');
      return publish(method, params);
    },
    // Internal wiring point for `wireDshBridge`.
    _connect(fn) {
      publish = fn;
    },
  };
}

// Every bridge validation failure is -32602 with the OVSA `data.code`; there is
// no bare numeric path for callers to fall back onto.
const invalid = message => new DshBridgeError(-32602, message, { code: DSH_ERROR_CODES.invalidParams });
const invalidParams = invalid;
const notReady = service => new DshBridgeError(NOT_READY_CODE, `${service} is not ready`, {
  code: DSH_ERROR_CODES.notReady, service,
});

// Stock reports failures as plain messages (its SDK server has no structured
// code taxonomy on the wire yet). The bridge is the one owner of this mapping;
// daemon/worker decisions read `data.code`, never raw DSH prose. Keep these
// patterns anchored to stock's documented messages and ordered from most
// specific to least; unknown failures become the generic BRIDGE_ERROR.
const STOCK_ERROR_CODES = Object.freeze([
  [/is not initialized\b/i, DSH_ERROR_CODES.notInitialized],
  [/unknown\s+(?:SDK\s+)?session\b/i, DSH_ERROR_CODES.sessionNotFound],
  [/\bsession[^\n]{0,120}(?:not found|does not exist|no longer exists|missing|is not loaded|is not open|is not bound)\b/i, DSH_ERROR_CODES.sessionNotFound],
  [/\balready open\b|\balready exists\b|\balready bound\b/i, DSH_ERROR_CODES.sessionExists],
  [/\b(?:is sealed|sealed while opening|was abandoned|is abandoned)\b/i, DSH_ERROR_CODES.sessionBusy],
  [/cannot be resumed directly|cannot override permissions[^\n]{0,160}already restored|already restored by a reminder/i, DSH_ERROR_CODES.invalidParams],
  [/unknown [^\n]{0,100}parameter/i, DSH_ERROR_CODES.invalidParams],
  [/\b(?:requires|must be|must not be)\b[^\n]{0,120}\b(?:string|boolean|integer|number|array|object|non-empty|positive|integer|safe integer)\b/i, DSH_ERROR_CODES.invalidParams],
  [/no adapter registered for provider|unsupported settings namespace|does not support reasoning effort|timeZone must be|valid IANA Area\/Location/i, DSH_ERROR_CODES.invalidParams],
]);

const dataObject = value => (value !== null && typeof value === 'object' && !Array.isArray(value) ? { ...value } : {});

function errorCodeForMessage(message, error) {
  if (error?.name === 'TypeError') return DSH_ERROR_CODES.invalidParams;
  for (const [pattern, code] of STOCK_ERROR_CODES) if (pattern.test(message)) return code;
  return undefined;
}

// Attach `data.code` to a stock/proxy rejection once, preserving an existing
// structured code such as the bridge's own CONNECTION_LOST on a pending wait.
function mappedBridgeError(error) {
  if (typeof error?.data?.code === 'string' && error.data.code) return error;
  if (typeof error?.code === 'string' && error.code) return error;
  const message = error instanceof Error ? error.message : String(error);
  const mapped = errorCodeForMessage(message, error);
  if (mapped === undefined) return error;
  const data = dataObject(error?.data);
  return new DshBridgeError(
    mapped === DSH_ERROR_CODES.invalidParams ? -32602 : -32603,
    message,
    { ...data, code: mapped },
  );
}

// DSH reports settings failures as plain `Error`s whose only signal is the message,
// surface so callers route on `data.code` (design §4.2.1).
const SETTINGS_MESSAGE_CODES = Object.freeze([
  [/overridden by a home patch/i, DSH_ERROR_CODES.settingsOverridden],
  [/no configurable plugin entry|no longer configurable|is not configurable|is no longer available|is no longer active|no volatile fields/i, DSH_ERROR_CODES.settingsNotConfigurable],
  [/changed since it was read|changed during reload/i, DSH_ERROR_CODES.settingsConflict],
]);

function settingsErrorCode(error, message) {
  for (const [pattern, code] of SETTINGS_MESSAGE_CODES) if (pattern.test(message)) return code;
  return typeof error?.code === 'string' && error.code ? error.code : DSH_ERROR_CODES.settingsInvalid;
}

// Project a thrown value onto a JSON-RPC error object. A numeric code with a
// `data.code` already set is a classified bridge error and passes through
// unchanged (NOT_READY, INVALID_PARAMS, CONNECTION_LOST, ...). Everything else
// gets exactly one OVSA code: plugin/bridge string codes are preserved, stock
// messages are mapped, and the remainder is BRIDGE_ERROR.
export function bridgeErrorFrame(error, method = '') {
  const message = error instanceof Error ? error.message : String(error);
  const detail = error?.data;
  const data = dataObject(detail);
  if (detail !== undefined && (detail === null || typeof detail !== 'object' || Array.isArray(detail))) {
    data.detail = detail;
  }
  const existingCode = typeof data.code === 'string' && data.code ? data.code : undefined;
  const isSettings = method.startsWith(DSH_SETTINGS_METHOD_PREFIX);
  const stringCode = typeof error?.code === 'string' && error.code ? error.code : undefined;
  let numeric = Number.isSafeInteger(error?.code) ? error.code : null;
  let mapped;
  if (existingCode !== undefined) mapped = existingCode;
  else if (numeric !== null) mapped = undefined;
  else mapped = isSettings ? settingsErrorCode(error, message) : stringCode;
  if (mapped === undefined) {
    const stockCode = errorCodeForMessage(message, error);
    if (stockCode !== undefined) {
      mapped = stockCode;
      numeric = null;
    } else if (numeric === -32602) {
      mapped = DSH_ERROR_CODES.invalidParams;
    } else if (numeric === null) {
      mapped = DSH_ERROR_CODES.bridgeError;
      numeric = -32603;
    } else {
      mapped = DSH_ERROR_CODES.bridgeError;
    }
  }
  if (mapped !== undefined) data.code = mapped;
  if (mapped === DSH_ERROR_CODES.settingsConflict) {
    if (Number.isSafeInteger(error?.expected)) data.expected = error.expected;
    if (Number.isSafeInteger(error?.actual)) data.actual = error.actual;
  }
  if (numeric === null) numeric = mapped === DSH_ERROR_CODES.invalidParams ? -32602 : -32603;
  return { code: numeric, message, ...(Object.keys(data).length === 0 ? {} : { data }) };
}

const requireService = (ctx, name) => {
  const service = ctx?.get?.(name);
  if (!service) throw notReady(name);
  return service;
};
const text = value => (typeof value === 'string' ? value.trim() : '');

const sessionAgent = (agents, sessionId) => {
  const id = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!id) throw invalid('sessionId must be a non-empty string');
  const agent = agents.get(id);
  if (!agent) {
    throw new DshBridgeError(-32603, `session is not loaded: ${id}`, {
      code: DSH_ERROR_CODES.sessionNotFound,
    });
  }
  return agent;
};

function route(params) {
  const provider = text(params?.provider);
  const model = text(params?.model);
  if (!provider || !model) throw invalid('provider and model must be non-empty strings');
  return { provider, model };
}

function settingsNamespace(params) {
  const ns = text(params?.ns) || DSH_SETTINGS_NS;
  if (ns !== DSH_SETTINGS_NS) throw invalid(`unsupported settings namespace: ${ns}`);
  return ns;
}

function rootSessionAgent(agents, sessionId) {
  const agent = sessionAgent(agents, sessionId);
  if (agent?.session?.header?.origin === 'subagent') throw invalid(`session is a subagent, not a root session: ${sessionId}`);
  return agent;
}

const errorPayload = error => ({
  code: error?.code === undefined ? 'BRIDGE_ERROR' : String(error.code),
  message: error instanceof Error ? error.message : String(error),
});

// Race a provider lookup against a local bound: the underlying call accepts no
function withTimeout(promise, ms, label) {
  const guarded = Promise.resolve(promise);
  guarded.catch(() => {});
  let timer;
  const expired = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(`${label} timed out after ${ms}ms`), { code: 'BRIDGE_TIMEOUT' })), ms);
    timer.unref?.();
  });
  return Promise.race([guarded, expired]).finally(() => clearTimeout(timer));
}

function credentialRefs(settings) {
  const refs = new Map();
  if (!settings) return refs;
  try {
    const descriptor = settings.describe({ redactSecrets: true }).find(row => row.ns === DSH_SETTINGS_NS);
    const providers = descriptor?.value?.providers;
    if (!providers || typeof providers !== 'object') return refs;
    for (const [routeId, profile] of Object.entries(providers)) {
      if (typeof profile?.apiKeyEnv === 'string' && profile.apiKeyEnv) refs.set(routeId, profile.apiKeyEnv);
    }
  } catch {
    // Credential enrichment is advisory; a settings failure must not blank the list.
  }
  return refs;
}

async function credentialPresence(credentials, ref) {
  if (!credentials) return { present: null, known: false };
  try {
    return { present: (await credentials.describe(ref))?.configured === true, known: true };
  } catch {
    return { present: null, known: false };
  }
}

// The OVSA feature/capability manifest advertised in hello and returned by
// initialize. This is the plugin's side of "complete session toolset": methods
// are in `hello.methods`, translated event types in `capabilities.events`, the
// native tool surface and role presets are declared here, and fixed policy
// guarantees (approval is rejected locally, subagent streams are filtered,
// MCP closure and skills are attached per session) are stated explicitly.
const BRIDGE_FEATURES = Object.freeze({
  steer: true,
  cancel: true,
  wait: true,
  modelSelection: true,
  settings: true,
  credentials: true,
  approval: 'rejected',
  subagents: 'filtered',
  mcpClosure: true,
  skills: true,
});

function bridgeCapabilities(eventsHub) {
  return {
    events: eventsHub?.isSubscribed?.() === true ? [...DSH_OVSA_EVENT_TYPES] : [],
    rawEvents: false,
    tools: [...DSH_TOOL_SURFACE],
    roles: Object.keys(DSH_PRESET_IDS),
    features: { ...BRIDGE_FEATURES },
  };
}

// advertised list cannot drift from what the bridge answers.
export function createBridgeHandlers({
  ctx = {}, agents, createUserMessage, proxy = null, events = null,
  modelsTimeoutMs = MODELS_ROUTE_TIMEOUT_MS,
  modelInfoTimeoutMs = MODEL_INFO_TIMEOUT_MS,
}) {
  const sessions = () => requireService(ctx, DSH_SESSION_SERVICE);
  const rawId = (params) => {
    if (typeof params?.sessionId !== 'string') throw invalid('sessionId must be a non-empty string');
    return params.sessionId;
  };
  const trimId = (params) => {
    const id = text(params?.sessionId);
    if (!id) throw invalid('sessionId must be a non-empty string');
    return id;
  };
  const waitId = (params) => {
    const id = text(params?.sessionId);
    if (!id) throw invalidParams('sessionId must be a non-empty string');
    return id;
  };
  const assertKnownKeys = (params, allowed, label) => {
    for (const key of Object.keys(params)) {
      if (!allowed.has(key)) throw invalid(`unknown ${label} parameter ${JSON.stringify(key)}`);
    }
  };
  const requireProxy = (method) => {
    if (typeof proxy !== 'function') {
      throw new DshBridgeError(-32603, `${method} cannot reach the stock server`, {
        code: DSH_ERROR_CODES.bridgeError,
      });
    }
  };
  // A stock call is always mediated by the bridge: its numeric/text failures
  // are mapped onto one OVSA `data.code` before they can reach the daemon.
  const stockCall = async (method, params) => {
    requireProxy(method);
    try {
      return await proxy(method, params);
    } catch (error) {
      throw mappedBridgeError(error);
    }
  };
  const handlers = {
    // The sessions plugin owns the bind table; the bridge only carries the request.
    [DSH_METHODS.bind]: params => sessions().bind({ ...params, sessionId: rawId(params) }),
    [DSH_METHODS.abandon]: params => sessions().abandon(trimId(params), params?.attempt),
    [DSH_METHODS.authority]: params => sessions().setAuthority({ ...params, sessionId: rawId(params) }),
    [DSH_METHODS.release]: params => sessions().release(trimId(params)),
    [DSH_METHODS.steer](params) {
      const agent = sessionAgent(agents, params.sessionId);
      if (!Array.isArray(params.contentBlocks) || params.contentBlocks.length === 0) {
        throw invalid('session/steer requires a non-empty contentBlocks array');
      }
      if (params.contentBlocks.some(block => block?.type !== 'text' || typeof block.text !== 'string')) {
        throw invalid('session/steer accepts text content blocks only');
      }
      const message = createUserMessage({ content: params.contentBlocks, source: { kind: 'user' } });
      agent.steer(message);
      return { messageId: message.id };
    },
    [DSH_METHODS.cancel](params) {
      const agent = sessionAgent(agents, params.sessionId);
      if (params.keepInbox !== undefined && typeof params.keepInbox !== 'boolean') {
        throw invalid('session/cancel keepInbox must be a boolean');
      }
      const cancelled = agent.status === 'running';
      agent.cancel({ kind: 'user' }, { keepInbox: params.keepInbox ?? false });
      return { cancelled };
    },
    async [DSH_METHODS.models]() {
      const llm = requireService(ctx, 'llm');
      const settings = ctx?.get?.('settings') ?? null;
      const credentials = ctx?.get?.('credentials') ?? null;
      const refs = credentialRefs(settings);
      return {
        providers: await Promise.all(llm.listProviders().map(async (route_) => {
          const entry = { provider: route_.id, name: route_.name ?? route_.id, models: [], error: null, credential: null };
          const ref = refs.get(route_.id);
          if (ref) entry.credential = { ref, ...(await credentialPresence(credentials, ref)) };
          try {
            const models = await withTimeout(llm.listModels(route_.id), modelsTimeoutMs, `listModels(${route_.id})`);
            entry.models = models.map(model => ({
              id: model.id, name: model.name,
              inputModalities: model.inputModalities === undefined ? null : [...model.inputModalities],
            }));
          } catch (error) {
            entry.error = errorPayload(error);
          }
          return entry;
        })),
      };
    },
    async [DSH_METHODS.modelInfo](params) {
      const { provider, model } = route(params);
      return withTimeout(requireService(ctx, 'llm').resolveModelInfo(provider, model), modelInfoTimeoutMs,
        `resolveModelInfo(${provider}/${model})`);
    },
    async [DSH_METHODS.modelSelect](params) {
      const agent = rootSessionAgent(agents, params.sessionId);
      const { provider, model } = route(params);
      const effort = params.reasoningEffort;
      if (effort !== undefined && (typeof effort !== 'string' || effort.length === 0)) {
        throw invalid('reasoningEffort must be a non-empty string');
      }
      if (typeof agent?.model?.select !== 'function') throw new DshBridgeError(-32603, 'session does not expose model selection');
      const llm = requireService(ctx, 'llm');
      // resolveCallConfig materializes adapter defaults; record only the request.
      const selection = { provider, model, ...(effort === undefined ? {} : { reasoningEffort: effort }) };
      await llm.resolveCallConfig(selection);
      agent.model.select(selection);
      return { provider, model, reasoningEffort: effort ?? null };
    },
    [DSH_METHODS.settingsDescribe](params) {
      const ns = settingsNamespace(params);
      const descriptor = requireService(ctx, 'settings').describe({ redactSecrets: true }).find(row => row.ns === ns);
      return { ns, descriptor: descriptor ?? null };
    },
    async [DSH_METHODS.settingsMutate](params) {
      const ns = settingsNamespace(params);
      if (!Array.isArray(params.ops) || params.ops.length === 0) throw invalid('ops must be a non-empty array');
      await requireService(ctx, 'settings').mutate(ns, params.ops, params.expectedRevision);
      return { ok: true };
    },
    async [DSH_METHODS.credentialsSet](params) {
      const ref = text(params.ref);
      if (!CREDENTIAL_REF.test(ref)) throw invalid('ref must be a POSIX shell identifier');
      if (typeof params.value !== 'string' || params.value.length === 0) {
        throw invalid('value must be a non-empty string; use unset to remove one');
      }
      // Never echo the value: this error surface reaches logs and chat.
      await requireService(ctx, 'credentials').set(ref, params.value);
      return { ok: true };
    },
    async [DSH_METHODS.credentialsUnset](params) {
      const ref = text(params.ref);
      if (!CREDENTIAL_REF.test(ref)) throw invalid('ref must be a POSIX shell identifier');
      await requireService(ctx, 'credentials').unset(ref);
      return { ok: true };
    },
    // The five former stock methods are now bridge-owned: the bridge validates
    // their OVSA input, proxies stock under the native name, and normalizes the
    // result and error contract. Stock still executes the DSH behaviour.
    async [DSH_METHODS.prompt](params) {
      const sessionId = trimId(params);
      assertKnownKeys(params, new Set(['sessionId', 'contentBlocks', 'timeZone']), DSH_METHODS.prompt);
      if (!Array.isArray(params.contentBlocks) || params.contentBlocks.length === 0) {
        throw invalid(`${DSH_METHODS.prompt} requires a non-empty contentBlocks array`);
      }
      const contentBlocks = params.contentBlocks.map((block) => {
        if (!block || typeof block !== 'object' || Array.isArray(block) || block.type !== 'text' || typeof block.text !== 'string') {
          throw invalid(`${DSH_METHODS.prompt} accepts text content blocks only`);
        }
        return { type: 'text', text: block.text };
      });
      if (params.timeZone !== undefined && typeof params.timeZone !== 'string') {
        throw invalid(`${DSH_METHODS.prompt} timeZone must be a string`);
      }
      const result = await stockCall(DSH_METHODS.prompt, {
        sessionId, contentBlocks,
        ...(params.timeZone === undefined ? {} : { timeZone: params.timeZone }),
      });
      if (!result || typeof result !== 'object' || Array.isArray(result)
        || typeof result.messageId !== 'string' || result.messageId.length === 0) {
        throw new DshBridgeError(-32603, `${DSH_METHODS.prompt} returned no messageId`, {
          code: DSH_ERROR_CODES.bridgeError,
        });
      }
      return { messageId: result.messageId };
    },
    async [DSH_METHODS.resume](params) {
      const sessionId = trimId(params);
      assertKnownKeys(params, new Set(['sessionId', 'permissionMode']), DSH_METHODS.resume);
      if (params.permissionMode !== undefined
        && (typeof params.permissionMode !== 'string' || params.permissionMode.length === 0)) {
        throw invalid(`${DSH_METHODS.resume} permissionMode must be a non-empty string`);
      }
      await stockCall(DSH_METHODS.resume, {
        sessionId,
        ...(params.permissionMode === undefined ? {} : { permissionMode: params.permissionMode }),
      });
      return { sessionId, resumed: true };
    },
    async [DSH_METHODS.workingDirectoryGet](params) {
      const sessionId = trimId(params);
      assertKnownKeys(params, new Set(['sessionId']), DSH_METHODS.workingDirectoryGet);
      const result = await stockCall(DSH_METHODS.workingDirectoryGet, { sessionId });
      return { sessionId, cwd: typeof result?.cwd === 'string' ? result.cwd : null };
    },
    async [DSH_METHODS.initialize](params) {
      const allowed = new Set(['cwd', 'provider', 'model', 'reasoningEffort', 'maxTokens', 'approvalRequests', 'capabilities']);
      assertKnownKeys(params, allowed, DSH_METHODS.initialize);
      if (typeof params.cwd !== 'string' || params.cwd.trim().length === 0) {
        throw invalid(`${DSH_METHODS.initialize} cwd must be a non-empty string`);
      }
      const provider = text(params.provider);
      const model = text(params.model);
      if (!provider || !model) throw invalid(`${DSH_METHODS.initialize} provider and model must be non-empty strings`);
      if (params.reasoningEffort !== undefined
        && (typeof params.reasoningEffort !== 'string' || params.reasoningEffort.length === 0)) {
        throw invalid(`${DSH_METHODS.initialize} reasoningEffort must be a non-empty string`);
      }
      if (params.maxTokens !== undefined
        && (!Number.isSafeInteger(params.maxTokens) || params.maxTokens <= 0)) {
        throw invalid(`${DSH_METHODS.initialize} maxTokens must be a positive safe integer`);
      }
      if (params.approvalRequests !== undefined && typeof params.approvalRequests !== 'boolean') {
        throw invalid(`${DSH_METHODS.initialize} approvalRequests must be a boolean`);
      }
      let capabilities;
      if (params.capabilities !== undefined) {
        if (!params.capabilities || typeof params.capabilities !== 'object' || Array.isArray(params.capabilities)) {
          throw invalid(`${DSH_METHODS.initialize} capabilities must be an object`);
        }
        if (params.capabilities.userQuestions !== undefined && typeof params.capabilities.userQuestions !== 'boolean') {
          throw invalid(`${DSH_METHODS.initialize} capabilities.userQuestions must be a boolean`);
        }
        capabilities = { ...params.capabilities };
      }
      // The bridge owns approval handling, so stock is always allowed to ask
      // and never has to wait for a daemon-side answer. Caller-provided
      // approvalRequests is accepted for compatibility but cannot disable it.
      const result = await stockCall(DSH_METHODS.initialize, {
        cwd: params.cwd,
        provider,
        model,
        approvalRequests: true,
        ...(params.reasoningEffort === undefined ? {} : { reasoningEffort: params.reasoningEffort }),
        ...(params.maxTokens === undefined ? {} : { maxTokens: params.maxTokens }),
        ...(capabilities === undefined ? {} : { capabilities }),
      });
      const info = result?.serverInfo;
      if (!info || typeof info !== 'object' || Array.isArray(info)
        || typeof info.name !== 'string' || typeof info.version !== 'string') {
        throw new DshBridgeError(-32603, `${DSH_METHODS.initialize} returned no serverInfo`, {
          code: DSH_ERROR_CODES.bridgeError,
        });
      }
      return {
        serverInfo: { name: info.name, version: info.version },
        protocol: { ...DSH_PROTOCOL },
        capabilities: bridgeCapabilities(events),
      };
    },
    async [DSH_METHODS.shutdown](params) {
      assertKnownKeys(params, new Set(), DSH_METHODS.shutdown);
      await stockCall(DSH_METHODS.shutdown, {});
      return { ok: true };
    },
    // Stock still owns the wait; the bridge correlates its response under an
    // internal id and normalizes both sides of the call. It never creates a
    // session: an unknown id is SESSION_NOT_FOUND, exactly as stock says.
    async [DSH_METHODS.wait](params) {
      const sessionId = waitId(params);
      const result = await stockCall(DSH_METHODS.wait, { sessionId });
      // Stock answers `{}`; null/undefined and an explicit `{idle:true}` are
      // the only equivalent success payloads. Any other success shape means
      // the upstream contract drifted: fail loudly instead of reporting idle.
      const empty = result === undefined || result === null
        || (typeof result === 'object' && !Array.isArray(result) && Object.keys(result).length === 0)
        || (typeof result === 'object' && !Array.isArray(result)
          && Object.keys(result).length === 1 && result.idle === true);
      if (!empty) {
        throw new DshBridgeError(-32603, 'session/wait returned an unexpected success payload', {
          code: DSH_ERROR_CODES.bridgeError,
        });
      }
      return { idle: true };
    },
  };

  handlers[DSH_METHODS.hello] = (params) => {
    // S1: `capabilities.events: true` latches the subscription; the advertised
    // list is the five whitelisted OVSA event types. `rawEvents` stays off.
    if (params?.capabilities?.events === true) events?.subscribe?.();
    const subscribed = events?.isSubscribed?.() === true;
    return {
      bridge: BRIDGE_ID,
      version: BRIDGE_VERSION,
      protocol: DSH_PROTOCOL,
      methods: Object.keys(handlers).filter(name => name !== DSH_METHODS.hello),
      capabilities: bridgeCapabilities(events),
    };
  };
  return handlers;
}

// LF-only frame reader over raw bytes: lines decode as UTF-8 (a multi-byte
// character split across chunks is never decoded piecewise), a trailing CR is the
// CRLF terminator, U+2028/U+2029 stay content, and an over-long line is dropped
// with `onOversized(prefix)`. `readline` is unusable: it also splits on
// U+2028/U+2029, which JSON strings may contain unescaped.
export class DshBridgeFramer {
  constructor({ onFrame, onOversized = () => {}, maxFrameBytes = MAX_FRAME_BYTES } = {}) {
    this.onFrame = onFrame;
    this.onOversized = onOversized;
    this.maxFrameBytes = maxFrameBytes;
    this.pending = EMPTY;
    this.pendingBytes = 0;
    this.skipping = false;
    this.closed = false;
  }

  push(chunk) {
    let rest = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk ?? ''), 'utf8');
    while (rest.length > 0 && !this.closed) {
      if (this.skipping) {
        const newline = rest.indexOf(LF);
        if (newline < 0) return;
        this.skipping = false;
        rest = rest.subarray(newline + 1);
        continue;
      }
      const newline = rest.indexOf(LF);
      const segment = newline < 0 ? rest : rest.subarray(0, newline);
      rest = newline < 0 ? EMPTY : rest.subarray(newline + 1);
      if (this.pendingBytes + segment.length > this.maxFrameBytes) {
        const prefix = Buffer.concat([this.pending, segment.subarray(0, OVERSIZED_PREFIX_CHARS)])
          .subarray(0, OVERSIZED_PREFIX_CHARS).toString('utf8');
        this.pending = EMPTY;
        this.pendingBytes = 0;
        this.skipping = newline < 0;
        this.onOversized(prefix);
        continue;
      }
      if (newline < 0) {
        this.pending = this.pending.length === 0 ? Buffer.from(segment) : Buffer.concat([this.pending, segment]);
        this.pendingBytes += segment.length;
        continue;
      }
      const line = this.pending.length === 0 ? segment : Buffer.concat([this.pending, segment]);
      this.pending = EMPTY;
      this.pendingBytes = 0;
      this.deliver(line);
    }
  }

  end() {
    if (this.closed) return;
    this.closed = true;
    const tail = this.pending;
    const skipping = this.skipping;
    this.pending = EMPTY;
    this.pendingBytes = 0;
    this.skipping = false;
    if (!skipping && tail.length > 0) this.deliver(tail);
  }

  deliver(line) {
    const end = line.length > 0 && line[line.length - 1] === CR ? line.length - 1 : line.length;
    const text = line.toString('utf8', 0, end);
    if (!text.trim()) return;
    this.onFrame({ text, line: line.subarray(0, end) });
  }
}

// JSON-RPC params are an object when present. Anything else is the caller's
function requestParams(params) {
  if (params === undefined) return {};
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    throw new DshBridgeError(-32602, 'params must be an object', { code: DSH_ERROR_CODES.invalidParams });
  }
  return params;
}

// The oversize framer only retains the first 512 bytes; recover a top-level
// JSON-RPC id from them when possible so the caller gets a typed refusal
// instead of a silently dropped request. The scan only accepts a key at the
// object's top level (an `id` nested inside params is not a request id); an
// absent/unparsable id means the peer cannot be answered: disconnect.
function oversizedFrameId(prefix) {
  const text = String(prefix ?? '');
  let i = 0;
  const ws = () => { while (i < text.length && /\s/.test(text[i])) i += 1; };
  const skipString = () => {
    if (text[i] !== '"') return false;
    i += 1;
    while (i < text.length) {
      if (text[i] === '\\') { i += 2; continue; }
      if (text[i] === '"') { i += 1; return true; }
      i += 1;
    }
    return false;
  };
  const skipValue = () => {
    ws();
    if (i >= text.length) return false;
    if (text[i] === '"') return skipString();
    if (text[i] === '{' || text[i] === '[') {
      let depth = 0;
      while (i < text.length) {
        if (text[i] === '"') {
          if (!skipString()) return false;
          continue;
        }
        if (text[i] === '{' || text[i] === '[') depth += 1;
        else if (text[i] === '}' || text[i] === ']') {
          depth -= 1;
          i += 1;
          if (depth === 0) return true;
          continue;
        }
        i += 1;
      }
      return false;
    }
    while (i < text.length && !/[\s,}]/.test(text[i])) i += 1;
    return i < text.length;
  };
  ws();
  if (text[i] !== '{') return undefined;
  i += 1;
  for (;;) {
    ws();
    if (text[i] !== '"') return undefined;
    const keyStart = i;
    if (!skipString()) return undefined;
    let key;
    try { key = JSON.parse(text.slice(keyStart, i)); } catch { return undefined; }
    ws();
    if (text[i] !== ':') return undefined;
    i += 1;
    ws();
    if (key === 'id') {
      if (text[i] === '"') {
        const valueStart = i;
        if (!skipString()) return undefined;
        try {
          const value = JSON.parse(text.slice(valueStart, i));
          return typeof value === 'string' ? value : undefined;
        } catch { return undefined; }
      }
      if (text[i] === '-' || (text[i] >= '0' && text[i] <= '9')) {
        const valueStart = i;
        while (i < text.length && /[0-9eE+\-.]/.test(text[i])) i += 1;
        const raw = text.slice(valueStart, i);
        if (!/^-?(?:0|[1-9]\d*)$/.test(raw)) return undefined;
        const value = Number(raw);
        return Number.isSafeInteger(value) ? value : undefined;
      }
      return undefined;
    }
    if (!skipValue()) return undefined;
    ws();
    if (text[i] === ',') { i += 1; continue; }
    return undefined;
  }
}

// here, everything else is forwarded byte-for-byte. The bridge's method names
export function wireDshBridge({
  ctx, stock, createUserMessage, config = {}, input = process.stdin, output = process.stdout,
  events = null, eventFrameLimitBytes = MAX_FRAME_BYTES,
  maxPendingOutputBytes = MAX_PENDING_OUTPUT_BYTES, exit = null,
}) {
  const eventsHub = events ?? createBridgeEvents();
  const forwarded = new PassThrough();
  const pending = new Set();
  // A stock-proxied call (session/wait) travels under an internal id the daemon
  // never sees. Stock's response to that id is consumed here; the daemon only
  // receives the normalized answer under its own id.
  const proxyPrefix = `ovsa-bridge-wait-${randomUUID()}-`;
  const proxyPending = new Map();
  let proxySeq = 0;
  let finished = false;
  let stockPending = EMPTY;
  let disconnected = null;
  let exitProcess = typeof exit === 'function' ? exit : null;

  const outputQueuedBytes = () => (Number.isFinite(output?.writableLength) ? output.writableLength : 0);
  const disconnectedResult = () => ({ ok: false, reason: 'disconnected' });

  // Stop writing and make the daemon see a dead connection. This is the plain
  // write-failure / overflow / close path: there is no gap for it.
  function disconnect(reason, error = null, quiet = false) {
    if (disconnected) return;
    disconnected = reason;
    if (quiet) {
      // A normal stream close during shutdown: stop writing and settle the
      // pending proxy calls, but never turn a graceful exit into a failure.
      try { failProxyPending(proxyGone(`output ${reason}`)); } catch {}
      try { finishInput(); } catch {}
      return;
    }
    console.error(`[${BRIDGE_ID}] disconnecting: ${reason}${error ? ` (${error.message ?? error})` : ''}`);
    try { failProxyPending(proxyGone(`output ${reason}`)); } catch {}
    try { finishInput(); } catch {}
    try { output?.destroy?.(); } catch {}
    try { input?.destroy?.(); } catch {}
    if (exitProcess) {
      try { exitProcess(1); } catch {}
    }
  }

  // One ordered stdout path for responses, forwarded stock frames and OVSA
  // notifications. `writeRaw` is the bounded writer: a backlog over the bound
  // disconnects instead of growing without limit.
  function writeRaw(data) {
    if (disconnected) return disconnectedResult();
    if (output?.destroyed || output?.writableEnded) {
      disconnect('output closed', null, true);
      return disconnectedResult();
    }
    const bytes = Buffer.isBuffer(data) ? data.length : Buffer.byteLength(String(data), 'utf8');
    if (outputQueuedBytes() + bytes > maxPendingOutputBytes) {
      disconnect('backpressure overflow');
      return disconnectedResult();
    }
    try {
      output.write(data);
      return { ok: true };
    } catch (error) {
      disconnect('write failed', error);
      return disconnectedResult();
    }
  }

  // stdout carries the protocol only: an unserializable response is still answered
  // as a JSON-RPC frame, and a write failure goes to stderr and disconnects.
  const writeFrame = (frame) => {
    let text = null;
    try { text = `${JSON.stringify(frame)}\n`; } catch {}
    if (text === null) {
      try {
        text = `${JSON.stringify({ jsonrpc: '2.0', id: frame.id, error: { code: -32603, message: 'the response could not be serialized' } })}\n`;
      } catch {}
    }
    if (text === null) return void console.error(`[${BRIDGE_ID}] response could not be serialized`);
    if (!writeRaw(text).ok && !disconnected) console.error(`[${BRIDGE_ID}] response write failed`);
  };
  const respond = (id, { result, error }) => writeFrame({ jsonrpc: '2.0', id,
    ...(error ? { error } : { result: result === undefined ? null : result }) });
  // A graceful shutdown response must be flushed to the peer before stock is
  // asked to dispose and exit. Native writables report flush completion via
  // the write callback; plain test doubles may ignore the callback, so they
  // get a short macrotask fallback instead of hanging the shutdown path.
  function writeRawAsync(data) {
    if (disconnected) return Promise.resolve(false);
    if (output?.destroyed || output?.writableEnded) {
      disconnect('output closed', null, true);
      return Promise.resolve(false);
    }
    const bytes = Buffer.isBuffer(data) ? data.length : Buffer.byteLength(String(data), 'utf8');
    if (outputQueuedBytes() + bytes > maxPendingOutputBytes) {
      disconnect('backpressure overflow');
      return Promise.resolve(false);
    }
    const nativeWritable = Boolean(output?._writableState);
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve(ok);
      };
      try {
        const result = output.write(data, (error) => finish(error === undefined || error === null));
        if (result === false && typeof output?.once === 'function') {
          output.once('drain', () => finish(true));
        }
        if (!nativeWritable) {
          timer = setTimeout(() => finish(true), 10);
          timer.unref?.();
        } else {
          // A broken native writable normally reports through both the callback
          // and the output error listener; never hang shutdown if neither fires.
          timer = setTimeout(() => finish(false), 5_000);
          timer.unref?.();
        }
      } catch (error) {
        disconnect('write failed', error);
        finish(false);
      }
    });
  }
  const writeFrameAsync = async (frame) => {
    let text = null;
    try { text = `${JSON.stringify(frame)}\n`; } catch {}
    if (text === null) {
      try {
        text = `${JSON.stringify({ jsonrpc: '2.0', id: frame.id, error: { code: -32603, message: 'the response could not be serialized' } })}\n`;
      } catch {}
    }
    if (text === null) {
      console.error(`[${BRIDGE_ID}] response could not be serialized`);
      return false;
    }
    const ok = await writeRawAsync(text);
    if (!ok && !disconnected) console.error(`[${BRIDGE_ID}] response write failed`);
    return ok;
  };
  const respondAndFlush = (id, { result, error }) => writeFrameAsync({ jsonrpc: '2.0', id,
    ...(error ? { error } : { result: result === undefined ? null : result }) });
  const writeOutput = (chunk) => {
    if (!writeRaw(chunk).ok && !disconnected) console.error(`[${BRIDGE_ID}] output write failed`);
  };
  const forward = (line) => {
    if (forwarded.writableEnded || forwarded.destroyed) return;
    try { forwarded.write(Buffer.concat([line, LF_BYTES])); } catch (error) { console.error(`[${BRIDGE_ID}] forward failed`, error); }
  };

  // OVSA notification writer: owns serialization and the outbound frame bound
  // so the plugin can turn a miss into a gap. A gap that itself cannot be
  // written disconnects (the stream must not silently miss its explanation).
  function publishNotification(method, params) {
    if (disconnected) return disconnectedResult();
    if (!eventsHub.isSubscribed()) return { ok: false, reason: 'not_subscribed' };
    let text;
    try { text = JSON.stringify({ jsonrpc: '2.0', method, params }); }
    catch {
      if (method === DSH_OVSA_NOTIFICATIONS.gap) { disconnect('gap serialization failed'); return disconnectedResult(); }
      return { ok: false, reason: DSH_OVSA_GAP_REASONS.serializeFailed };
    }
    if (Buffer.byteLength(text, 'utf8') > eventFrameLimitBytes) {
      if (method === DSH_OVSA_NOTIFICATIONS.gap) { disconnect('gap is oversized'); return disconnectedResult(); }
      return { ok: false, reason: DSH_OVSA_GAP_REASONS.oversized };
    }
    return writeRaw(`${text}\n`).ok ? { ok: true } : disconnectedResult();
  }
  if (typeof eventsHub._connect === 'function') eventsHub._connect(publishNotification);

  // Stock no longer writes the real stdout: this tap correlates the responses
  // to bridge-proxied internal ids, answers stock's server->client requests
  // itself, and forwards everything else byte-for-byte. Once a client
  // subscribes, stock notifications are replaced by OVSA
  // `ovsa/session/event|status|gap` and filtered here. Server requests never
  // reach the daemon: approval is declined locally and every other unattended
  // request is refused with -32601.
  const respondToStock = (id, payload) => {
    if (forwarded.writableEnded || forwarded.destroyed) return;
    try {
      forward(Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, ...payload }), 'utf8'));
    } catch (error) {
      console.error(`[${BRIDGE_ID}] server request response failed`, error);
    }
  };
  const deliverStockLine = (line) => {
    let frame = null;
    try { frame = JSON.parse(line.toString('utf8')); } catch {}
    if (frame && typeof frame === 'object' && !Array.isArray(frame)
      && typeof frame.method === 'string'
      && (typeof frame.id === 'string' || typeof frame.id === 'number')) {
      if (frame.method === DSH_NOTIFICATIONS.approvalRequest) {
        // Log only the method; tool parameters and call ids stay out of stderr.
        console.error(`[${BRIDGE_ID}] declined approval/request`);
        respondToStock(frame.id, { result: { outcome: 'rejected' } });
      } else {
        console.error(`[${BRIDGE_ID}] refused server request ${frame.method}`);
        respondToStock(frame.id, { error: { code: -32601, message: 'Unsupported unattended request' } });
      }
      return;
    }
    if (frame && typeof frame === 'object' && !Array.isArray(frame)
      && typeof frame.method !== 'string'
      && (typeof frame.id === 'string' || typeof frame.id === 'number')
      && (proxyPending.has(frame.id) || (typeof frame.id === 'string' && frame.id.startsWith(proxyPrefix)))) {
      const waiter = proxyPending.get(frame.id);
      if (waiter) {
        proxyPending.delete(frame.id);
        if (frame.error !== undefined) {
          const detail = frame.error && typeof frame.error === 'object' ? frame.error : {};
          waiter.reject(new DshBridgeError(
            Number.isSafeInteger(detail.code) ? detail.code : -32603,
            typeof detail.message === 'string' ? detail.message
              : (typeof frame.error === 'string' ? frame.error : 'session/wait failed'),
            detail.data,
          ));
        } else {
          waiter.resolve(frame.result);
        }
      }
      return; // an internal proxy response never leaks to the daemon
    }
    if (eventsHub.isSubscribed() && frame && typeof frame === 'object' && !Array.isArray(frame)
      && typeof frame.method === 'string' && !Object.hasOwn(frame, 'id')) {
      return; // subscribed: stock notifications are replaced by OVSA notifications
    }
    writeOutput(Buffer.concat([line, LF_BYTES]));
  };
  const stockOutput = new Writable({
    write(chunk, _encoding, callback) {
      try {
        const current = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
        stockPending = stockPending.length === 0 ? current : Buffer.concat([stockPending, current]);
        for (;;) {
          const newline = stockPending.indexOf(LF);
          if (newline < 0) break;
          const line = stockPending.subarray(0, newline);
          stockPending = stockPending.subarray(newline + 1);
          deliverStockLine(line);
        }
      } catch (error) { console.error(`[${BRIDGE_ID}] stock output failed`, error); }
      callback();
    },
    final(callback) {
      if (stockPending.length > 0) deliverStockLine(stockPending);
      stockPending = EMPTY;
      callback();
    },
  });

  const proxyGone = detail => new DshBridgeError(-32603,
    `session/wait failed: the DSH bridge ${detail} before the stock server answered`,
    { code: DSH_ERROR_CODES.connectionLost });
  const failProxyPending = (error) => {
    for (const [id, waiter] of proxyPending) {
      proxyPending.delete(id);
      waiter.reject(error);
    }
  };
  const proxy = (method, params) => new Promise((resolve, reject) => {
    if (finished || forwarded.writableEnded || forwarded.destroyed) {
      reject(proxyGone('closed'));
      return;
    }
    const id = `${proxyPrefix}${++proxySeq}`;
    proxyPending.set(id, { resolve, reject });
    try {
      forwarded.write(Buffer.concat([
        Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, method, params }), 'utf8'), LF_BYTES,
      ]));
    } catch (error) {
      proxyPending.delete(id);
      reject(error);
    }
  });

  const handlers = createBridgeHandlers({ ctx, agents: ctx.agents, createUserMessage, proxy, events: eventsHub });
  // Derived, never hand-listed: the advertised methods and the routed methods
  const HANDLED = new Set(Object.keys(handlers));
  const FORWARDED = new Set(FORWARDED_NATIVE_METHODS);

  const framer = new DshBridgeFramer({
    onFrame({ text, line }) {
      let frame;
      try { frame = JSON.parse(text); } catch {
        return forward(line);
      }
      if (!frame || typeof frame !== 'object' || Array.isArray(frame) || typeof frame.method !== 'string') {
        // Responses to stock's server->client requests and non-object frames
        // keep the old path; the bridge does not interpret them.
        return forward(line);
      }
      const hasId = typeof frame.id === 'string' || typeof frame.id === 'number';
      if (!hasId) {
        // A notification has no id to answer. Known/whitelisted notifications
        // keep the old forwarding; an unknown method never reaches stock.
        if (HANDLED.has(frame.method) || FORWARDED.has(frame.method)) return forward(line);
        return;
      }
      if (!HANDLED.has(frame.method)) {
        if (FORWARDED.has(frame.method)) return forward(line);
        // Unknown methods are refused here: stock never sees them.
        return respond(frame.id, { error: { code: -32601, message: `method not found: ${frame.method}` } });
      }
      if (frame.method === DSH_METHODS.shutdown) {
        // A graceful shutdown response must reach the peer before stock is
        // asked to dispose and exit. Validate first, then flush `{ok:true}`,
        // and only then proxy the native shutdown request.
        const task = (async () => {
          let params;
          try {
            params = requestParams(frame.params);
          } catch (error) {
            respond(frame.id, { error: bridgeErrorFrame(error, frame.method) });
            return;
          }
          if (Object.keys(params).length > 0) {
            respond(frame.id, {
              error: bridgeErrorFrame(invalid(`${DSH_METHODS.shutdown} takes no params`), frame.method),
            });
            return;
          }
          const flushed = await respondAndFlush(frame.id, { result: { ok: true } });
          if (!flushed || disconnected) return;
          try {
            await handlers[DSH_METHODS.shutdown](params);
          } catch (error) {
            console.error(`[${BRIDGE_ID}] shutdown failed`, error);
          }
        })().catch(error => {
          console.error(`[${BRIDGE_ID}] response failed`, error);
        }).finally(() => pending.delete(task));
        pending.add(task);
        return;
      }
      const task = (async () => {
        try {
          respond(frame.id, { result: await handlers[frame.method](requestParams(frame.params)) });
        } catch (error) {
          respond(frame.id, { error: bridgeErrorFrame(error, frame.method) });
        }
      })().catch(error => {
        console.error(`[${BRIDGE_ID}] response failed`, error);
      }).finally(() => pending.delete(task));
      pending.add(task);
    },
    onOversized(prefix) {
      if (disconnected) return;
      const id = oversizedFrameId(prefix);
      if (id !== undefined) {
        // Refuse the identifiable request instead of dropping it silently;
        // the payload itself (which may contain secrets) is never logged.
        console.error(`[${BRIDGE_ID}] refused request frame over ${MAX_FRAME_BYTES} bytes`);
        respond(id, {
          error: {
            code: -32600,
            message: `request frame exceeds ${MAX_FRAME_BYTES} bytes`,
            data: { code: DSH_ERROR_CODES.frameTooLarge },
          },
        });
        return;
      }
      // Without a recoverable id there is no one to answer: drop the
      // connection so the peer observes a loss instead of a silent gap.
      console.error(`[${BRIDGE_ID}] input frame over ${MAX_FRAME_BYTES} bytes without a recoverable id; disconnecting`);
      disconnect('oversized request');
    },
  });

  const finishInput = () => {
    if (finished) return;
    finished = true;
    framer.end();
    failProxyPending(proxyGone('input closed'));
    forwarded.end();
  };
  input.on('data', chunk => framer.push(chunk));
  input.once('end', finishInput);
  input.once('close', finishInput);
  input.once('error', (error) => {
    console.error(`[${BRIDGE_ID}] input failed`, error);
    finishInput();
  });
  forwarded.once('close', () => failProxyPending(proxyGone('input closed')));
  forwarded.on('error', (error) => {
    console.error(`[${BRIDGE_ID}] stock input failed`, error);
    failProxyPending(proxyGone('input failed'));
  });
  stockOutput.once('close', () => failProxyPending(proxyGone('output closed')));
  stockOutput.once('error', (error) => {
    console.error(`[${BRIDGE_ID}] stock output failed`, error);
    failProxyPending(proxyGone('output failed'));
  });
  if (typeof output?.once === 'function') {
    output.once('close', () => disconnect('output closed', null, true));
    output.once('error', (error) => disconnect('write failed', error));
  }
  // A stdin that ended before the bridge was wired will never emit 'end'; the
  // stock server must still see EOF or it waits for input forever.
  if (input.readableEnded || input.destroyed) finishInput();
  return stock.apply(ctx, { ...config, input: forwarded, output: stockOutput });
}
