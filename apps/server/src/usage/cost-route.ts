import type { FastifyBaseLogger, FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { REFUSALS, refusalBody } from "../abuse/refusal.js";
import type { TurnRepository } from "../db/repo.js";
import type { UnknownCostReason } from "./cost.js";
import { loadPriceTable, type PriceTable } from "./price-table.js";
import { buildCallCostReport, type CallCostReport } from "./report.js";
import type { UsageStage } from "./types.js";

/**
 * The read-only route GET /sessions/:id/cost. It gives the cost of a saved call from
 * the stored usage rows and the price table. It computes no price itself: it uses
 * buildCallCostReport and computeCallCost.
 */

/** One line of the 200 body: the usage and the cost of one stage, adapter and model. */
export interface CallCostResponseLine {
  readonly stage: UsageStage;
  readonly adapter: string;
  readonly model: string;
  readonly cost_usd: number | null;
  readonly unknown_reason: UnknownCostReason | null;
  readonly stt_audio_ms: number;
  readonly llm_prompt_tokens: number;
  readonly llm_completion_tokens: number;
  readonly llm_requests: number;
  /** The LLM requests that ended with no usage report. If it is above 0, cost_usd can be too low. */
  readonly llm_requests_without_usage: number;
  readonly tts_chars: number;
}

/** The 200 body of GET /sessions/:id/cost. */
export interface CallCostResponse {
  readonly session_id: string;
  readonly currency: PriceTable["currency"];
  readonly total_usd: number | null;
  readonly usd_per_minute: number | null;
  readonly call_duration_ms: number | null;
  readonly lines: readonly CallCostResponseLine[];
}

/** The 503 body when the price table did not load at the start. */
export const COST_UNAVAILABLE_BODY = {
  error: "cost_unavailable",
  message: "The price table is not available",
} as const;

/**
 * Gives the 200 body of a cost report. Pure. The lines keep the sequence of report.cost.lines.
 */
export function toCallCostResponse(
  report: CallCostReport,
  currency: PriceTable["currency"],
): CallCostResponse {
  return {
    session_id: report.sessionId,
    currency,
    total_usd: report.cost.totalUsd,
    usd_per_minute: report.cost.usdPerMinute,
    call_duration_ms: report.cost.callDurationMs,
    lines: report.cost.lines.map((line) => ({
      stage: line.stage,
      adapter: line.adapter,
      model: line.model,
      cost_usd: line.costUsd,
      unknown_reason: line.unknownReason,
      stt_audio_ms: line.sttAudioMs,
      llm_prompt_tokens: line.llmPromptTokens,
      llm_completion_tokens: line.llmCompletionTokens,
      llm_requests: line.llmRequests,
      llm_requests_without_usage: line.llmRequestsWithoutUsage,
      tts_chars: line.ttsChars,
    })),
  };
}

/**
 * Reads the price table for the app. If the file cannot load, it logs one error
 * line "price_table_unavailable" and gives null. The server then starts with no cost route data.
 */
export function loadPriceTableForApp(
  filePath: string,
  log: Pick<FastifyBaseLogger, "error">,
): PriceTable | null {
  try {
    return loadPriceTable(filePath);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    log.error({ path: filePath, reason }, "price_table_unavailable");
    return null;
  }
}

export interface CallCostRouteOptions {
  readonly repo: Pick<TurnRepository, "getSession" | "getTurnUsage">;
  /** The table that buildApp loaded at the start, or null if it did not load. */
  readonly priceTable: PriceTable | null;
  readonly isTokenValid: (sessionId: string, token: unknown) => boolean;
}

const CostParamsSchema = z.object({
  id: z.string().uuid(),
});

function sendBadId(reply: FastifyReply): FastifyReply {
  return reply.code(400).send({
    error: "bad_request",
    message: "Malformed session id",
  });
}

/** Sends the 401 of a session token that is absent or not valid. The body is the same for each cause. */
function sendInvalidToken(reply: FastifyReply): FastifyReply {
  const refusal = REFUSALS.invalid_session_token;
  return reply.code(refusal.status).send(refusalBody(refusal));
}

/**
 * Registers GET /sessions/:id/cost. The checks come in this sequence: the form of the ID (400),
 * the token (401), the price table (503) and the session (404). No database read comes before
 * the session check. The route writes no log line.
 */
export function registerCallCostRoute(
  app: FastifyInstance,
  options: CallCostRouteOptions,
): void {
  const { repo, priceTable, isTokenValid } = options;
  app.get<{ Params: { id: string }; Querystring: { token?: unknown } }>(
    "/sessions/:id/cost",
    async (request, reply) => {
      const parsed = CostParamsSchema.safeParse(request.params);
      if (!parsed.success) {
        return sendBadId(reply);
      }
      // The token check comes before each database read, so a 401 does not show if the session exists.
      if (!isTokenValid(parsed.data.id, request.query.token)) {
        return sendInvalidToken(reply);
      }
      if (priceTable === null) {
        return reply.code(503).send(COST_UNAVAILABLE_BODY);
      }
      const report = buildCallCostReport(repo, parsed.data.id, priceTable);
      if (report === null) {
        return reply.code(404).send({
          error: "not_found",
          message: "Session not found",
        });
      }
      return reply.code(200).send(toCallCostResponse(report, priceTable.currency));
    },
  );
}
