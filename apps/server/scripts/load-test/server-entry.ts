/**
 * The entry file of the server child process of the load test (server-process.ts starts it).
 * It starts the probe, which sends its numbers through the IPC channel, and then starts the real server.
 * It reads no environment file: the parent gives the full environment.
 */
import { startProbe } from "./probe.js";

const send = process.send?.bind(process);
if (send !== undefined) {
  startProbe((message) => {
    if (!process.connected) return;
    // A closed channel gives an error in the callback. The parent stops the process, so the error is ignored.
    send(message, undefined, undefined, () => {});
  });
  // The parent closed the channel: the load test is at its end.
  process.on("disconnect", () => process.exit(0));
}

await import("../../src/main.js");
