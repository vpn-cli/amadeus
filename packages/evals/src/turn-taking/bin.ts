import { writeFile } from "node:fs/promises";
import { DEFAULT_SILERO_MODEL_PATH, SileroVadAdapter } from "@amadeus/server/src/adapters/vad/silero.js";
import { runTurnTakingCommand } from "./command.js";

process.exitCode = await runTurnTakingCommand(
  process.argv.slice(2),
  {
    stdout: (text) => console.log(text),
    stderr: (text) => console.error(text),
  },
  {
    vad: new SileroVadAdapter(),
    modelPath: DEFAULT_SILERO_MODEL_PATH,
    writeFile: (file, text) => writeFile(file, text, "utf8"),
  },
);
