// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The action socket client lives with the self-contained DSH sessions plugin;
// the daemon re-exports it for the CLI MCP adapter and its own hook helpers.
export { actionEndpoint, requestAction, listTools, callTool } from '../dsh-plugin/action-client.mjs';
