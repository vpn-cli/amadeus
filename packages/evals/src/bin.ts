import { runCli } from "./cli.js";

// pnpm sets INIT_CWD to the directory in which the user started the command.
process.exitCode = await runCli(process.argv.slice(2), {
  stdout: (text) => console.log(text),
  stderr: (text) => console.error(text),
  cwd: process.env.INIT_CWD ?? process.cwd(),
});
