import { buildApp } from "./app.js";
import { loadConfig, loadDatabasePath } from "./config.js";
import { ConnectionDrainer } from "./lifecycle/drain.js";
import {
  createShutdownHandler,
  loadShutdownDrainMs,
} from "./lifecycle/shutdown.js";
import { SystemClock } from "./runtime/clock.js";
import { NodeTimerScheduler } from "./runtime/timers.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const databasePath = loadDatabasePath();
  const maxDrainMs = loadShutdownDrainMs();
  const scheduler = new NodeTimerScheduler();
  const drainer = new ConnectionDrainer({ scheduler, clock: new SystemClock() });
  const app = await buildApp({ config, databasePath, drainer });

  // SIGTERM/SIGINT: drain open calls (SHUTDOWN_DRAIN_MS), close the app, exit.
  // Add other close steps (for example tracing) to closeApp.
  const shutdown = createShutdownHandler({
    drainer,
    maxDrainMs,
    scheduler,
    log: app.log,
    closeApp: async () => {
      await app.close();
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
