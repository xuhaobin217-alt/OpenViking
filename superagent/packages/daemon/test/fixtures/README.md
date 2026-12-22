# DSH bridge fixtures

`dsh-0.3.0-rc.1-turn.json` is a captured stdio trace of one real DSH
0.3.0-rc.1 process running the OVSA overlay: the SDK preset, the bridge and the
sessions plugin. The model route pointed at a local OpenAI-compatible SSE
server, so no key or network was involved. It is not generated from the bridge
handlers; that is the point. `dsh-contract.test.mjs` cross-checks it against the
current handler table, the overlay rows, the settings envelope and the frame
bound, then replays its events through the real worker reader and the real DSH
driver. `sourceRef` records the OVSA revision the capture ran against.

What the capture pins:

- the `superagent/hello` surface DSH actually advertised;
- the daemon's request sequence: `initialize`, settings and credentials, bind,
  create, model select, `session/prompt` + `session/wait`, then
  `session/steer` + `session/wait`;
- the notification shape DSH emitted (`session.status`, `session.event`,
  `assistant/message`, `turn/end`, usage);
- the terminal reason, assistant text, usage and native session id both the
  worker and the driver must produce.

## Regenerate

Run against a checkout of the revision under test, with DSH 0.3.0-rc.1 and
Node >= 24.9:

```sh
cd superagent
node packages/daemon/test/fixtures/capture-dsh-turn.mjs /tmp/ovsa-dsh-turn
node packages/daemon/test/fixtures/normalize-dsh-turn.mjs /tmp/ovsa-dsh-turn/turn-trace.jsonl
node --test packages/daemon/test/dsh-contract.test.mjs
```

`capture-dsh-turn.mjs` writes `turn-trace.jsonl`, `meta.json` and `notes.md` to
the output directory. It starts only local processes and sockets; a failed run
leaves the data directory in place for inspection. Inspect `notes.md` and
`meta.json` before accepting the diff.

`dsh-0.3.0-rc.3-tool-turn.json` is a captured real DSH 0.3.0-rc.3 worker tool
turn recorded through the product path (`DshSessionClient` + `DshSessionBook` /
`DshWorkerPool` with the OVSA overlay), against a local fake provider scripted
to call `mcp__personal_agent__task_report` once and a local fake daemon action
socket. It records the rc.3 `tool/call` (seq 20) and `tool/result` (seq 21)
payloads, `workspace-root/change`, and the absence of `model/selection`; it is
the evidence for the `dsh-turn.mjs` tool mapping covered by
`dsh-tool-capture.test.mjs`. Unlike the rc.1 fixture (raw stdio `frames` with
prompt/steer slices), this capture stores the 27 `session.event` payloads in
`events` plus the two tool events in `toolEvents`; `normalize-dsh-turn.mjs` is
left for the frame-based rc.1 trace, and the rc.1 fixture is untouched.

## Regenerate the rc.3 tool fixture

Run against a checkout with DSH 0.3.0-rc.3 (default `DSH_BIN`
`/home/bennett/.local/opt/node-v24.22.1-linux-x64/bin/dsh`, override with
`DSH_BIN`):

```sh
cd superagent
node packages/daemon/test/fixtures/capture-dsh-tool-turn.mjs /tmp/ovsa-dsh-tool-turn
node --test packages/daemon/test/dsh-tool-capture.test.mjs
node --test packages/daemon/test/dsh-turn.test.mjs
```

The capture writes raw `tool-trace.json`, `meta.json` and `notes.md` to the
output directory, then writes the sanitized `dsh-0.3.0-rc.3-tool-turn.json`
beside the script. Temp root paths are mapped to `/tmp/ovsa-dsh-capture`, the
generated session id to `00000000-0000-4000-8000-000000000001`, and the
authority is the fixed fake `capture-authority-1`; event payloads are
otherwise as captured. Inspect the fixture diff before accepting it.

A fixture change is a contract change. Bump the file name and the test's
`dshVersion` assertion when the supported DSH version moves; never regenerate
the fixture just to make a failing assertion pass. The live compatibility check
is `npm run check:dsh`, which needs a real DSH and is not part of `npm test`.
