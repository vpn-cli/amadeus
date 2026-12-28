// Downloads the pinned Smart Turn v3.2 model file from its public host (no API key).
// Run it from the repo root: `pnpm -C apps/server model:smart-turn`.
// The default path is apps/server/models/smart-turn/smart-turn-v3.2-cpu.onnx, which .gitignore and
// .dockerignore list. The option --path=<file> (or --path <file>) gives a different path. A relative
// path resolves from the repo root. The script does not read SMART_TURN_MODEL_PATH: give the same
// path with --path. The script checks the size and the SHA-256 of the file with ensureModelFile of
// download-embeddings-model.ts. If a check fails, it deletes the file and exits with code 1.
// It does not load the model: this file does not import the ONNX runtime.
// The Dockerfile runs it in the stage server-deps only with the build argument TURN_DETECTOR_MODEL=smart-turn.
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_SMART_TURN_MODEL_PATH,
  resolveSmartTurnModelPath,
  SMART_TURN_DOWNLOAD_COMMAND,
  SMART_TURN_LICENCE,
  SMART_TURN_MODEL_BYTES,
  SMART_TURN_MODEL_NAME,
  SMART_TURN_MODEL_REPO,
  SMART_TURN_MODEL_REVISION,
  SMART_TURN_MODEL_SHA256,
  SMART_TURN_MODEL_URL,
} from "../src/adapters/turn-detector/smart-turn-files.js";
import {
  DOWNLOAD_EXIT_FAILED,
  DOWNLOAD_EXIT_OK,
  DOWNLOAD_EXIT_USAGE,
  ensureModelFile,
  ModelDownloadError,
  sha256Hex,
  type DownloadOptions,
} from "./download-embeddings-model.js";

export { ModelDownloadError, sha256Hex };

/** The expected size in bytes and the expected SHA-256 of the model file. */
export interface SmartTurnExpected {
  readonly bytes: number;
  readonly sha256: string;
}

const PINNED: SmartTurnExpected = Object.freeze({ bytes: SMART_TURN_MODEL_BYTES, sha256: SMART_TURN_MODEL_SHA256 });

/**
 * Makes sure that the model file is at modelPath (default DEFAULT_SMART_TURN_MODEL_PATH), with the
 * pinned size and SHA-256. It gives "present" with no fetch call, or "downloaded".
 * The options expected and url replace the pins. Only tests use them.
 */
export async function ensureSmartTurnModel(
  options: DownloadOptions & {
    readonly modelPath?: string;
    readonly expected?: SmartTurnExpected;
    readonly url?: string;
  } = {},
): Promise<"present" | "downloaded"> {
  const modelPath = path.resolve(options.modelPath ?? DEFAULT_SMART_TURN_MODEL_PATH);
  return ensureModelFile(modelPath, options.url ?? SMART_TURN_MODEL_URL, options.expected ?? PINNED, options);
}

export interface SmartTurnDownloadIo {
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
  readonly fetch?: typeof fetch;
  readonly expected?: SmartTurnExpected;
}

const USAGE = [
  `Usage: ${SMART_TURN_DOWNLOAD_COMMAND} [--path=<file>] [--help]`,
  `Downloads ${SMART_TURN_MODEL_NAME} of ${SMART_TURN_MODEL_REPO} at commit ${SMART_TURN_MODEL_REVISION} (licence ${SMART_TURN_LICENCE}).`,
  "The default path is apps/server/models/smart-turn/smart-turn-v3.2-cpu.onnx. A relative --path resolves from the repo root.",
  "It checks the size and the SHA-256 of the file. Exit codes: 0 ok, 1 download failed, 2 usage error.",
  "",
].join("\n");

/** The arguments of the command line, or the text of a usage error. */
type ParsedArgs =
  | { readonly kind: "help" }
  | { readonly kind: "run"; readonly modelPath: string }
  | { readonly kind: "error"; readonly message: string };

function parseArgs(argv: readonly string[]): ParsedArgs {
  const args = argv.filter((arg) => arg !== "--");
  let help = false;
  let pathValue: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] as string;
    if (arg === "--help") {
      help = true;
    } else if (arg.startsWith("--path=")) {
      pathValue = arg.slice("--path=".length);
    } else if (arg === "--path") {
      const next = args[i + 1];
      if (next === undefined) return { kind: "error", message: "The option --path needs a file path." };
      pathValue = next;
      i += 1;
    } else {
      return { kind: "error", message: `Unknown argument: ${arg}` };
    }
  }
  if (help) return { kind: "help" };
  if (pathValue !== undefined && pathValue.trim() === "") {
    return { kind: "error", message: "The option --path needs a file path." };
  }
  return { kind: "run", modelPath: resolveSmartTurnModelPath(pathValue) };
}

/** The command line of the download. It returns the exit code. */
export async function runDownloadSmartTurnCli(argv: readonly string[], io: SmartTurnDownloadIo): Promise<number> {
  const parsed = parseArgs(argv);
  if (parsed.kind === "help") {
    io.stdout(USAGE);
    return DOWNLOAD_EXIT_OK;
  }
  if (parsed.kind === "error") {
    io.stderr(`${parsed.message}\n${USAGE}`);
    return DOWNLOAD_EXIT_USAGE;
  }

  const log = (line: string): void => io.stdout(`${line}\n`);
  try {
    await ensureSmartTurnModel({
      ...(io.fetch === undefined ? {} : { fetch: io.fetch }),
      ...(io.expected === undefined ? {} : { expected: io.expected }),
      log,
      modelPath: parsed.modelPath,
    });
  } catch (error) {
    io.stderr(`${error instanceof Error ? error.message : String(error)}\n`);
    return DOWNLOAD_EXIT_FAILED;
  }
  io.stdout(`Smart Turn model ready: ${parsed.modelPath}\n`);
  return DOWNLOAD_EXIT_OK;
}

const entryPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
const selfPath = path.resolve(fileURLToPath(import.meta.url));
const isMain =
  process.platform === "win32"
    ? entryPath.toLowerCase() === selfPath.toLowerCase()
    : entryPath === selfPath;

if (isMain) {
  process.exitCode = await runDownloadSmartTurnCli(process.argv.slice(2), {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  });
}
