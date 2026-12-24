import { writeFile } from "node:fs/promises";
import { runSpeechCommand } from "./command.js";

// The first Ctrl+C stops the live run after the current call: the cache file keeps each earlier entry.
// A second Ctrl+C stops the process at once.
const controller = new AbortController();
process.on("SIGINT", () => {
  if (controller.signal.aborted) {
    process.exit(130);
  }
  controller.abort();
});

process.exitCode = await runSpeechCommand(
  process.argv.slice(2),
  {
    stdout: (text) => console.log(text),
    stderr: (text) => console.error(text),
  },
  {
    env: process.env,
    writeFile: (file, text) => writeFile(file, text, "utf8"),
    signal: controller.signal,
  },
);
