const ABBREVIATIONS = new Set([
  "mr.",
  "mrs.",
  "ms.",
  "dr.",
  "prof.",
  "sr.",
  "jr.",
  "st.",
  "vs.",
  "etc.",
  "e.g.",
  "i.e.",
  "no.",
  "fig.",
  "inc.",
  "ltd.",
  "approx.",
  "est.",
]);

const SENTENCE_TERMINATORS = new Set([".", "?", "!"]);
const CLOSING_PUNCT = new Set(['"', "'", "”", "’", ")", "]", "}"]);
const WHITESPACE_RE = /\s/;
const DIGIT_RE = /\d/;
const MULTI_INITIAL_ABBR_RE = /(?:[a-zA-Z]\.){2,}$/;

/**
 * Strips basic Markdown markers from speakable text without touching digits,
 * abbreviations, or sentence punctuation. Pure string transform.
 */
export function stripMarkdownForSpeech(text: string): string {
  return text
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/(^|\s)\*([^*\n]+)\*(?=$|\s|[.,!?;:])/g, "$1$2")
    .replace(/(^|\s)_([^_\n]+)_(?=$|\s|[.,!?;:])/g, "$1$2")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Pure streaming sentence splitter (DESIGN.md I12: sentence boundaries only).
 * Emits a sentence once the character after `.` / `?` / `!` (plus immediate
 * closing quotes or brackets) is whitespace, or upon `flush()`.
 */
export class SentenceSplitter {
  #buffer = "";
  #scanIndex = 0;

  /** The buffer text that is not yet a returned sentence (G29). */
  get pendingText(): string {
    return this.#buffer;
  }

  push(delta: string): string[] {
    if (delta.length === 0) {
      return [];
    }
    this.#buffer += delta;
    return this.extractCompletedSentences();
  }

  flush(): string[] {
    const sentences = this.extractCompletedSentences();
    const rest = stripMarkdownForSpeech(this.#buffer);
    this.#buffer = "";
    this.#scanIndex = 0;
    if (rest.length > 0) {
      sentences.push(rest);
    }
    return sentences;
  }

  reset(): void {
    this.#buffer = "";
    this.#scanIndex = 0;
  }

  private extractCompletedSentences(): string[] {
    const out: string[] = [];

    while (this.#scanIndex < this.#buffer.length) {
      const ch = this.#buffer[this.#scanIndex];
      if (ch === undefined || !SENTENCE_TERMINATORS.has(ch)) {
        this.#scanIndex += 1;
        continue;
      }

      if (ch === ".") {
        const prevChar =
          this.#scanIndex > 0 ? this.#buffer[this.#scanIndex - 1] : undefined;
        const nextChar = this.#buffer[this.#scanIndex + 1];
        if (nextChar === undefined) {
          break;
        }
        // Ellipsis (".." / "...") is non-terminating.
        if (prevChar === "." || nextChar === ".") {
          while (
            this.#scanIndex < this.#buffer.length &&
            this.#buffer[this.#scanIndex] === "."
          ) {
            this.#scanIndex += 1;
          }
          continue;
        }
        // Decimals (e.g. "1.5") are non-terminating.
        if (
          prevChar !== undefined &&
          DIGIT_RE.test(prevChar) &&
          DIGIT_RE.test(nextChar)
        ) {
          this.#scanIndex += 1;
          continue;
        }
      }

      let endAfterClosers = this.#scanIndex + 1;
      while (
        endAfterClosers < this.#buffer.length &&
        CLOSING_PUNCT.has(this.#buffer[endAfterClosers] ?? "")
      ) {
        endAfterClosers += 1;
      }

      if (endAfterClosers >= this.#buffer.length) {
        break;
      }

      const followingChar = this.#buffer[endAfterClosers] ?? "";
      if (!WHITESPACE_RE.test(followingChar)) {
        this.#scanIndex = endAfterClosers;
        continue;
      }

      if (ch === "." && this.isAbbreviationAt(this.#scanIndex)) {
        this.#scanIndex = endAfterClosers;
        continue;
      }

      const sentence = stripMarkdownForSpeech(
        this.#buffer.slice(0, endAfterClosers),
      );
      if (sentence.length > 0) {
        out.push(sentence);
      }

      let nextStart = endAfterClosers;
      while (
        nextStart < this.#buffer.length &&
        WHITESPACE_RE.test(this.#buffer[nextStart] ?? "")
      ) {
        nextStart += 1;
      }
      this.#buffer = this.#buffer.slice(nextStart);
      this.#scanIndex = 0;
    }

    return out;
  }

  private isAbbreviationAt(dotIndex: number): boolean {
    let tokenStart = dotIndex;
    while (
      tokenStart > 0 &&
      !WHITESPACE_RE.test(this.#buffer[tokenStart - 1] ?? "")
    ) {
      tokenStart -= 1;
    }
    const rawToken = this.#buffer
      .slice(tokenStart, dotIndex + 1)
      .replace(/^[\s("'“‘[]+/, "");
    const lowerToken = rawToken.toLowerCase();
    if (ABBREVIATIONS.has(lowerToken)) {
      return true;
    }
    return MULTI_INITIAL_ABBR_RE.test(rawToken);
  }
}
