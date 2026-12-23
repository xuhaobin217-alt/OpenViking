// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The DSH adapter's contribution to the generic runtime catalog. Pure data on
// purpose: the catalog, the config reader and the agent runtime import this
// through the adapter registry, so it must not import any of them back.

export const DSH_MODEL_ID_PATTERN = /^[A-Za-z0-9._:@+\/\[\]-]{1,256}$/;

export const DSH_MODEL_ID_SYMBOLS = Object.freeze(['.', '_', ':', '@', '+', '/', '[', ']', '-']);

// OpenViking SuperAgent gives DSH a private DSH_HOME (`<dataDir>/dsh/home`) and
// its own `--patch` overlay, so the runtime never reads the owner's `~/.dsh`
// plugins, skills or credentials. That is config-home isolation: the flags
// only select the profile and the patch file.
export const DSH_RUNTIME_DEFINITION = Object.freeze({
  id: 'dsh',
  ovIsolation: 'config-home',
  aliases: Object.freeze(['dsh', 'deepseek-harness']),
  directAliases: Object.freeze(['dsh', 'deepseek-harness']),
  // A bare `dsh` selector must resolve to a model the runtime can apply: an
  // empty default made /runtime dsh stage "" and then fail the
  // "target runtime did not apply the requested model" comparison.
  defaultModel: 'deepseek-official/deepseek-flash',
  canonicalDefault: 'dsh',
  // The static list is what attributes a bare model to this runtime and what
  // supplies the built-in production default. The live catalog comes from DSH
  // itself (the bridge's `superagent/llm/models`) and also serves the operator's
  // own routes (deepseek-chat and the like), so model selection is dynamic
  // rather than limited to this list. Efforts are the union DSH understands;
  // which of them a model offers is answered per model.
  models: Object.freeze(['deepseek-official/deepseek-flash', 'deepseek-official/deepseek-v4-pro']),
  efforts: Object.freeze(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']),
  capabilities: Object.freeze({
    modelCatalog: 'dynamic',
    effortControl: 'selectable',
    activeInput: 'steer',
    scopePolicy: 'any',
    turnCancel: 'in-place',
    usage: 'reported',
    worker: true,
    agentTools: 'core',
    // A resumed DSH session closes the turn its log left open: synthetic tool
    // results for calls whose outcome was never recorded, then a turn/end of
    // reason 'interrupted' (dsh-session repair.ts, applied by agents.resume).
    // Dropping the session would throw away the transcript that repair is for,
    // and with it everything the turn had already read or written.
    midTurnExit: 'resume',
  }),
  modelIdPattern: DSH_MODEL_ID_PATTERN,
  modelIdSymbols: DSH_MODEL_ID_SYMBOLS,
});

// The wire error codes DSH reports for an outage that carries no HTTP status.
// Values name a MODEL_ERROR_KINDS key so the catalog owns the kind vocabulary.
export const DSH_MODEL_ERROR_KINDS = Object.freeze({
  DSH_RPC_TIMEOUT: 'TRANSIENT',
  DSH_CONNECTION_LOST: 'TRANSIENT',
});

// The pre-`configured_model` setting this runtime used to persist its route in.
export const DSH_LEGACY_CONFIGURED_MODEL_KEYS = Object.freeze(['dsh_configured_model']);
