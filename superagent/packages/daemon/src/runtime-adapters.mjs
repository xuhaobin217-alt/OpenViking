// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Registration point for runtime adapters. The generic catalog, config reader
// and agent runtime read adapter contributions from here; adapter modules keep
// their own literals and stay out of the generic modules.

import { readDshConfigEnv } from './dsh-config.mjs';
import {
  DSH_LEGACY_CONFIGURED_MODEL_KEYS,
  DSH_MODEL_ERROR_KINDS,
  DSH_RUNTIME_DEFINITION,
} from './dsh-runtime-descriptor.mjs';

export const RUNTIME_ADAPTER_DEFINITIONS = Object.freeze([
  DSH_RUNTIME_DEFINITION,
]);

export const RUNTIME_ADAPTER_MODEL_ERROR_KINDS = Object.freeze({
  ...DSH_MODEL_ERROR_KINDS,
});

export const RUNTIME_LEGACY_CONFIGURED_MODEL_KEYS = Object.freeze([
  ...DSH_LEGACY_CONFIGURED_MODEL_KEYS,
]);

// Environment fields each runtime adapter declares. `helpers` are the daemon's
// generic env readers (`enumEnv`, `intEnv`, `jsonStringArrayEnv`).
export function readRuntimeConfigEnv(env, helpers) {
  return Object.freeze({
    ...readDshConfigEnv(env, helpers),
  });
}
