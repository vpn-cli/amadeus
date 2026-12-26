import type {
  GetSessionResponse,
  TranscriptItem,
  TranscriptToolCall,
  TurnMetricsEvent,
} from "@amadeus/protocol";
import { buildTurnWaterfall, type TurnWaterfall } from "../waterfall/turn-waterfall.js";

/**
 * The pure model of the call inspector: it changes one GET /sessions/:id response
 * into one InspectorTurn for each turn ID. It sends no request.
 */

/** One stored metrics row of GET /sessions/:id (a turn_metrics event without type and interrupted). */
export type StoredTurnMetrics = GetSessionResponse["metrics"][number];

/** One stored error row of GET /sessions/:id. */
export type StoredCallError = GetSessionResponse["errors"][number];

/** The data of one turn on the inspector page. */
export interface InspectorTurn {
  readonly turnId: number;
  readonly user: TranscriptItem | null;
  readonly agent: TranscriptItem | null;
  readonly toolCalls: readonly TranscriptToolCall[];
  readonly metrics: StoredTurnMetrics | null;
  readonly interrupted: boolean;
  readonly waterfall: TurnWaterfall | null;
  readonly errors: readonly StoredCallError[];
}

/** The data of one call on the inspector page. callErrors holds the errors with no turn. */
export interface InspectorCall {
  readonly turns: readonly InspectorTurn[];
  readonly callErrors: readonly StoredCallError[];
}

/** Makes a turn_metrics event from a stored metrics row, so that buildTurnWaterfall can use it. */
export function storedMetricsToEvent(metrics: StoredTurnMetrics, interrupted: boolean): TurnMetricsEvent {
  return { type: "turn_metrics", ...metrics, interrupted };
}

function turnIdsOf(data: GetSessionResponse): number[] {
  const ids = new Set<number>();
  for (const item of data.transcript) {
    ids.add(item.turn_id);
  }
  for (const row of data.metrics) {
    ids.add(row.turn_id);
  }
  for (const error of data.errors) {
    if (error.turn_id !== null) {
      ids.add(error.turn_id);
    }
  }
  return [...ids].sort((a, b) => a - b);
}

function buildTurn(data: GetSessionResponse, turnId: number): InspectorTurn {
  const items = data.transcript.filter((item) => item.turn_id === turnId);
  const user = items.find((item) => item.role === "user") ?? null;
  const agent = items.find((item) => item.role === "agent") ?? null;
  const toolCalls = items.flatMap((item) => item.tool_calls);
  const rows = data.metrics.filter((row) => row.turn_id === turnId);
  const metrics = rows.at(-1) ?? null;
  const interrupted = agent?.interrupted === true || metrics?.outcome === "interrupted";
  const waterfall = metrics === null ? null : buildTurnWaterfall(storedMetricsToEvent(metrics, interrupted));
  const errors = data.errors.filter((error) => error.turn_id === turnId);
  return { turnId, user, agent, toolCalls, metrics, interrupted, waterfall, errors };
}

/**
 * Makes the inspector data of one call.
 * - The turn IDs are the union of the transcript, metrics and error turn IDs, in ascending order.
 * - user and agent are the first transcript items of the turn with that role.
 * - metrics is the last metrics row of the turn. The timeline comes from buildTurnWaterfall.
 */
export function buildInspectorCall(data: GetSessionResponse): InspectorCall {
  return {
    turns: turnIdsOf(data).map((turnId) => buildTurn(data, turnId)),
    callErrors: data.errors.filter((error) => error.turn_id === null),
  };
}
