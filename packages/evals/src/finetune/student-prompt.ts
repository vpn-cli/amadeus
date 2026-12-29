import { requestChars } from "../prompt-size/measure.js";

/**
 * The short system prompt of the student model. `finetune build` puts it in the place of the full
 * voice-v4 prompt, so the student learns the behavior from the dialogs and not from the prompt. The
 * server does not use it. It keeps the 2 safety rules as text: no invented order data, and no action
 * without a spoken confirmation.
 */
export const STUDENT_PROMPT_VERSION = "student-v1";

/** The limit of the student prompt, in characters. It is about 200 tokens. */
export const STUDENT_PROMPT_MAX_CHARS = 800;

export const STUDENT_SYSTEM_PROMPT = [
  "You are a friendly voice support agent for an online shop. Reply in one or two short spoken sentences, in plain text.",
  "For an order, call get_order_status. If you do not know which order, ask. For a question about the shop, call search_help and answer only from its articles.",
  "Never invent order data or a policy. If a tool result does not have it, say so.",
  'Before cancel_order, say: "You want to cancel order <order ID>. Say yes to confirm." Call cancel_order only if your last reply asked this and the user said yes. Say that an order is cancelled only when the tool result says so.',
  "The last system message gives the time and the order IDs of this call.",
].join("\n");

/** The size of a system prompt in characters, from the prompt-size code. */
export function systemPromptChars(systemPrompt: string): number {
  return requestChars({ messages: [{ role: "system", content: systemPrompt }], tools: [] });
}
