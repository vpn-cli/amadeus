import { buildApp, getCallSummarizer } from "./app.js";
import { loadConfig, loadDatabasePath } from "./config.js";
import { ConnectionDrainer } from "./lifecycle/drain.js";
import {
  createShutdownHandler,
  loadShutdownDrainMs,
} from "./lifecycle/shutdown.js";
import { loadTraceConfig } from "./metrics/trace-config.js";
import { SystemClock } from "./runtime/clock.js";
import { NodeTimerScheduler } from "./runtime/timers.js";
import { withSummaryDrain } from "./summary/shutdown-drain.js";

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
  const maxDrainMs = loadShutdownDrainMs();
  const scheduler = new NodeTimerScheduler();
  const drainer = new ConnectionDrainer({ scheduler, clock: new SystemClock() });
  const app = await buildApp({
    config,
    databasePath,
    drainer,
    ...(tracing !== null
      ? { agentOptions: { createCallTrace: tracing.createCallTrace } }
      : {}),
  });
  if (tracing !== null) {
    app.log.info({ exporter: traceConfig.exporter }, "trace_export_on");
  }

  // SIGTERM/SIGINT: drain open calls (SHUTDOWN_DRAIN_MS), close the app, exit.
  // Add other close steps (for example tracing) to closeApp.
  const shutdown = createShutdownHandler({
    drainer: withSummaryDrain({
      inner: drainer,
      summarizer: getCallSummarizer(app),
      clock: new SystemClock(),
    }),
    maxDrainMs,
    log: app.log,
    closeApp: async () => {
      await app.close();
      await tracing?.shutdown();
    },
    exit: (code) => process.exit(code),
  });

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
