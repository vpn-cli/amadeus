import { SentenceSplitter } from "./chunker.js";
import { classifyLeadInStart, isShortReaction } from "./pretool-lead-in.js";

export interface G16bToolCallOutcome {
  readonly preToolText: string;
  readonly alreadyReleased: boolean;
}

/**
 * Pure G16b pipeline lookahead (DESIGN.md §3.2):
 * Holds completed sentences until a subsequent non-whitespace content delta
 * or end-of-stream arrives. If a `tool_call` arrives before release, all held
 * and buffered text becomes `preToolText` and never enters the TTS reply path.
 * Rule G29 holds 1 short reaction longer when the next text starts a lead-in sentence.
 */
export class G16bLookahead {
  readonly #splitter = new SentenceSplitter();
  #heldSentences: string[] = [];
  #replyReleased = false;

  get hasReleasedReply(): boolean {
    return this.#replyReleased;
  }

  /**
   * Feeds a streamed content delta and returns sentences cleared for TTS reply.
   */
  pushToken(delta: string): string[] {
    if (delta.length === 0) {
      return [];
    }

    const released: string[] = [];
    if (
      !this.#replyReleased &&
      this.#heldSentences.length > 0 &&
      delta.trim().length > 0 &&
      !this.#holdsReactionBeforeLeadIn(delta)
    ) {
      released.push(...this.#heldSentences);
      this.#heldSentences = [];
      this.#replyReleased = true;
    }

    const completed = this.#splitter.push(delta);
    if (completed.length > 0) {
      if (this.#replyReleased) {
        released.push(...completed);
      } else {
        this.#heldSentences.push(...completed);
      }
    }

    return released;
  }

  /**
   * G29 (amends G16b): true when exactly 1 short reaction is held and the text after it
   * is (or can still become) a pre-tool lead-in sentence. Then the release waits, so the
   * reaction and a complete lead-in sentence are released together by the next content
   * delta or by `finish()`, or both become `preToolText` on a tool call.
   * This never releases text earlier than rule G16b.
   */
  #holdsReactionBeforeLeadIn(delta: string): boolean {
    if (this.#heldSentences.length !== 1) {
      return false;
    }
    const held = this.#heldSentences[0];
    if (held === undefined || !isShortReaction(held)) {
      return false;
    }
    return classifyLeadInStart(this.#splitter.pendingText + delta) !== "reply";
  }

  /**
   * Resolves a `tool_call` arrival: returns buffered `preToolText` if no reply
   * sentence was released yet, or flags `alreadyReleased` for rule A1/A14.
   */
  onToolCall(): G16bToolCallOutcome {
    if (this.#replyReleased) {
      this.#heldSentences = [];
      this.#splitter.reset();
      return { preToolText: "", alreadyReleased: true };
    }

    const tail = this.#splitter.flush();
    const parts = [...this.#heldSentences, ...tail];
    this.#heldSentences = [];
    return {
      preToolText: parts.join(" ").trim(),
      alreadyReleased: false,
    };
  }

  /**
   * Flushes held sentences and any trailing incomplete sentence on `done`.
   */
  finish(): string[] {
    const tail = this.#splitter.flush();
    const out = [...this.#heldSentences, ...tail];
    this.#heldSentences = [];
    if (out.length > 0) {
      this.#replyReleased = true;
    }
    return out;
  }
}
