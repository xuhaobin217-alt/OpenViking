// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The MCP closure a bound DSH session gets: tools/list and tools/call relayed
// to the Core's action endpoint, with read-only turns withholding delivery and
// decision tools. It lives inside the sessions plugin so the plugin depends on
// its own layer, Node built-ins, the contract and its helper packages only.

import { callTool, listTools } from './action-client.mjs';
import { parseUniqueJson } from './json.mjs';
import { inlineImageBlocks } from './inline-images.mjs';

// Tools a read-only instance withholds. Delivery and decision tools change
// something outside this process, so a scoped agent (for example a DSH child
// agent) must not see them at all: absence is a boundary a prompt cannot argue
// past, while a policy check inside a shared process cannot even tell which
// agent called.
const DEFAULT_WRITE_TOOLS = Object.freeze([
  'send_message', 'notify_owner', 'reply_message', 'react_to_message', 'retract_message',
  'stay_silent', 'create_timer', 'cancel_timer', 'finish_timer_occurrence', 'read_meeting_inbox',
  'listen_set',
]);

// MCP requires a call's `arguments` to be an object, so a string is never a
// valid one. Some clients send the object's JSON text instead (Antigravity's
// call_mcp_tool does, in print mode and in an ACP session whose servers came
// back after a restart). Text that parses to an object is taken as that object,
// for every client; anything else goes to the Core as sent, which refuses it.
function decodeArguments(value) {
  if (typeof value !== 'string') return value;
  let parsed;
  try { parsed = parseUniqueJson(value); } catch { return value; }
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : value;
}

export function createMcpHandler(endpoint, { readOnly = false, writeTools = DEFAULT_WRITE_TOOLS } = {}) {
  const withheld = readOnly ? new Set(writeTools) : null;
  const isWithheld = (name) => Boolean(withheld && withheld.has(String(name ?? '')));
  return async function handle(message, { signal } = {}) {
    signal?.throwIfAborted();
    const id = message?.id;
    if (message?.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      return id === undefined ? null : { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request' } };
    }
    if (id === undefined) return null; // notifications
    if (message.method === 'initialize') {
      return { jsonrpc: '2.0', id, result: {
        protocolVersion: message.params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'personal-agent', version: '2.0.0' },
      } };
    }
    if (message.method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (message.method === 'tools/list') {
      const tools = await listTools(endpoint, { signal });
      // The list is what the model can call, so withholding here is the whole
      // feature; tools/call refuses the same names for a client that ignores it.
      return { jsonrpc: '2.0', id, result: { tools: withheld ? tools.filter(tool => !isWithheld(tool?.name)) : tools } };
    }
    if (message.method === 'tools/call') {
      if (isWithheld(message.params?.name)) {
        return { jsonrpc: '2.0', id, result: {
          content: [{ type: 'text', text: `This agent cannot call ${message.params.name}: the tool is not available to it.` }],
          isError: true,
        } };
      }
      try {
        const result = await callTool(endpoint, message.params?.name, decodeArguments(message.params?.arguments ?? {}), { signal });
        signal?.throwIfAborted();
        const images = await inlineImageBlocks(result.media);
        signal?.throwIfAborted();
        // The text is the tool's result, written for the model, and it is
        // all a client gets. `data` holds what the Core keeps of a call (ids,
        // counts, a page's bounds), never the text itself: sent along as
        // structuredContent, it is what Claude Code and Codex hand the model
        // in place of the content, so a read came back as its line count.
        return { jsonrpc: '2.0', id, result: {
          content: [{ type: 'text', text: result.text }, ...images],
        } };
      } catch (error) {
        return { jsonrpc: '2.0', id, result: {
          content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true,
        } };
      }
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } };
  };
}

