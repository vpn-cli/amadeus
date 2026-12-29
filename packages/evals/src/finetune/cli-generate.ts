import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { LlmAdapter } from "@amadeus/server/src/adapters/types.js";
import { DEFAULT_LIVE_KEY_ENV, withoutKey } from "../cli-shared.js";
import { readLocalLlmBaseUrl } from "../llm-provider.js";
import { RECORD_MIN_REQUEST_INTERVAL_MS } from "../record/request-pacing.js";
import { generateDialogs, planDialogs } from "./generate.js";
import {
  FINETUNE_EXIT_OK,
  FINETUNE_EXIT_STOPPED,
  type FinetuneIo,
  FinetuneUsageError,
  wholeNumber,
} from "./io.js";
import { loadTrainingPersonas } from "./personas.js";
import { checkTeacher, TEACHER_PROVIDERS, type TeacherLicence, type TeacherProvider } from "./teacher.js";

/** The data folder of the package. It is in .gitignore: no dataset goes into git. */
export const DEFAULT_DATA_DIR = fileURLToPath(new URL("../../finetune/data", import.meta.url));

export const DEFAULT_TEACHER_MODEL = "openai/gpt-oss-120b";
/** The local model of docs/llm-failover.md section 8. Its licence is Apache-2.0. */
export const DEFAULT_LOCAL_CALLER_MODEL = "qwen3-4b-instruct-2507";
const DEFAULT_LOCAL_CALLER_LICENCE = "Apache-2.0";
export const CLOUDFLARE_ACCOUNT_ENV = "CLOUDFLARE_ACCOUNT_ID";
export const CLOUDFLARE_TOKEN_ENV = "CLOUDFLARE_API_TOKEN";

const TEACHER_TEMPERATURE = 0.3;
/** A temperature of more than 0 gives different user texts for 2 samples of one persona. */
const CALLER_TEMPERATURE = 0.7;

export interface RoleModel {
  readonly provider: TeacherProvider;
  readonly model: string;
  readonly licence: TeacherLicence;
}

function roleModel(role: string, provider: string, model: string, licence: string | undefined): RoleModel {
  const decision = checkTeacher({ provider, model, licence });
  if (!decision.allowed) {
    throw new FinetuneUsageError(`${role}: ${decision.reason}`);
  }
  const known = TEACHER_PROVIDERS.find((name) => name === provider);
  if (known === undefined) {
    throw new FinetuneUsageError(`${role}: the provider ${provider} is not known.`);
  }
  return { provider: known, model, licence: decision.licence };
}

function required(env: FinetuneIo["env"], name: string): string {
  const value = env[name]?.trim() ?? "";
  if (value === "") {
    throw new FinetuneUsageError(`The environment variable ${name} is not set. No request was sent.`);
  }
  return value;
}

export async function createRoleAdapter(
  io: FinetuneIo,
  { provider, model }: Pick<RoleModel, "provider" | "model">,
  temperature: number,
  keyEnv: string,
): Promise<{ readonly adapter: LlmAdapter; readonly secrets: readonly string[] }> {
  const apiKey =
    provider === "groq" ? required(io.env, keyEnv) : provider === "cloudflare" ? required(io.env, CLOUDFLARE_TOKEN_ENV) : "";
  const accountId = provider === "cloudflare" ? required(io.env, CLOUDFLARE_ACCOUNT_ENV) : "";
  let baseUrl = "";
  if (provider === "local") {
    const local = await readLocalLlmBaseUrl(io.env);
    if (local.problem !== null) {
      throw new FinetuneUsageError(local.problem);
    }
    baseUrl = local.baseUrl;
  }
  const create = io.createAdapter ?? (await import("./live-adapters.js")).createDataRunAdapter;
  return {
    adapter: create({ provider, model, temperature, apiKey, accountId, baseUrl }),
    secrets: [apiKey, accountId].filter((secret) => secret !== ""),
  };
}

/** `finetune generate`: without `--live`, it prints the plan and sends no request. */
export async function runGenerate(argv: readonly string[], io: FinetuneIo): Promise<number> {
  const { values } = parseArgs({
    args: [...argv],
    strict: true,
    options: {
      live: { type: "boolean", default: false },
      "teacher-provider": { type: "string", default: "groq" },
      "teacher-model": { type: "string", default: DEFAULT_TEACHER_MODEL },
      "teacher-licence": { type: "string" },
      "caller-provider": { type: "string", default: "local" },
      "caller-model": { type: "string" },
      "caller-licence": { type: "string" },
      samples: { type: "string" },
      limit: { type: "string" },
      "interval-ms": { type: "string" },
      out: { type: "string" },
      personas: { type: "string" },
      "key-env": { type: "string", default: DEFAULT_LIVE_KEY_ENV },
    },
  });

  const teacher = roleModel("Teacher", values["teacher-provider"], values["teacher-model"], values["teacher-licence"]);
  const defaultCaller = values["caller-provider"] === "local" && values["caller-model"] === undefined;
  const callerModel = values["caller-model"] ?? (defaultCaller ? DEFAULT_LOCAL_CALLER_MODEL : undefined);
  if (callerModel === undefined) {
    throw new FinetuneUsageError("Give --caller-model with a caller provider that is not local.");
  }
  const caller = roleModel(
    "Caller",
    values["caller-provider"],
    callerModel,
    values["caller-licence"] ?? (defaultCaller ? DEFAULT_LOCAL_CALLER_LICENCE : undefined),
  );
  if (caller.model === teacher.model) {
    throw new FinetuneUsageError("The caller and the teacher must be 2 different models.");
  }

  const samples = wholeNumber("samples", values.samples, 1, 1);
  const limit = values.limit === undefined ? undefined : wholeNumber("limit", values.limit, 1, 1);
  const minRequestIntervalMs = wholeNumber("interval-ms", values["interval-ms"], RECORD_MIN_REQUEST_INTERVAL_MS, 0);
  const outDir = values.out === undefined ? path.join(DEFAULT_DATA_DIR, "records") : path.resolve(io.cwd, values.out);
  const personas = await loadTrainingPersonas(
    values.personas === undefined ? undefined : path.resolve(io.cwd, values.personas),
  );
  const plan = await planDialogs({ personas, samples, outDir, limit });
  const maxTurns = plan.jobs.reduce((sum, job) => sum + job.training.persona.maxTurns, 0);

  io.stdout(`Teacher: ${teacher.provider} ${teacher.model} (${teacher.licence})`);
  io.stdout(`Caller: ${caller.provider} ${caller.model} (${caller.licence})`);
  io.stdout(`Records: ${outDir}`);
  io.stdout(`Dialogs: ${plan.done} done, ${plan.jobs.length} to run (${personas.length} personas, ${samples} per persona)`);
  io.stdout(`Requests, maximum with 1 tool call in each turn: ${maxTurns * 2} teacher, ${maxTurns} caller`);
  if (!values.live) {
    io.stdout("Plan only. No request was sent. Add --live to start the data run.");
    return FINETUNE_EXIT_OK;
  }
  if (plan.jobs.length === 0) {
    io.stdout("All dialogs are done. No request was sent.");
    return FINETUNE_EXIT_OK;
  }

  const teacherParts = await createRoleAdapter(io, teacher, TEACHER_TEMPERATURE, values["key-env"]);
  const callerParts = await createRoleAdapter(io, caller, CALLER_TEMPERATURE, values["key-env"]);
  const clean = (text: string): string =>
    [...teacherParts.secrets, ...callerParts.secrets].reduce((result, secret) => withoutKey(result, secret), text);

  const result = await generateDialogs({
    outDir,
    jobs: plan.jobs,
    teacher: teacherParts.adapter,
    caller: callerParts.adapter,
    source: {
      teacherProvider: teacher.provider,
      teacherModel: teacher.model,
      teacherLicence: teacher.licence,
      callerProvider: caller.provider,
      callerModel: caller.model,
      callerLicence: caller.licence,
    },
    now: io.now ?? (() => new Date().toISOString()),
    minRequestIntervalMs,
    ...(io.pacing === undefined ? {} : { pacing: io.pacing }),
    ...(io.sleep === undefined ? {} : { sleep: io.sleep }),
    ...(io.clock === undefined ? {} : { clock: io.clock }),
    onDialog: ({ id, status, problems }) => {
      io.stdout(clean(`${status} ${id}${problems.length === 0 ? "" : `: ${problems.join(" ")}`}`));
    },
  });

  io.stdout(`Result: ${result.written} written, ${result.incomplete} incomplete, ${result.notStarted} not started`);
  if (result.stop !== null) {
    io.stderr(clean(`${result.stop.kind === "daily_limit" ? "Daily limit" : "Stop"}: ${result.stop.message}`));
  }
  if (result.stop !== null || result.incomplete > 0) {
    const args = argv.map((arg) => (/^[\w./:=@,-]+$/.test(arg) ? arg : JSON.stringify(arg)));
    io.stdout(`To continue, run: pnpm -C packages/evals finetune ${["generate", ...args].join(" ")}`);
    return FINETUNE_EXIT_STOPPED;
  }
  return FINETUNE_EXIT_OK;
}

