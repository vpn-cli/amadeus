import { z } from "zod";

/**
 * Trace export (P2 traces). `none` (the default) loads no OpenTelemetry module. The OTLP
 * endpoint is not configured here: the OTLP exporter reads the standard
 * OTEL_EXPORTER_OTLP_TRACES_ENDPOINT or OTEL_EXPORTER_OTLP_ENDPOINT variables.
 */
export const TraceExporterSchema = z.enum(["none", "otlp", "console"]);
export type TraceExporter = z.infer<typeof TraceExporterSchema>;

export const DEFAULT_TRACE_SERVICE_NAME = "amadeus-server";

const TraceEnvSchema = z.object({
  OTEL_TRACES_EXPORTER: TraceExporterSchema.default("none"),
  OTEL_SERVICE_NAME: z.string().trim().min(1).default(DEFAULT_TRACE_SERVICE_NAME),
});

export interface TraceConfig {
  readonly exporter: TraceExporter;
  readonly serviceName: string;
}

function unsetIfBlank(value: string | undefined): string | undefined {
  return value === undefined || value.trim() === "" ? undefined : value.trim();
}

/**
 * Parses OTEL_TRACES_EXPORTER (default `none`) and OTEL_SERVICE_NAME (default
 * `amadeus-server`). An empty value counts as unset. A bad value throws a ZodError.
 */
export function loadTraceConfig(
  env: Record<string, string | undefined> = process.env,
): TraceConfig {
  const parsed = TraceEnvSchema.parse({
    OTEL_TRACES_EXPORTER: unsetIfBlank(env.OTEL_TRACES_EXPORTER),
    OTEL_SERVICE_NAME: unsetIfBlank(env.OTEL_SERVICE_NAME),
  });
  return {
    exporter: parsed.OTEL_TRACES_EXPORTER,
    serviceName: parsed.OTEL_SERVICE_NAME,
  };
}
