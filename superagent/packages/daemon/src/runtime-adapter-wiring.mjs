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

// Per-runtime task session authority ports: explicit ports (or runtime adapter
// objects) first, then each adapter's legacy-seam resolution (for example a
// session book handed directly to the task manager by a test or caller).
export function taskSessionPortsFor(options = {}) {
  const ports = new Map();
  const register = (source) => {
    if (!source || typeof source !== 'object') return;
    const entries = source instanceof Map ? source.entries() : Object.entries(source);
    for (const [runtime, value] of entries) {
      const port = typeof value?.taskSessionPort === 'function' ? value.taskSessionPort(options) : value;
      if (port && typeof port.sessionOf === 'function') ports.set(runtime, port);
    }
  };
  register(options.runtimeAdapters);
  register(options.taskSessionPorts);
  for (const adapter of ADAPTERS) {
    if (ports.has(adapter.id)) continue;
    const port = adapter.taskSessionPort?.(options);
    if (port) ports.set(adapter.id, port);
  }
  return ports;
}

// Per-runtime worker adapters: explicit adapter objects first, then each
// adapter's construction from the caller's options (the shared client and
// session book a caller handed over). `deps.executor` receives compatibility
// accessors for existing seams; the executor itself drives only this map.
export function workerRuntimeAdaptersFor(options = {}, deps = {}) {
  const adapters = new Map();
  const register = (source) => {
    if (!source || typeof source !== 'object') return;
    const entries = source instanceof Map ? source.entries() : Object.entries(source);
    for (const [runtime, adapter] of entries) {
      if (adapter && typeof adapter === 'object') adapters.set(runtime, adapter);
    }
  };
  register(options.workerAdapters);
  register(options.runtimeAdapters);
  for (const adapter of ADAPTERS) {
    if (adapters.has(adapter.id)) continue;
    const built = adapter.workerAdapter?.(options, deps);
    if (built) adapters.set(adapter.id, built);
  }
  if (deps.executor) {
    Object.defineProperties(deps.executor, {
      dshPool: { configurable: true, enumerable: true, get: () => adapters.get('dsh')?.pool ?? null },
      dshWorkerLimit: {
        configurable: true,
        enumerable: true,
        get: () => adapters.get('dsh')?.limit ?? Number.POSITIVE_INFINITY,
      },
    });
  }
  return adapters;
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
