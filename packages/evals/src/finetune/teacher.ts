/**
 * The allow-list of the models whose output can be training data. This module is pure. The commands
 * `finetune generate` and `finetune build` both use it. The table with the sources is in
 * docs/fine-tune.md.
 */

export const TEACHER_LICENCES = ["Apache-2.0", "MIT"] as const;
export type TeacherLicence = (typeof TEACHER_LICENCES)[number];

export const TEACHER_PROVIDERS = ["groq", "cloudflare", "local"] as const;
export type TeacherProvider = (typeof TEACHER_PROVIDERS)[number];

export interface TeacherInput {
  readonly provider: string;
  readonly model: string;
  /** The licence of the model. A local model must have one. For a hosted model, it can be absent. */
  readonly licence?: string | undefined;
}

export type TeacherDecision =
  | { readonly allowed: true; readonly licence: TeacherLicence }
  | { readonly allowed: false; readonly reason: string };

/** The hosted models that can be a teacher, with their licence. The model ID must be exact. */
export const HOSTED_TEACHERS: readonly {
  readonly provider: Exclude<TeacherProvider, "local">;
  readonly model: string;
  readonly licence: TeacherLicence;
}[] = [
  { provider: "groq", model: "openai/gpt-oss-120b", licence: "Apache-2.0" },
  { provider: "groq", model: "openai/gpt-oss-20b", licence: "Apache-2.0" },
  { provider: "groq", model: "qwen/qwen3.8-27b", licence: "Apache-2.0" },
  { provider: "cloudflare", model: "@cf/openai/gpt-oss-20b", licence: "Apache-2.0" },
];

/** The model families that are refused with each provider, also if a record states a permissive licence. */
const REFUSED_FAMILIES: readonly { readonly pattern: RegExp; readonly rule: string }[] = [
  { pattern: /gemini/i, rule: "the Gemini API terms forbid the development of competing models" },
  {
    pattern: /llama/i,
    rule: 'the Llama licence has a name rule: a shared model that was trained on Llama output must have a name that starts with "Llama"',
  },
  {
    pattern: /gemma(?!-?4)/i,
    rule: "the Gemma terms (Gemma 1 to 3n) have a derivative rule: a model that was trained on Gemma output is a Model Derivative",
  },
  {
    pattern: /ministral|codestral|mistral-(?:large|small)|pixtral/i,
    rule: "the Mistral Research License permits the output only for research",
  },
];

function isTeacherLicence(value: string): value is TeacherLicence {
  return TEACHER_LICENCES.some((licence) => licence === value);
}

/**
 * Decides if the output of a model can be training data. A refusal has one line that names the rule.
 * The family rules come first, so a wrong licence value cannot let such a model pass.
 */
export function checkTeacher(input: TeacherInput): TeacherDecision {
  const label = `${input.provider} ${input.model}`;
  const refuse = (rule: string): TeacherDecision => ({
    allowed: false,
    reason: `${label} cannot be a teacher: ${rule}.`,
  });

  if (/gemini/i.test(input.provider)) {
    return refuse("the Gemini API terms forbid the development of competing models");
  }
  const family = REFUSED_FAMILIES.find(({ pattern }) => pattern.test(input.model));
  if (family !== undefined) {
    return refuse(family.rule);
  }

  if (input.provider === "local") {
    if (input.model.trim() === "") {
      return refuse("the record gives no model");
    }
    if (input.licence === undefined || !isTeacherLicence(input.licence)) {
      return refuse(
        `a local model needs the licence ${TEACHER_LICENCES.join(" or ")}, not ${input.licence ?? "an absent licence"}`,
      );
    }
    return { allowed: true, licence: input.licence };
  }

  const hosted = HOSTED_TEACHERS.find(({ provider, model }) => provider === input.provider && model === input.model);
  if (hosted === undefined) {
    return refuse("the provider and the model are not in the allow-list");
  }
  if (input.licence !== undefined && input.licence !== hosted.licence) {
    return refuse(`the record gives the licence ${input.licence}, but the licence is ${hosted.licence}`);
  }
  return { allowed: true, licence: hosted.licence };
}
