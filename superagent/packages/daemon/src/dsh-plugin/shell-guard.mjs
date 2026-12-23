// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The router's own shell may not sleep or wait: waiting is what a task is for.
// Shared kernel owned by the DSH sessions plugin; dsh-profile.mjs re-exports it.

const ROUTER_SLEEP = /(^|[\s;&|(`])(?:sleep|Start-Sleep|Wait-(?:Event|Process|Job|Debugger))\b/i;

export function routerShellRefusal(command) {
  if (typeof command !== 'string' || !ROUTER_SLEEP.test(command)) return undefined;
  return 'Your own shell may not sleep or wait; hand work that waits to a task (task_create).';
}
