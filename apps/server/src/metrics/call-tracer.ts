import {
  ROOT_CONTEXT,
  SpanStatusCode,
  trace,
  type Attributes,
  type Context,
  type HrTime,
  type Span,
  type Tracer,
} from "@opentelemetry/api";
import type { Clock } from "../runtime/clock.js";
import type { StoredError, StoredTurnMetrics } from "../runtime/turn-store.js";
import type {
  CallEndReason,
  CallTraceSink,
  TraceToolCall,
} from "./tracing-turn-store.js";
import {
  buildTurnSpanPlan,
  epochMsToHrTime,
  type SpanSpec,
  type ToolCallMark,
} from "./turn-spans.js";
import type { TurnMarks } from "./turn-timer.js";

const ERROR_END_REASONS: ReadonlySet<CallEndReason> = new Set([
  "internal_error",
  "protocol_error",
]);

export interface OtelCallTracerOptions {
  readonly tracer: Tracer;
  readonly sessionId: string;
  readonly clock: Clock;
  readonly onEnd?: (tracer: OtelCallTracer) => void;
}

/**
 * Makes the OpenTelemetry spans of one call: a root `call` span, one `turn` span for each
 * flushed turn, and the stage and `tool_call` spans of the turn. All span times are explicit
 * HrTime tuples from one anchor pair (monotonic, wall) read in the constructor. The parent
 * context is given explicitly; no global provider or context manager is used.
 */
export class OtelCallTracer implements CallTraceSink {
  readonly #tracer: Tracer;
  readonly #sessionId: string;
  readonly #clock: Clock;
  readonly #onEnd: ((tracer: OtelCallTracer) => void) | undefined;
  readonly #anchorMono: number;
  readonly #anchorWall: number;
  readonly #toolCalls = new Map<number, ToolCallMark[]>();
  #callSpan: Span | null = null;
  #callContext: Context | null = null;
  #ended = false;
  #turnCount = 0;

  constructor(options: OtelCallTracerOptions) {
    this.#tracer = options.tracer;
    this.#sessionId = options.sessionId;
    this.#clock = options.clock;
    this.#onEnd = options.onEnd;
    this.#anchorMono = options.clock.now();
    this.#anchorWall = options.clock.wallNow();
  }

  /** Epoch HrTime of a monotonic mark of the session clock. */
  #toHrTime(monoMs: number): HrTime {
    return epochMsToHrTime(this.#anchorWall + (monoMs - this.#anchorMono));
  }

  #startSpan(spec: SpanSpec, parent: Context): Span {
    return this.#tracer.startSpan(
      spec.name,
      {
        startTime: this.#toHrTime(spec.startMs),
        attributes: spec.attributes,
      },
      parent,
    );
  }

  startCall(): void {
    if (this.#callSpan !== null || this.#ended) {
      return;
    }
    const span = this.#tracer.startSpan(
      "call",
      {
        startTime: this.#toHrTime(this.#clock.now()),
        attributes: { "amadeus.session_id": this.#sessionId },
      },
      ROOT_CONTEXT,
    );
    this.#callSpan = span;
    this.#callContext = trace.setSpan(ROOT_CONTEXT, span);
  }

  recordToolCall(call: TraceToolCall): void {
    if (this.#callSpan === null || this.#ended) {
      return;
    }
    const mark: ToolCallMark = {
      callId: call.callId,
      name: call.name,
      ok: call.ok,
      durationMs: call.durationMs,
      endMs: this.#clock.now(),
    };
    const list = this.#toolCalls.get(call.turnId);
    if (list) {
      list.push(mark);
    } else {
      this.#toolCalls.set(call.turnId, [mark]);
    }
  }

  recordTurn(
    metrics: StoredTurnMetrics,
    marks: TurnMarks | undefined,
    options: { readonly excludeFromHistory: boolean },
  ): void {
    if (this.#callContext === null || this.#ended) {
      return;
    }
    const toolCalls = this.#toolCalls.get(metrics.turn_id) ?? [];
    this.#toolCalls.delete(metrics.turn_id);
    const plan = buildTurnSpanPlan({
      metrics,
      marks,
      endAtMs: this.#clock.now(),
      toolCalls,
      excludeFromHistory: options.excludeFromHistory,
    });

    const turnSpan = this.#startSpan(plan.turn, this.#callContext);
    if (plan.isError) {
      turnSpan.setStatus({ code: SpanStatusCode.ERROR, message: metrics.outcome });
    }
    const turnContext = trace.setSpan(this.#callContext, turnSpan);
    for (const stage of plan.stages) {
      this.#startSpan(stage, turnContext).end(this.#toHrTime(stage.endMs));
    }
    turnSpan.end(this.#toHrTime(plan.turn.endMs));
    this.#turnCount += 1;
  }

  recordError(error: StoredError): void {
    if (this.#callSpan === null || this.#ended) {
      return;
    }
    const attributes: Attributes = {
      "amadeus.stage": error.stage,
      "amadeus.code": error.code,
      "amadeus.recoverable": error.recoverable,
    };
    if (error.turnId !== null) {
      attributes["amadeus.turn_id"] = error.turnId;
    }
    this.#callSpan.addEvent("stage_error", attributes, epochMsToHrTime(error.at));
  }

  endCall(reason: CallEndReason): void {
    if (this.#ended) {
      return;
    }
    this.#ended = true;
    const span = this.#callSpan;
    if (span !== null) {
      span.setAttributes({
        "amadeus.end_reason": reason,
        "amadeus.turn_count": this.#turnCount,
      });
      if (ERROR_END_REASONS.has(reason)) {
        span.setStatus({ code: SpanStatusCode.ERROR, message: reason });
      }
      span.end(this.#toHrTime(this.#clock.now()));
    }
    this.#toolCalls.clear();
    this.#onEnd?.(this);
  }
}
