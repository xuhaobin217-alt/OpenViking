// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Expected hello/initialize capability manifest for W1 tests. The tool list is
// the profile's single source of truth (`dsh-profile.mjs` exports it), so a
// change to the exposed tool surface must be a deliberate test update; roles
// and feature guarantees are spelled out here independently of the bridge.

import { DSH_TOOL_SURFACE } from '../src/dsh-profile.mjs';

export const EXPECTED_BRIDGE_FEATURES = Object.freeze({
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

export function expectedBridgeCapabilities(events = []) {
  return {
    events: [...events],
    rawEvents: false,
    tools: [...DSH_TOOL_SURFACE],
    roles: ['router', 'worker'],
    features: { ...EXPECTED_BRIDGE_FEATURES },
  };
}
