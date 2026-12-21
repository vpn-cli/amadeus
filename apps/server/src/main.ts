import { buildApp } from "./app.js";
import { loadConfig, loadDatabasePath } from "./config.js";
import { loadTraceConfig } from "./metrics/trace-config.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const databasePath = loadDatabasePath();
  // Trace export is off by default: then no OpenTelemetry module is loaded.
  const traceConfig = loadTraceConfig();
  const tracing =
    traceConfig.exporter === "none"
      ? null
      : (await import("./metrics/otel-tracing.js")).createOtelTracing(traceConfig, {
          log: { warn: (obj: unknown, msg?: string) => app.log.warn(obj, msg) },
        });
  const app = await buildApp({
    config,
    databasePath,
    ...(tracing !== null
      ? { agentOptions: { createCallTrace: tracing.createCallTrace } }
      : {}),
  });
  if (tracing !== null) {
    app.log.info({ exporter: traceConfig.exporter }, "trace_export_on");
  }

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, "Shutting down server");
    try {
      await app.close();
      await tracing?.shutdown();
      process.exit(0);
    } catch (error) {
      app.log.error({ err: error }, "Error during shutdown");
      process.exit(1);
    }
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  await app.listen({
    port: config.port,
    host: config.host,
  });
}

main().catch((error: unknown) => {
  console.error("Failed to start server:", error);
  process.exit(1);
});
