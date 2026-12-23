// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The router's work-tool budget lives with the self-contained DSH sessions
// plugin; the daemon re-exports it for its own callers.
export {
  ROUTER_WORK_TOOL_BUDGET, ROUTER_SHELL_LIMIT_S, isRouterWorkTool, RouterToolBudget,
} from './dsh-plugin/tool-budget.mjs';
