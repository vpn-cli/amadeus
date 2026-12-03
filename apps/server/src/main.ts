import { buildApp } from "./app.js";
import { loadConfig, loadDatabasePath } from "./config.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const databasePath = loadDatabasePath();
  const app = await buildApp({ config, databasePath });

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, "Shutting down server");
    try {
      await app.close();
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
