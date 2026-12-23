// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The JSON helper lives with the self-contained DSH sessions plugin; the
// daemon re-exports it so both transports still parse with one implementation.
export { parseUniqueJson } from './dsh-plugin/json.mjs';
