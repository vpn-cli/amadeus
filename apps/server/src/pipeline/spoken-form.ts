export interface SpokenSpan {
  readonly captionStart: number;
  readonly captionEnd: number;
  readonly spokenStart: number;
  readonly spokenEnd: number;
  readonly isId: boolean;
}

export interface SpokenFormResult {
  readonly caption: string;
  readonly spoken: string;
  readonly spans: readonly SpokenSpan[];
}

interface CaptionIdMatch {
  readonly start: number;
  readonly end: number;
}

const WORD_CHAR_RE = /[A-Za-z0-9_]/;
const WHITESPACE_RE = /\s/;
const ORDER_PREFIX_RE = /\border\s+#?(\d+)\b/gi;
const HASH_ID_RE = /#(\d+)\b/g;

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Formats an ID token for TTS clarity per DESIGN.md §7.1 (G17):
 * - <= 4 chars: space-separated ("1042" -> "1 0 4 2")
 * - > 4 chars: groups of 3 from the left separated by ", " ("451289" -> "4 5 1, 2 8 9")
 */
export function formatIdForSpeech(id: string): string {
  const chars = Array.from(id);
  if (chars.length <= 4) {
    return chars.join(" ");
  }
  const groups: string[] = [];
  for (let i = 0; i < chars.length; i += 3) {
    groups.push(chars.slice(i, i + 3).join(" "));
  }
  return groups.join(", ");
}

function isWholeTokenBoundary(
  text: string,
  start: number,
  end: number,
): boolean {
  const prev = start > 0 ? text.charAt(start - 1) : "";
  const next = end < text.length ? text.charAt(end) : "";
  if (prev !== "" && WORD_CHAR_RE.test(prev)) {
    return false;
  }
  if (next !== "" && WORD_CHAR_RE.test(next)) {
    return false;
  }
  return true;
}

function collectIdMatches(
  caption: string,
  knownIds: readonly string[],
): CaptionIdMatch[] {
  const candidates: CaptionIdMatch[] = [];

  const uniqueIds = Array.from(
    new Set(knownIds.map((id) => id.trim()).filter((id) => id.length > 0)),
  ).sort((a, b) => b.length - a.length);

  for (const id of uniqueIds) {
    const re = new RegExp(escapeRegExp(id), "g");
    for (const match of caption.matchAll(re)) {
      const start = match.index ?? -1;
      if (start < 0) {
        continue;
      }
      const end = start + id.length;
      if (isWholeTokenBoundary(caption, start, end)) {
        candidates.push({ start, end });
      }
    }
  }

  for (const match of caption.matchAll(ORDER_PREFIX_RE)) {
    const fullIndex = match.index ?? -1;
    const digits = match[1];
    if (fullIndex >= 0 && digits) {
      const fullText = match[0];
      const offsetInFull = fullText.lastIndexOf(digits);
      if (offsetInFull >= 0) {
        candidates.push({
          start: fullIndex + offsetInFull,
          end: fullIndex + offsetInFull + digits.length,
        });
      }
    }
  }

  for (const match of caption.matchAll(HASH_ID_RE)) {
    const fullIndex = match.index ?? -1;
    const digits = match[1];
    if (fullIndex >= 0 && digits) {
      candidates.push({
        start: fullIndex + 1,
        end: fullIndex + 1 + digits.length,
      });
    }
  }

  candidates.sort((a, b) => a.start - b.start || b.end - a.end);

  const nonOverlapping: CaptionIdMatch[] = [];
  let cursor = 0;
  for (const candidate of candidates) {
    if (candidate.start < cursor) {
      continue;
    }
    nonOverlapping.push(candidate);
    cursor = candidate.end;
  }
  return nonOverlapping;
}

/**
 * Normalizes known IDs and `'order' / '#' + digits` tokens to spoken form
 * while maintaining a reversible caption <-> spoken span map (DESIGN.md G17).
 */
export function toSpokenForm(
  caption: string,
  knownIds: readonly string[] = [],
): SpokenFormResult {
  const matches = collectIdMatches(caption, knownIds);
  if (matches.length === 0) {
    return {
      caption,
      spoken: caption,
      spans:
        caption.length === 0
          ? []
          : [
              {
                captionStart: 0,
                captionEnd: caption.length,
                spokenStart: 0,
                spokenEnd: caption.length,
                isId: false,
              },
            ],
    };
  }

  const spans: SpokenSpan[] = [];
  let spoken = "";
  let capCursor = 0;

  for (const match of matches) {
    if (match.start > capCursor) {
      const literal = caption.slice(capCursor, match.start);
      const spokenStart = spoken.length;
      spoken += literal;
      spans.push({
        captionStart: capCursor,
        captionEnd: match.start,
        spokenStart,
        spokenEnd: spoken.length,
        isId: false,
      });
    }

    const rawId = caption.slice(match.start, match.end);
    const spokenId = formatIdForSpeech(rawId);
    const idSpokenStart = spoken.length;
    spoken += spokenId;
    spans.push({
      captionStart: match.start,
      captionEnd: match.end,
      spokenStart: idSpokenStart,
      spokenEnd: spoken.length,
      isId: true,
    });
    capCursor = match.end;
  }

  if (capCursor < caption.length) {
    const tail = caption.slice(capCursor);
    const tailSpokenStart = spoken.length;
    spoken += tail;
    spans.push({
      captionStart: capCursor,
      captionEnd: caption.length,
      spokenStart: tailSpokenStart,
      spokenEnd: spoken.length,
      isId: false,
    });
  }

  return { caption, spoken, spans };
}

/**
 * Computes the end index in `text` after cutting `charCount` chars down to a
 * word boundary (empty string length 0 if cut occurs within the first word).
 */
export function cutEndToWordBoundary(text: string, charCount: number): number {
  if (charCount <= 0) {
    return 0;
  }
  if (charCount >= text.length) {
    return text.length;
  }

  const rawPrefix = text.slice(0, charCount);
  const nextChar = text.charAt(charCount);

  if (WHITESPACE_RE.test(nextChar)) {
    return rawPrefix.trimEnd().length;
  }

  const trimmed = rawPrefix.trimEnd();
  if (trimmed.length < rawPrefix.length) {
    return trimmed.length;
  }

  let lastWs = -1;
  for (let i = rawPrefix.length - 1; i >= 0; i -= 1) {
    if (WHITESPACE_RE.test(rawPrefix.charAt(i))) {
      lastWs = i;
      break;
    }
  }
  if (lastWs < 0) {
    return 0;
  }
  return rawPrefix.slice(0, lastWs).trimEnd().length;
}

/**
 * Cuts at a word boundary in `result.spoken`, moves cuts landing inside an ID
 * span to before that ID (DESIGN.md §7.2 G17), and maps the offset back to
 * `result.caption`.
 */
export function cutSpokenToCaption(
  result: SpokenFormResult,
  spokenCutChars: number,
): string {
  if (spokenCutChars <= 0 || result.spoken.length === 0) {
    return "";
  }
  if (spokenCutChars >= result.spoken.length) {
    return result.caption;
  }

  let spokenEnd = cutEndToWordBoundary(result.spoken, spokenCutChars);
  if (spokenEnd <= 0) {
    return "";
  }

  for (const span of result.spans) {
    if (
      span.isId &&
      spokenEnd > span.spokenStart &&
      spokenEnd < span.spokenEnd
    ) {
      spokenEnd = cutEndToWordBoundary(result.spoken, span.spokenStart);
      break;
    }
  }

  if (spokenEnd <= 0) {
    return "";
  }

  let captionEnd = 0;
  for (const span of result.spans) {
    if (spokenEnd <= span.spokenStart) {
      break;
    }
    if (spokenEnd >= span.spokenEnd) {
      captionEnd = span.captionEnd;
      continue;
    }
    // Literal span partially covered (ID spans are excluded above).
    captionEnd = span.captionStart + (spokenEnd - span.spokenStart);
    break;
  }

  return result.caption.slice(0, captionEnd);
}

/**
 * Extracts likely ID strings (`order_id`, `id`, `*Id`, `*_id`) from a tool
 * execution result for G17 spoken-form normalization on follow-up replies.
 */
export function extractKnownIdsFromToolResult(value: unknown): string[] {
  const out = new Set<string>();
  const seen = new Set<unknown>();

  const visit = (node: unknown): void => {
    if (node === null || typeof node !== "object") {
      return;
    }
    if (seen.has(node)) {
      return;
    }
    seen.add(node);

    if (Array.isArray(node)) {
      for (const item of node) {
        visit(item);
      }
      return;
    }

    for (const [key, val] of Object.entries(node)) {
      if (
        (typeof val === "string" || typeof val === "number") &&
        (key === "id" ||
          key === "order_id" ||
          key.endsWith("_id") ||
          key.endsWith("Id"))
      ) {
        const s = String(val).trim();
        if (s.length >= 2) {
          out.add(s);
        }
      } else if (typeof val === "object" && val !== null) {
        visit(val);
      }
    }
  };

  visit(value);
  return Array.from(out);
}
