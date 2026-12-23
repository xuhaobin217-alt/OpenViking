// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Wiring/registration point for runtime host adapters: driver factories, the
// factory's per-runtime options, and the daemon host facade. Adapter-specific
// modules are imported only here, so the daemon, factory and catalog stay
// generic.

import { dshRuntimeAdapter } from './dsh-adapter.mjs';

const ADAPTERS = Object.freeze([dshRuntimeAdapter]);

export const RUNTIME_ADAPTER_DRIVERS = Object.freeze(Object.fromEntries(
  ADAPTERS.map((adapter) => [adapter.id, adapter.driver]),
));

export function runtimeAdapterFactoryOptions(context) {
  return Object.assign({}, ...ADAPTERS.map((adapter) => adapter.factoryOptions?.(context) ?? {}));
}

// Attach every runtime's host adapter to the daemon and return the generic host
// facade the daemon drives: lifecycle in order, option bags by consumer.
export function attachRuntimeHost(daemon) {
  const hosts = ADAPTERS.map((adapter) => adapter.attachHost?.(daemon)).filter(Boolean);
  return Object.freeze({
    async start() { for (const host of hosts) await host.start?.(); },
    async close() { for (const host of hosts) await host.close?.(); },
    agentRuntimeOptions() {
      return Object.assign({}, ...hosts.map((host) => host.agentRuntimeOptions?.() ?? {}));
    },
    workerOptions() {
      return Object.assign({}, ...hosts.map((host) => host.workerOptions?.() ?? {}));
    },
    taskOptions() {
      return Object.assign({}, ...hosts.map((host) => host.taskOptions?.() ?? {}));
    },
  });
}
