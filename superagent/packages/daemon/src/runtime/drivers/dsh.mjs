// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The DSH driver speaks the SDK's own session protocol (SPEC §5.1) over the
// engine's transport: a lease on the shared `dsh --profile sdk-preset` client,
// which binds the role before creating or resuming the session.
import { randomUUID } from 'node:crypto';
import { dshInvocation } from '../../../../../managed-dsh.cjs';
import { dshBindSpec, dshHostHome } from '../../dsh-config.mjs';
import {
  DSH_ERROR_CODES, DSH_FRAME_LIMIT_BYTES, DSH_METHODS, DSH_NOTIFICATIONS, dshErrorCode,
} from '../../dsh-contract.mjs';
import {
  assertDshNodeVersion, assertSupportedDshVersion,
  DSH_DEFAULT_MODEL, DSH_EFFORTS, DSH_TESTED, dshModelSelection,
  dshVersionText, isTestedDshVersion, parseDshModel,
  retryDshNotReady, sanitizeDshEnv,
} from '../../dsh-runtime.mjs';
import { routerScope } from '../../dsh-session-book.mjs';
import {
  applyDshTurnEvent, cancelDshTurn, dshTurnOutcome, dshTurnState, waitForDshTurn,
} from '../../dsh-turn.mjs';
import {
  DSH_OVSA_NOTIFICATIONS, dshEventsLostError,
} from '../../dsh-event-stream.mjs';
import { eventLossFields } from '../../notices.mjs';
import { JsonRpcPeer } from '../jsonrpc-peer.mjs';

const live = (link, current) => link === current && !current.peer.closed;

// The per-lease continuity tracker hangs off the SessionLease the transport
// opened; the engine hands the transport to the driver at attach time. Missing
// tracker is a wiring failure, never "no events can be lost": fail closed.
const streamOf = (attached) => {
  const stream = attached.transport?.lease?.eventStream;
  if (!stream) throw new Error('dsh lease transport has no event stream tracker');
  return stream;
};

const FRAME_TOO_LARGE_CODE = DSH_ERROR_CODES.frameTooLarge ?? DSH_ERROR_CODES.FRAME_TOO_LARGE ?? 'FRAME_TOO_LARGE';

/**
 * The one `RuntimeTransport` for DSH sessions (SPEC §5.3): a lease on the
 * shared client carrying the engine's JSON-RPC frames. `ready` starts the
 * client before the first lease; `kill()` seals it and reports the exit.
 */
export class DshLeaseTransport {
  constructor(client, ready = null, book = null) {
    if (!client || typeof client.lease !== 'function') throw new TypeError('dsh lease transport requires a DshSessionClient');
    this.client = client;
    this.ready = typeof ready === 'function' ? ready : null;
    this.book = book;
    this.state = 'new';
    this.lease = null;
    this.entry = null;
    this.unsubscribeLost = null;
    this.request = null;
    this.pending = false;
    this.stopped = false;
    // Assigned by the engine before start(), as for every transport.
    this.onStdout = () => {};
    this.onExit = () => {};
    this.exited = false;
    this.fault = null;
  }

  get starting() { return this.pending || this.state === 'starting'; }

  get running() { return this.state === 'running'; }

  get sessionId() { return this.lease?.sessionId ?? null; }

  // Bind and create or restore the session, then run the owner's handshake.
  async start(launch, handshake) {
    if (this.state !== 'new') throw new Error('dsh lease transport already started');
    this.pending = true;
    try {
      const client = this.ready ? await this.ready() : this.client;
      if (this.stopped) throw new Error('dsh lease transport stopped before it started');
      if (!client || typeof client.lease !== 'function') throw new TypeError('dsh lease transport requires a DshSessionClient');
      return await this._open(client, launch, handshake);
    } finally {
      this.pending = false;
    }
  }

  async _open(client, launch, handshake) {
    const request = launch(null);
    const spec = request?.lease;
    if (!spec || typeof spec.spec !== 'object') throw new Error('dsh lease request is missing its bind spec');
    this.request = request;
    this.state = 'starting';
    // The book registers every DSH lease. A /new replacement keeps a second
    // router lease beside the old one, so the owner separates them, not the
    // scope.
    this.entry = this.book
      ? this.book.createLease(routerScope(), `router:${randomUUID()}`, spec.spec)
      : null;
    this.lease = this.entry?.lease ?? client.lease(spec.spec);
    this.unsubscribeLost = typeof client.onConnectionLost === 'function'
      ? client.onConnectionLost(error => this._exit(error)) : null;
    this.lease.onNotification(frame => this._emit(frame));
    try {
      const opened = spec.resumeSessionId
        ? await this.lease.resume(spec.resumeSessionId)
        : await this.lease.open();
      this.book?.adopt(this.entry, opened.sessionId);
      request.session = opened;
      await handshake();
      this.state = 'running';
    } catch (error) {
      // Fallback 1: a session that cannot be restored gets a fresh one, with
      // the catch-up the engine owes it. A lost connection or an unauthenticated
      // account is not about the transcript, and is left as it is.
      const code = dshErrorCode(error);
      if (spec.resumeSessionId && code !== DSH_ERROR_CODES.connectionLost
        && code !== DSH_ERROR_CODES.clientNotRunning && error.kind !== 'auth') {
        error.relaunch = 'fresh';
      }
      this.unsubscribeLost?.();
      this.unsubscribeLost = null;
      await this._releaseLease();
      this.state = 'ended';
      throw error;
    }
  }

  write(text, timeoutMs, structured) {
    if (this.state !== 'running' && this.state !== 'starting') throw new Error('dsh lease transport is not connected');
    let frame = structured;
    if (!frame || typeof frame !== 'object') {
      try { frame = JSON.parse(text); } catch { throw new Error('dsh lease transport received a malformed frame'); }
    }
    if (!frame || typeof frame.method !== 'string') return;
    const lease = this.lease;
    if (frame.id === undefined) {
      lease.request(frame.method, frame.params ?? {}, timeoutMs).catch(() => {});
      return;
    }
    lease.request(frame.method, frame.params ?? {}, timeoutMs)
      .then(result => this._emit({ jsonrpc: '2.0', id: frame.id, result: result === undefined ? null : result }))
      .catch(error => this._emit({
        jsonrpc: '2.0', id: frame.id,
        error: {
          code: Number.isSafeInteger(error.code) ? error.code : -32603,
          message: error.message,
          ...(error.data === undefined ? {} : { data: error.data }),
        },
      }));
  }

  // The owner cannot use what this session sends: seal it and report the exit,
  // so the engine's fallback 6 rebuilds the session on a new lease.
  kill(error) {
    this.stopped = true;
    if (this.exited) return;
    this.fault = error ?? new Error('dsh lease transport was killed');
    this.state = 'ended';
    this.unsubscribeLost?.();
    this.unsubscribeLost = null;
    const lease = this.lease;
    if (!lease) { this._exit(this.fault); return; }
    this._releaseLease().then(() => this._exit(this.fault));
  }

  async stop() {
    this.stopped = true;
    if (this.state === 'ended' || this.state === 'new') { this.state = 'ended'; return; }
    this.state = 'ended';
    this.unsubscribeLost?.();
    this.unsubscribeLost = null;
    await this._releaseLease();
  }

  // Losses still on the lease tracker when a turn is torn down outside the
  // normal settle path (engine stop/replace). The engine attaches these fields
  // to its terminal error; the tracker is cleared so nobody reports twice.
  takeEventLoss() {
    const lost = this.lease?.eventStream?.takeEventsLost?.() ?? [];
    if (lost.length === 0) return null;
    const gapError = dshEventsLostError(lost);
    if (!gapError) return null;
    this.client.logger?.warn?.('dsh_turn_events_lost', {
      sessionId: this.lease?.sessionId ?? null,
      eventsLost: lost,
      eventsLostRanges: gapError.eventsLostRanges,
      ...(gapError.eventsOutOfOrder?.length ? { eventsOutOfOrder: gapError.eventsOutOfOrder } : {}),
    });
    return gapError;
  }

  async _releaseLease() {
    const entry = this.entry;
    this.entry = null;
    if (entry) { await this.book.close(entry); return; }
    await this.lease?.release().catch(() => {});
  }

  _emit(frame) {
    // A driver that routes already-parsed frames (`structuredFrames`) does not
    // need the JSON text: the value goes over as the second argument and no
    // stringify happens. Every other consumer of the seam (a child process, a
    // test that assigns `onStdout = chunk => ...`) gets the encoded text.
    let text = '';
    if (this.structured !== true) text = `${JSON.stringify(frame)}\n`;
    try { this.onStdout(text, frame); } catch (error) { this.client.logger?.warn?.('dsh_transport_stdout_failed', { error: error.message }); }
  }

  _exit(error) {
    if (this.exited) return;
    this.exited = true;
    this.state = 'ended';
    this.unsubscribeLost?.();
    this.unsubscribeLost = null;
    // Losses observed before a lost process took the lease are still turn data
    // loss: fold them into the exit error so the engine reports them on TurnInfo
    // even though settle() can no longer run on the dead link.
    let finalError = error;
    const lost = this.lease?.eventStream?.takeEventsLost?.() ?? [];
    if (lost.length > 0) {
      const gapError = dshEventsLostError(lost);
      if (gapError) {
        if (finalError instanceof Error) gapError.cause = finalError;
        finalError = gapError;
        this.client.logger?.warn?.('dsh_turn_events_lost', {
          sessionId: this.lease?.sessionId ?? null,
          eventsLost: lost,
          eventsLostRanges: gapError.eventsLostRanges,
          ...(gapError.eventsOutOfOrder?.length ? { eventsOutOfOrder: gapError.eventsOutOfOrder } : {}),
        });
      }
    }
    // A lost process took the lease with it; the registry must not keep the
    // dead entry until the next transport happens to stop.
    this.book?.forget(this.entry);
    this.entry = null;
    try { this.onExit({ code: null, signal: null, error: finalError ?? null }); } catch {}
  }
}

// The driver owns protocol frames and their meaning; Engine owns queues,
// receipts, policy and reconnect; the client owns the process and the session.
export function createDshDriver({ config, logger, host, timeouts, probe }) {
  let link;
  let lease = null;
  let version = '';
  const homeDir = dshHostHome(process.env);
  const home = { dataDir: config.dataDir, dshHomeMode: config.dshHomeMode, homeDir };
  const request = (attached, method, params, timeout = timeouts.controlTimeoutMs) =>
    retryDshNotReady(() => attached.peer.request(method, params, timeout));

  function observed(turn, entry) {
    if (entry.observed || !entry.id || !turn.state.seen.has(entry.id)) return;
    entry.observed = true;
    if (entry.primary) turn.handle.acknowledged();
    else entry.handle.taken();
  }

  // Apply one OVSA event's effects to the attached turn. Throws on a malformed
  // payload or a host callback failure; the caller records that seq as lost.
  function applyEventEffects(turn, params) {
    for (const effect of applyDshTurnEvent(turn.state, params)) {
      if (effect.type === 'text') host.note(effect.text);
      else if (effect.type === 'reasoning') host.thinking(effect.text);
      // Per-message usage accumulates across the turn, and an omitted cache
      // reading counts as zero for that step: declare the paired 'turn' totals.
      else if (effect.type === 'usage') host.usage({ inputScope: 'turn', ...effect.usage });
      else if (effect.type === 'tool-call') {
        host.modelWorking(false);
        host.toolCalled({ id: effect.id, name: effect.name, server: effect.server, input: effect.input });
      } else if (effect.type === 'tool-result') {
        host.toolEnded({ id: effect.id, failed: effect.failed, output: effect.output });
        host.modelWorking(true);
      } else if (effect.type === 'user-message') {
        for (const entry of turn.entries) observed(turn, entry);
      }
    }
  }

  function onMessage(attached, frame) {
    if (!live(link, attached)) return;
    if (frame.id !== undefined) {
      // The bridge owns every server->client request (approval included); if
      // an unattended one ever leaks through to a lease, refuse it generically
      // without special-casing any DSH method.
      try {
        attached.peer.respond(frame.id, { error: { code: -32601, message: 'Unsupported unattended request' } });
      } catch {}
      return;
    }
    if (frame.params?.sessionId !== attached.sessionId) return;
    const turn = attached.turn;
    // S1: the daemon reads only OVSA notifications. `ovsa/session/status` keeps
    // the modelWorking signal; `ovsa/session/event` is the only reducer input.
    // Native `session.event`/`session.status` are ignored (and filtered before
    // they reach this listener).
    if (frame.method === DSH_OVSA_NOTIFICATIONS.status) {
      if (turn) host.modelWorking(frame.params.status === 'running');
      return;
    }
    if (frame.method !== DSH_OVSA_NOTIFICATIONS.event || !turn) return;
    try {
      applyEventEffects(turn, frame.params);
      // The reducer applied this event: it is no longer waiting for a consumer.
      streamOf(attached).consumeEvent(frame.params?.seq);
    } catch (error) {
      // A listener exception on a valid event must not silently drop that
      // event's effects: mark its seq lost so the turn fails with a gap error,
      // and keep the connection alive for the rest of the stream.
      streamOf(attached).recordProcessingFailure(frame.params?.seq);
      logger?.warn?.('dsh_turn_event_failed', { error: error?.message ?? String(error), seq: frame.params?.seq });
    }
  }

  function outcome(turn, eventsLost = []) {
    const outcome = dshTurnOutcome(turn.state, { eventsLost });
    if (!outcome.error) return outcome.truncated ? { truncated: true } : {};
    if (outcome.failure) outcome.error.failure = outcome.failure;
    return { error: outcome.error };
  }

  async function settle(attached, turn) {
    if (!live(link, attached) || attached.turn !== turn) return;
    const waited = await waitForDshTurn({
      request: (method, params, timeout) => attached.peer.request(method, params, timeout),
      sessionId: attached.sessionId,
      turn: turn.state,
      entries: turn.entries,
      isCurrent: () => live(link, attached) && attached.turn === turn,
    });
    if (!live(link, attached) || attached.turn !== turn || waited.status === 'stale') return;
    // Take the stream losses once, after the wait has settled: gaps/jumps may
    // have arrived at any point during the turn. A plain gap is a turn-level
    // data-integrity failure, not a connection failure, so it never kills the
    // shared DSH process here.
    const stream = streamOf(attached);
    // Events still buffered at the turn boundary were not consumed by the
    // reducer while the turn was open: record them as losses rather than
    // silently dropping them. (Events after the turn window closes are for the
    // next turn and remain buffered.)
    stream.failPendingEvents();
    const eventsLost = stream.takeEventsLost();
    const gapError = dshEventsLostError(eventsLost);
    if (eventsLost.length > 0) {
      // A cancelled turn is reported as cancelled by the engine, so the loss
      // must still be visible in the log even when the error text is replaced.
      logger?.warn?.('dsh_turn_events_lost', {
        sessionId: attached.sessionId, eventsLost,
        eventsLostRanges: gapError.eventsLostRanges,
        ...(gapError.eventsOutOfOrder?.length ? { eventsOutOfOrder: gapError.eventsOutOfOrder } : {}),
      });
    }
    if (waited.status === 'failed') {
      // Wait failure and data loss in the same turn: eventsLost is the terminal
      // failure (never retried/replayed), with the wait error kept as its cause.
      if (gapError) {
        gapError.cause = waited.error;
        host.fatal(gapError);
        return;
      }
      // A lost/failed wait without loss keeps the existing transport-level
      // fatal path: reconnect, and the worker's ledger retry picks it up.
      host.fatal(waited.error);
      return;
    }
    if (waited.status === 'unconfirmed') {
      // Never replay input the SDK accepted but did not report consuming; a
      // concurrent loss is the more specific failure, with unconfirmed as cause.
      if (gapError) {
        gapError.cause = new Error('dsh did not confirm consumption of accepted input');
        host.fatal(gapError);
        return;
      }
      host.fatal(new Error('dsh did not confirm consumption of accepted input'));
      return;
    }
    attached.turn = null;
    turn.handle.ended(outcome(turn, eventsLost));
  }

  function send(attached, turn, body, handle, primary) {
    const params = { sessionId: attached.sessionId, contentBlocks: [{ type: 'text', text: body }] };
    if (Buffer.byteLength(JSON.stringify(params)) + 128 > DSH_FRAME_LIMIT_BYTES) {
      const error = new Error(`dsh input exceeds the ${DSH_FRAME_LIMIT_BYTES}-byte SDK frame limit`);
      error.code = FRAME_TOO_LARGE_CODE;
      if (primary) { attached.turn = null; handle.ended({ error, refused: true }); }
      else handle.dropped(error);
      return false;
    }
    const entry = { handle, primary, id: null, observed: false };
    turn.entries.push(entry);
    entry.sent = attached.peer.request(DSH_METHODS.steer, params).then(result => {
      if (!live(link, attached) || attached.turn !== turn) return;
      if (!result?.messageId) throw new Error('dsh steer returned no messageId');
      entry.id = result.messageId;
      observed(turn, entry);
    }).catch(error => {
      // A lost ACK is not a refusal. The engine kills this connection and
      // fails its live inputs; it must not resend them in the same session.
      if (live(link, attached) && attached.turn === turn) host.fatal(error);
    });
    return true;
  }

  async function select(attached, model, effort, timeout = timeouts.controlTimeoutMs) {
    let result;
    try {
      result = await request(attached, DSH_METHODS.modelSelect, {
        sessionId: attached.sessionId,
        ...dshModelSelection({ model: model || attached.model || DSH_DEFAULT_MODEL, effort }),
      }, timeout);
    } catch (error) {
      // A lost select reply leaves the native route unknown. Never run input
      // under the old bookkeeping; reconnect must confirm it first.
      if (!Number.isSafeInteger(error.code) && live(link, attached)) host.fatal(error);
      throw modelSetupError(error);
    }
    attached.model = result?.provider && result?.model ? `${result.provider}/${result.model}` : model || attached.model;
    attached.effort = effort || '';
    return { model: attached.model, effort: attached.effort };
  }

  function modelSetupError(error) {
    const instance = config.instanceId ? ` --instance ${JSON.stringify(config.instanceId)}` : '';
    error.message += `; check the instance DSH route and credentials with ovsa dsh model list${instance} or ovsa dsh model${instance}. No alternate provider was selected.`;
    return error;
  }

  // The session the lease transport opened or resumed for this launch.
  function leasedSession(operation) {
    const opened = lease?.session;
    if (!opened?.sessionId) throw new Error(`dsh ${operation} was called before the lease transport opened a session`);
    return opened;
  }

  // A model's native effort list; null when the model service could not answer
  // (the catalogue stays usable, the entry only lacks capability metadata).
  async function modelEfforts(attached, id, timeout, event) {
    try {
      const info = await request(attached, DSH_METHODS.modelInfo, parseDshModel(id), timeout);
      return (info?.reasoning?.efforts ?? []).map(item => item.id).filter(item => DSH_EFFORTS.includes(item));
    } catch (error) {
      logger.warn(event, { model: id, error: error.message });
      return null;
    }
  }

  return {
    // No `needsReload`: one client serves every session, and a sealed one
    // cannot be rebound, so model and settings changes apply in place.
    // `structuredFrames`: the driver routes the parsed frame a transport hands
    // it, so a shared client never re-encodes a notification for the text seam.
    id: 'dsh', policyVersion: 'dsh-shared-host-v1', clearsEffort: true, structuredFrames: true,
    async preflight() {
      assertDshNodeVersion();
      const invocation = dshInvocation(config.dshBin || 'dsh', ['--version']);
      // The version probe carries no authority and no action socket: nothing of
      // this instance's environment may reach a one-shot run.
      const answer = await probe(invocation.command, invocation.args, sanitizeDshEnv(process.env, home));
      version = dshVersionText(answer.stdout, answer.stderr);
      if (version) {
        assertSupportedDshVersion(version);
        if (!isTestedDshVersion(version)) logger.warn('dsh_version_untested', { version, tested: DSH_TESTED.join(', ') });
      }
    },
    launch({ resume, systemPrompt, authorityToken, model, effort }) {
      lease = {
        command: '', args: [], env: {},
        lease: {
          // The authority stays in the plugin's closure on the DSH side: it
          // never enters the environment, a log or a frame.
          spec: dshBindSpec({
            config,
            role: config.scheduler === 'legacy' ? 'worker' : 'router',
            owner: 'router',
            workspace: config.workspace,
            policy: systemPrompt,
            authority: authorityToken,
          }),
          resumeSessionId: resume ?? null,
          model: model || DSH_DEFAULT_MODEL,
          effort: effort || '',
        },
        session: null,
      };
      return lease;
    },
    attach(io) {
      const attached = {
        sessionId: null, turn: null, model: '', effort: '', models: [],
        // The engine passes the lease transport; its `lease.eventStream` is the
        // per-lease continuity tracker created before bind/open.
        transport: io.transport ?? null,
      };
      attached.peer = new JsonRpcPeer({ ...io, label: 'dsh', logger, idPrefix: 'dsh',
        maxFrameBytes: DSH_FRAME_LIMIT_BYTES, defaultTimeoutMs: timeouts.controlTimeoutMs,
        // The engine says the transport takes frame values (a shared lease):
        // this peer then writes values, not text.
        structuredWrite: io.structured === true,
        onMessage: frame => onMessage(attached, frame), onOverflow: error => host.fatal(error) });
      link = attached;
    },
    // `frame`: the transport already parsed the JSON-RPC value (the lease
    // transport hands it over beside the text), so it is routed as it is. A
    // text-only transport (a child process, a test) leaves it undefined and the
    // peer parses `chunk` exactly as before.
    receive(chunk, frame) {
      if (frame !== undefined && frame !== null) link?.peer.accept(frame);
      else link?.peer.read(chunk);
    },
    detach(error) { const attached = link; link = null; attached?.peer.close(error); },
    async connect() {
      const attached = link;
      const opened = leasedSession('connect');
      attached.sessionId = opened.sessionId;
      const requested = lease?.lease?.model || DSH_DEFAULT_MODEL;
      // The client owns hello/initialize; the catalogue comes from the model service.
      const efforts = await modelEfforts(attached, requested, timeouts.startTimeoutMs, 'dsh_initial_model_info_failed');
      if (efforts) {
        attached.models = [{ id: requested, isDefault: true, effortsKnown: true,
          efforts }];
      }
      // A failed select leaves the route unknown, so the start fails here.
      await select(attached, requested, lease?.lease?.effort || '', timeouts.startTimeoutMs);
      return { version, steer: true };
    },
    async open() {
      const attached = link;
      const opened = leasedSession('open');
      attached.sessionId = opened.sessionId;
      return { sessionId: opened.sessionId, model: attached.model, effort: attached.effort, models: attached.models };
    },
    async resume(sessionId, params) {
      const attached = link;
      const opened = leasedSession('resume');
      if (opened.sessionId !== sessionId) {
        throw new Error(`dsh lease resumed ${opened.sessionId}, not ${sessionId}`);
      }
      attached.sessionId = sessionId;
      // The preset is never selected on resume (SPEC §5.6), only the model.
      if (params.model && params.model !== attached.model) {
        await select(attached, params.model, attached.effort, timeouts.startTimeoutMs);
      }
      return { sessionId, model: attached.model, effort: attached.effort, models: attached.models, empty: false };
    },
    async applySettings({ model, effort }) {
      return select(link, model, effort);
    },
    async listModels() {
      const attached = link;
      const result = await request(attached, DSH_METHODS.models, {}, 90_000);
      const models = (result?.providers ?? []).flatMap(provider => (provider.models ?? []).map(model => ({
        id: `${provider.provider}/${model.id}`, displayName: model.name || model.id,
        isDefault: `${provider.provider}/${model.id}` === attached.model,
        input: model.inputModalities ?? undefined, effortsKnown: false, efforts: [],
      })));
      // Native metadata, four lookups at a time so a large catalogue is bounded.
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(4, models.length) }, async () => {
        while (next < models.length) {
          const entry = models[next++];
          const efforts = await modelEfforts(attached, entry.id, 15_000, 'dsh_model_info_failed');
          if (efforts) { entry.efforts = efforts; entry.effortsKnown = true; }
        }
      }));
      return models;
    },
    prompt(body, handle) {
      const attached = link;
      // Resolve the tracker before marking the turn attached: a transport
      // without one is a wiring failure, not a turn that runs unobserved.
      const stream = streamOf(attached);
      const turn = { handle, entries: [], state: dshTurnState({ sessionId: attached.sessionId }) };
      attached.turn = turn;
      // The turn window opens before the prompt is sent, so a loss already
      // pending on the lease is inherited and any gap arriving for this turn is
      // attributed to it; a refused prompt closes the window without a turn.
      stream.noteTurnStart();
      // Events that arrived before this turn had a reducer (during open/resume
      // or between turns) are buffered on the lease tracker; feed them in order
      // before the new input's events. A malformed event fails its own seq.
      for (const item of stream.takePendingEvents()) {
        try {
          applyEventEffects(turn, item.params);
        } catch (error) {
          stream.recordProcessingFailure(item.seq);
          logger?.warn?.('dsh_turn_event_failed', { error: error?.message ?? String(error), seq: item.seq });
        }
      }
      if (!send(attached, turn, body, handle, true)) stream.noteTurnEnd();
      else void settle(attached, turn);
    },
    canSteer: () => Boolean(link?.turn && !link.turn.state.cancelled),
    steer(body, handle) { send(link, link.turn, body, handle, false); },
    async cancel() {
      const attached = link;
      if (!attached?.turn) return;
      await cancelDshTurn({
        request: (method, params, timeout = timeouts.controlTimeoutMs) => request(attached, method, params, timeout),
        sessionId: attached.sessionId,
        turn: attached.turn.state,
      });
    },
  };
}
