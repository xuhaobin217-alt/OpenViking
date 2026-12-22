#!/usr/bin/env bash
# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
#
# Export the pinned v1 comparison tree (origin/feat/vika @ 78d4fef319) into a
# /tmp directory, without touching the product tree. Verifies that the wire /
# daemon files are byte-identical to cf67c9ada and that the real v1 manager can
# be imported from the export.
#
#   bash superagent/benchmark/dsh-phase1/prepare-v1-tree.sh [OUT_DIR]
#
# Defaults: OUT_DIR=/tmp/ovsa-phase1-v1, V1_COMMIT=78d4fef319,
#           V1_WIRE_BASE=cf67c9ada, REPO=<git toplevel of this checkout>.

set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(git -C "$HERE" rev-parse --show-toplevel)"
V1_COMMIT="${V1_COMMIT:-78d4fef319}"
V1_WIRE_BASE="${V1_WIRE_BASE:-cf67c9ada}"
OUT="${1:-/tmp/ovsa-phase1-v1}"

echo "[prepare-v1-tree] repo=$REPO commit=$V1_COMMIT out=$OUT"
if ! git -C "$REPO" cat-file -e "${V1_COMMIT}^{commit}" 2>/dev/null; then
  echo "[prepare-v1-tree] commit $V1_COMMIT is not present in $REPO" >&2
  exit 1
fi

rm -rf "$OUT"
mkdir -p "$OUT"
git -C "$REPO" archive "$V1_COMMIT" \
  superagent/managed-dsh.cjs \
  superagent/dsh-versions.json \
  superagent/packages/daemon \
  | tar -x -C "$OUT"

# v1's chain only uses Node builtins + relative imports; the node_modules
# symlink keeps transitive packages (e.g. @larksuite/cli, yaml) resolvable.
ln -sfn "$REPO/superagent/node_modules" "$OUT/superagent/node_modules"

WIRE_PATHS=(
  superagent/packages/daemon/src/dsh-host
  superagent/packages/daemon/src/dsh-bridge
  superagent/packages/daemon/src/runtime/drivers/dsh.mjs
  superagent/packages/daemon/src/runtime/jsonrpc-peer.mjs
  superagent/packages/daemon/src/runtime/engine.mjs
  superagent/packages/daemon/src/worker-executor.mjs
  superagent/packages/daemon/src/dsh-worker.mjs
  superagent/packages/daemon/src/dsh-runtime.mjs
  superagent/managed-dsh.cjs
)
DIFF_OUT="$(git -C "$REPO" diff --stat "${V1_WIRE_BASE}..${V1_COMMIT}" -- "${WIRE_PATHS[@]}")"
if [ -n "$DIFF_OUT" ]; then
  echo "[prepare-v1-tree] wire/daemon files differ between $V1_WIRE_BASE and $V1_COMMIT:" >&2
  echo "$DIFF_OUT" >&2
  exit 1
fi
echo "[prepare-v1-tree] wire/daemon diff vs $V1_WIRE_BASE is empty"

node --input-type=module - "$OUT" <<'NODE'
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const out = process.argv[2];
const managerPath = path.join(out, 'superagent/packages/daemon/src/dsh-host/manager.mjs');
const mod = await import(pathToFileURL(managerPath).href);
if (typeof mod.dshHost !== 'function' || typeof mod.closeDshHost !== 'function') {
  throw new Error('v1 manager import did not expose dshHost/closeDshHost');
}
const meta = {
  commit: process.env.V1_COMMIT || '78d4fef319',
  wireSameAs: process.env.V1_WIRE_BASE || 'cf67c9ada',
  diffCommand: `git diff --stat ${process.env.V1_WIRE_BASE || 'cf67c9ada'}..${process.env.V1_COMMIT || '78d4fef319'} -- <wire paths>`,
  diffEmpty: true,
  managerImportable: true,
  exportedAt: new Date().toISOString(),
  node: process.version,
};
fs.writeFileSync(path.join(out, 'PHASE1_V1_TREE.json'), `${JSON.stringify(meta, null, 2)}\n`);
console.log(`[prepare-v1-tree] manager import ok; wrote ${path.join(out, 'PHASE1_V1_TREE.json')}`);
NODE

# The fake host --version must answer the probe the v1 driver runs before start.
FAKE="$(cd "$HERE" && pwd)/fakes/fake-dsh-host-v1.mjs"
VERSION_OUT="$(node "$FAKE" --version)"
if [ "$VERSION_OUT" != "0.3.0-rc.4" ]; then
  echo "[prepare-v1-tree] unexpected fake --version: $VERSION_OUT" >&2
  exit 1
fi
echo "[prepare-v1-tree] fake --version=$VERSION_OUT"
echo "[prepare-v1-tree] done: $OUT"
