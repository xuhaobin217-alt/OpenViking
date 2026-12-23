// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Inline image sizing lives with the self-contained DSH sessions plugin; the
// daemon re-exports it for its own callers.
export {
  MAX_INLINE_IMAGE_FILE_BYTES, INLINE_IMAGE_LIMITS, INLINE_IMAGE_FALLBACK_BYTES, inlineImageBlocks,
} from './dsh-plugin/inline-images.mjs';
