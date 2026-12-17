/**
 * Live practice call 2026-12-17, session 9e56d523-9cfb-4a2f-91a7-ad66b73ad2ed (real adapters, voice-v3.1).
 * Source: handoff/out/practice-call-9e56d523.json (GET /sessions output; gitignored, so the texts are copied here).
 *
 * The history is built with the runtime's own InMemoryTurnStore (DESIGN §7.2, G16): each past turn is the
 * user text plus one assistant message with the committed (heard) text; no tool calls or tool results.
 */
import { extractKnownIdsFromToolResult } from "../../apps/server/src/pipeline/spoken-form.js";
import {
  extractOrderIdsFromUserText,
  mergeKnownOrderIds,
} from "../../apps/server/src/pipeline/order-intent.js";
import { InMemoryTurnStore } from "../../apps/server/src/runtime/turn-store.js";

export const PRACTICE_CALL_SESSION_ID = "9e56d523-9cfb-4a2f-91a7-ad66b73ad2ed" as const;
export const PRACTICE_CALL_TIMEZONE = "Asia/Calcutta" as const;
/** 2026-12-17 21:39 Asia/Calcutta (UTC+05:30). */
export const PRACTICE_CALL_WALL_NOW_MS = Date.UTC(2026, 11, 17, 16, 9, 0);

export interface PracticeCallTurn {
  readonly turnId: number;
  readonly userText: string;
  /** Agent `text` column: the committed text (heard text for an interrupted turn). */
  readonly agentText: string;
  readonly interrupted: boolean;
  /** `ok: true` tool results of the turn (the runtime reads known IDs from them). */
  readonly toolResults: readonly unknown[];
}

const ORDER_1042_RESULT = {
  found: true,
  order_id: "1042",
  status: "in_transit",
  item: "Wireless Headphones",
  carrier: "BlueDart",
  eta: "tomorrow by 6 PM",
} as const;

export const PRACTICE_CALL_TURNS: readonly PracticeCallTurn[] = [
  {
    turnId: 1,
    userText: "Hi. Can you check the status of order 1042?",
    agentText:
      "Good news! Your wireless headphones are in transit with BlueDart and should arrive tomorrow by 6 PM.",
    interrupted: false,
    toolResults: [ORDER_1042_RESULT],
  },
  {
    turnId: 2,
    userText: "What carrier is it handling it?",
    agentText: "I can't answer that without checking the order again, so let me pull up...",
    interrupted: true,
    toolResults: [ORDER_1042_RESULT],
  },
  {
    turnId: 3,
    userText: "I'm asking you which carrier is handling it.",
    agentText: "BlueDart is handling it. It should arrive tomorrow by 6 PM.",
    interrupted: false,
    toolResults: [ORDER_1042_RESULT],
  },
  {
    turnId: 4,
    userText: "What time is it right now?",
    agentText: "It's 9:39 PM on Thursday, December 17, 2026.",
    interrupted: false,
    toolResults: [],
  },
  {
    turnId: 5,
    userText: "Can you explain how order tracking works step by step?",
    agentText: "I can't explain that step by step...",
    interrupted: true,
    toolResults: [],
  },
  {
    turnId: 6,
    userText: "Actually, wait. Check order 1098 instead.",
    agentText: "I couldn't find order 1098. Could you double-check the order number for me?",
    interrupted: false,
    toolResults: [
      { found: false, order_id: "1098", status: "not_found", message: "Order 1098 was not found." },
    ],
  },
  {
    turnId: 7,
    userText: "Wait. Wait. Actually, wait. Check order 1089 instead.",
    agentText: "Good news! Your USB-C Charger was delivered yesterday afternoon by Delhivery.",
    interrupted: false,
    toolResults: [
      {
        found: true,
        order_id: "1089",
        status: "delivered",
        item: "USB-C Charger",
        carrier: "Delhivery",
        delivered_on: "yesterday afternoon",
      },
    ],
  },
  {
    turnId: 8,
    userText: "And when will my 1st order arrive?",
    agentText: "I need to check order 1042 again to give you the latest arrival time.",
    interrupted: false,
    toolResults: [],
  },
  {
    turnId: 9,
    userText: "And did you check?",
    agentText: "No, I haven't checked it yet. Let me do that right now.",
    interrupted: false,
    toolResults: [],
  },
  {
    turnId: 10,
    userText: "It doesn't seem like you're checking it.",
    agentText: "You're right, I apologize. I'm checking order 1042 now.",
    interrupted: false,
    toolResults: [],
  },
];

export interface PracticeCallHistoryMessage {
  readonly role: "user" | "assistant";
  readonly content: string;
}

export interface PracticeCallProbeContext {
  /** The turn whose user text is the probe. */
  readonly probeTurnId: number;
  readonly userText: string;
  /** Past turns, as `TurnStore.getLlmHistory()` returns them. */
  readonly history: readonly PracticeCallHistoryMessage[];
  /** `knownOrderIds` at `start_llm` of the probe turn (user IDs are recorded at `upsert_user_turn`). */
  readonly knownOrderIds: readonly string[];
}

function getTurn(turnId: number): PracticeCallTurn {
  const turn = PRACTICE_CALL_TURNS.find((t) => t.turnId === turnId);
  if (!turn) {
    throw new Error(`Practice call has no turn ${turnId}`);
  }
  return turn;
}

/** T5: replaces the committed assistant text of one past turn (the tool results stay the same). */
export interface PracticeCallAssistantTextOverride {
  readonly turnId: number;
  readonly text: string;
}

export interface PracticeCallProbeContextOptions {
  readonly assistantTextOverride?: PracticeCallAssistantTextOverride;
}

/**
 * Replays turns `1..probeTurnId-1` through the runtime turn store and the runtime known-ID rules,
 * then returns the LLM context for the user text of `probeTurnId` (or `userTextOverride`).
 * `options.assistantTextOverride` replaces the assistant text of one replayed turn.
 */
export function buildPracticeCallProbeContext(
  probeTurnId: number,
  userTextOverride?: string,
  options: PracticeCallProbeContextOptions = {},
): PracticeCallProbeContext {
  const probeTurn = getTurn(probeTurnId);
  const userText = userTextOverride ?? probeTurn.userText;
  const override = options.assistantTextOverride;
  if (override !== undefined) {
    getTurn(override.turnId);
    if (override.turnId >= probeTurnId) {
      throw new Error(
        `assistantTextOverride turn ${override.turnId} is not before probe turn ${probeTurnId}`,
      );
    }
  }
  const store = new InMemoryTurnStore();
  let knownOrderIds: string[] = [];
  let clock = 0;

  for (const turn of PRACTICE_CALL_TURNS) {
    if (turn.turnId >= probeTurnId) {
      break;
    }
    knownOrderIds = mergeKnownOrderIds(knownOrderIds, extractOrderIdsFromUserText(turn.userText));
    store.upsertUserTurn(turn.turnId, turn.userText, (clock += 1));
    for (const result of turn.toolResults) {
      knownOrderIds = mergeKnownOrderIds(knownOrderIds, extractKnownIdsFromToolResult(result));
    }
    const agentText = override?.turnId === turn.turnId ? override.text : turn.agentText;
    store.commitAgentTurn({
      turnId: turn.turnId,
      text: agentText,
      ackText: "",
      replyText: agentText,
      playedMs: 0,
      interrupted: turn.interrupted,
      heardEstimated: false,
      createdAt: (clock += 1),
    });
  }
  knownOrderIds = mergeKnownOrderIds(knownOrderIds, extractOrderIdsFromUserText(userText));

  const history = store.getLlmHistory().map((msg): PracticeCallHistoryMessage => {
    if ((msg.role !== "user" && msg.role !== "assistant") || typeof msg.content !== "string") {
      throw new Error(`Unexpected history message role=${msg.role}`);
    }
    return { role: msg.role, content: msg.content };
  });

  return { probeTurnId, userText, history, knownOrderIds };
}
