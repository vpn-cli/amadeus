import { describe, expect, it } from "vitest";
import { ZodError } from "zod";
import { loadTraceConfig } from "./trace-config.js";

describe("loadTraceConfig", () => {
  it("defaults to exporter none and service name amadeus-server", () => {
    expect(loadTraceConfig({})).toEqual({
      exporter: "none",
      serviceName: "amadeus-server",
    });
  });

  it.each(["none", "otlp", "console"] as const)("accepts exporter %s", (exporter) => {
    expect(loadTraceConfig({ OTEL_TRACES_EXPORTER: exporter }).exporter).toBe(exporter);
  });

  it("an empty or blank value counts as unset", () => {
    expect(loadTraceConfig({ OTEL_TRACES_EXPORTER: "", OTEL_SERVICE_NAME: "" })).toEqual({
      exporter: "none",
      serviceName: "amadeus-server",
    });
    expect(
      loadTraceConfig({ OTEL_TRACES_EXPORTER: "  ", OTEL_SERVICE_NAME: " " }),
    ).toEqual({ exporter: "none", serviceName: "amadeus-server" });
  });

  it.each(["jaeger", "OTLP", "otlp,console"])("throws a ZodError for exporter %j", (value) => {
    expect(() => loadTraceConfig({ OTEL_TRACES_EXPORTER: value })).toThrow(ZodError);
  });

  it("reads OTEL_SERVICE_NAME and trims the values", () => {
    expect(
      loadTraceConfig({ OTEL_TRACES_EXPORTER: " otlp ", OTEL_SERVICE_NAME: " voice-dev " }),
    ).toEqual({ exporter: "otlp", serviceName: "voice-dev" });
  });
});
