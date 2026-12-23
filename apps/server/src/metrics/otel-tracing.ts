import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  BatchSpanProcessor,
  ConsoleSpanExporter,
  TracerProvider,
  type SpanExporter,
  type SpanProcessor,
} from "@opentelemetry/sdk-trace";
import { ATTR_SERVICE_NAME } from "@opentelemetry/semantic-conventions";
import type { FastifyBaseLogger } from "fastify";
import type { Clock } from "../runtime/clock.js";
import { OtelCallTracer } from "./call-tracer.js";
import type { TraceConfig } from "./trace-config.js";
import type { CallTraceSink } from "./tracing-turn-store.js";

/**
 * OpenTelemetry trace export (P2 traces). main.ts loads this module with a dynamic import
 * only when OTEL_TRACES_EXPORTER is not `none`. No global provider and no context manager
 * are registered, so other libraries make no spans.
 */

export const TRACER_NAME = "@amadeus/server";

/** Export timeout of the OTLP exporter and the batch processor. */
const EXPORT_TIMEOUT_MS = 3000;

export interface OtelTracing {
  createCallTrace(ctx: {
    readonly sessionId: string;
    readonly clock: Clock;
  }): CallTraceSink;
  /** Ends each open call with `server_shutdown`, then flushes and stops the provider. Never rejects. */
  shutdown(): Promise<void>;
}

export interface OtelTracingDeps {
  /** Test seam: replaces the batch processor and its exporter. */
  readonly spanProcessor?: SpanProcessor;
  readonly log?: Pick<FastifyBaseLogger, "warn">;
}

function createExporter(exporter: "otlp" | "console"): SpanExporter {
  if (exporter === "otlp") {
    // The endpoint comes from OTEL_EXPORTER_OTLP_TRACES_ENDPOINT or
    // OTEL_EXPORTER_OTLP_ENDPOINT, else the exporter default. No URL in the code.
    return new OTLPTraceExporter({ timeoutMillis: EXPORT_TIMEOUT_MS });
  }
  return new ConsoleSpanExporter();
}

export function createOtelTracing(
  config: TraceConfig,
  deps: OtelTracingDeps = {},
): OtelTracing {
  if (config.exporter === "none") {
    throw new Error(
      "createOtelTracing: OTEL_TRACES_EXPORTER is none; do not load trace export",
    );
  }
  const processor =
    deps.spanProcessor ??
    new BatchSpanProcessor({
      exporter: createExporter(config.exporter),
      exportTimeoutMillis: EXPORT_TIMEOUT_MS,
    });
  const provider = new TracerProvider({
    resource: resourceFromAttributes({
      [ATTR_SERVICE_NAME]: config.serviceName,
    }),
    spanProcessors: [processor],
  });
  const tracer = provider.getTracer(TRACER_NAME);
  const open = new Set<OtelCallTracer>();
  let shutdownPromise: Promise<void> | null = null;

  const warn = (err: unknown, msg: string): void => {
    deps.log?.warn({ err }, msg);
  };

  return {
    createCallTrace({ sessionId, clock }) {
      const callTracer = new OtelCallTracer({
        tracer,
        sessionId,
        clock,
        onEnd: (ended) => {
          open.delete(ended);
        },
      });
      open.add(callTracer);
      return callTracer;
    },

    shutdown() {
      shutdownPromise ??= (async () => {
        for (const callTracer of [...open]) {
          try {
            callTracer.endCall("server_shutdown");
          } catch (err) {
            open.delete(callTracer);
            warn(err, "trace_end_call_failed");
          }
        }
        try {
          await provider.shutdown();
        } catch (err) {
          warn(err, "trace_shutdown_failed");
        }
      })();
      return shutdownPromise;
    },
  };
}
