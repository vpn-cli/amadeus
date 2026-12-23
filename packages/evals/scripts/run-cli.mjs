// The root script `pnpm eval` runs this file with one pnpm level. A nested pnpm call sets INIT_CWD
// to the repository root, so a relative path option would start from the root and not from the
// folder of the caller. This file starts the eval command line in the package folder, and it keeps
// INIT_CWD. It gives the exit code of the command line as its own exit code.
import { spawnSync } from "node:child_process";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";

const packageDir = fileURLToPath(new URL("..", import.meta.url));
const result = spawnSync(process.execPath, ["--import", "tsx", "src/bin.ts", ...process.argv.slice(2)], {
  cwd: packageDir,
  stdio: "inherit",
  env: { ...process.env, INIT_CWD: process.env.INIT_CWD ?? process.cwd() },
});
if (result.error !== undefined) {
  process.stderr.write(`${result.error.message}\n`);
  process.exitCode = 1;
} else {
  process.exitCode = result.status ?? 1;
}
