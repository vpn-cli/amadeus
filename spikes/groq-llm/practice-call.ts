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

export interface PracticeCallTextMessage {
  readonly role: "user" | "assistant";
  readonly content: string;
}

/** T7 (candidate E): the assistant message with the tool calls of a turn (shape of reverted 464305e). */
export interface PracticeCallToolCallMessage {
  readonly role: "assistant";
  readonly content: null;
  readonly tool_calls: ReadonlyArray<{
    readonly id: string;
    readonly type: "function";
    readonly function: { readonly name: string; readonly arguments: string };
  }>;
}

/** T7 (candidate E): one tool result message. */
export interface PracticeCallToolResultMessage {
  readonly role: "tool";
  readonly tool_call_id: string;
  readonly content: string;
}

export type PracticeCallHistoryMessage =
  | PracticeCallTextMessage
  | PracticeCallToolCallMessage
  | PracticeCallToolResultMessage;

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
  /**
   * T7 (candidate E): for each replayed turn with get_order_status results, insert before the
   * turn's assistant text one assistant message with tool_calls and one tool message per result.
   */
  readonly includeToolMessages?: boolean;
}

/** T7: the tool_call id of result `index` of a turn (the transcript does not record call IDs). */
export function practiceCallToolCallId(turnId: number, index: number): string {
  return `call_t${turnId}_${index}`;
}

function readResultOrderId(result: unknown): string {
  const id = (result as { order_id?: unknown } | null)?.order_id;
  if (typeof id !== "string") {
    throw new Error("Practice-call tool result has no string order_id");
  }
  return id;
}

/**
 * T7: the tool messages of one turn. The order_id argument is the `order_id` of the recorded
 * result; it equals the recorded `args.order_id` of call 9e56d523 (checked in the tests).
 */
export function buildPracticeCallToolMessages(
  turn: PracticeCallTurn,
): readonly PracticeCallHistoryMessage[] {
  if (turn.toolResults.length === 0) {
    return [];
  }
  return [
    {
      role: "assistant",
      content: null,
      tool_calls: turn.toolResults.map((result, i) => ({
        id: practiceCallToolCallId(turn.turnId, i),
        type: "function" as const,
        function: {
          name: "get_order_status",
          arguments: JSON.stringify({ order_id: readResultOrderId(result) }),
        },
      })),
    },
    ...turn.toolResults.map(
      (result, i): PracticeCallToolResultMessage => ({
        role: "tool",
        tool_call_id: practiceCallToolCallId(turn.turnId, i),
        content: JSON.stringify(result),
      }),
    ),
  ];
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
      // Not `turn.interrupted`: the measured requests of 2026-12-17 had the heard text of each
      // interrupted reply as an assistant message. Since rule G35, the store removes the cut words
      // of an interrupted reply from the LLM history.
      interrupted: false,
      heardEstimated: false,
      createdAt: (clock += 1),
    });
  }
  knownOrderIds = mergeKnownOrderIds(knownOrderIds, extractOrderIdsFromUserText(userText));

  const textHistory = store.getLlmHistory().map((msg): PracticeCallTextMessage => {
    if ((msg.role !== "user" && msg.role !== "assistant") || typeof msg.content !== "string") {
      throw new Error(`Unexpected history message role=${msg.role}`);
    }
    return { role: msg.role, content: msg.content };
  });

  const history = options.includeToolMessages
    ? insertToolMessages(
        textHistory,
        PRACTICE_CALL_TURNS.filter((t) => t.turnId < probeTurnId),
      )
    : textHistory;

  return { probeTurnId, userText, history, knownOrderIds };
}

/**
 * T7: walks the runtime text history (user, then assistant, for each kept turn) and inserts the
 * tool messages of each turn between its user text and its assistant text. A turn that the
 * runtime left out of the history (token cap) gets no tool messages.
 */
function insertToolMessages(
  textHistory: readonly PracticeCallTextMessage[],
  replayedTurns: readonly PracticeCallTurn[],
): PracticeCallHistoryMessage[] {
  const out: PracticeCallHistoryMessage[] = [];
  let turnIdx = 0;
  for (let i = 0; i < textHistory.length; i += 1) {
    const msg = textHistory[i]!;
    out.push(msg);
    if (msg.role !== "user") {
      continue;
    }
    while (turnIdx < replayedTurns.length && replayedTurns[turnIdx]!.userText !== msg.content) {
      turnIdx += 1;
    }
    const turn = replayedTurns[turnIdx];
    if (turn === undefined) {
      throw new Error(`No replayed turn for history user text ${JSON.stringify(msg.content)}`);
    }
    turnIdx += 1;
    if (textHistory[i + 1]?.role === "assistant") {
      out.push(...buildPracticeCallToolMessages(turn));
    }
  }
  return out;
}
