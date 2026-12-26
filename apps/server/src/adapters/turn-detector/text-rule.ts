import { scoreTurnText } from "../../pipeline/turn-text-rule.js";
import type {
  TurnDetectorAdapter,
  TurnDetectorCapabilities,
  TurnDetectorInput,
  TurnDetectorSession,
} from "../types.js";
import { turnDetectorAbortError, turnDetectorError } from "./errors.js";

/**
 * Turn detector of the text rule (roadmap Phase 3). The score is the score of
 * `scoreTurnText` for the transcript of the input. It reads no audio, and it
 * uses no model and no network. See docs/turn-policy.md.
 *
 * The runtime calls this adapter when TURN_DETECTOR selects a detector. Else the
 * server uses the fixed wait.
 */
export class TextRuleTurnDetectorAdapter implements TurnDetectorAdapter {
  readonly name = "text-rule";
  readonly capabilities: TurnDetectorCapabilities = { audio: false };

  async open(): Promise<TextRuleTurnDetectorSession> {
    return new TextRuleTurnDetectorSession();
  }
}

export class TextRuleTurnDetectorSession implements TurnDetectorSession {
  #closed = false;

  /** The text rule keeps no state for a turn. */
  startTurn(turnId: number): void {
    void turnId;
  }

  async score(input: TurnDetectorInput, signal: AbortSignal): Promise<number | null> {
    if (signal.aborted) {
      throw turnDetectorAbortError(signal);
    }
    if (this.#closed) {
      throw turnDetectorError("Text-rule turn detector session is closed");
    }
    try {
      return scoreTurnText(input.transcript).score;
    } catch (err) {
      throw turnDetectorError(
        `Text-rule turn detector failed: ${err instanceof Error ? err.message : String(err)}`,
        err,
      );
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
  }
}
