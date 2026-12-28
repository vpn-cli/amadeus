import { isGoodbyeOnly } from "./closing-turn.js";

// The text guard against the echo of the agent (docs/DESIGN.md section 7, G36). The loudspeaker gives the
// voice of the agent back to the microphone, and the STT makes a user final of it. The words are
// not always the same: "I don't have that information." came back as "I have no information.".

/** Fewer shared words are no proof: the caller can answer with 1 or 2 words of the agent. */
const MIN_SHARED_WORDS = 3;
/** The shared words are at least this part of the words of the user final. */
const MIN_USER_SHARE = 0.75;
/** The shared words are at least this part of the words of the agent sentence. */
const MIN_AGENT_SHARE = 0.6;
/** The same limit when the user final has a number (an order ID): the caller often repeats an ID. */
const MIN_AGENT_SHARE_WITH_NUMBER = 0.8;

/** A goodbye with no other word. "Okay bye" and "thanks bye" are not in the list: the agent does not say them. */
const PLAIN_GOODBYES: ReadonlySet<string> = new Set(["bye", "goodbye", "good bye"]);

function words(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/['\u2018\u2019]/gu, "")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word !== "");
}

/** The number of words that both lists have in the same sequence (longest common subsequence). */
function sharedWords(a: readonly string[], b: readonly string[]): number {
  let previous = new Array<number>(b.length + 1).fill(0);
  for (const word of a) {
    const current = [0];
    for (let i = 0; i < b.length; i += 1) {
      current.push(
        word === b[i] ? previous[i]! + 1 : Math.max(previous[i + 1]!, current[i]!),
      );
    }
    previous = current;
  }
  return previous[b.length]!;
}

/**
 * Pure rule: is the user final nearly the text that the agent said directly before?
 * It compares the user final with the full agent text and with each of its sentences.
 * The caller of this function examines the time (isInEchoWindow).
 */
export function isEchoText(userText: string, agentText: string): boolean {
  const user = words(userText);
  if (PLAIN_GOODBYES.has(user.join(" "))) {
    return isGoodbyeOnly(agentText);
  }
  const numbers = user.filter((word) => /\p{N}/u.test(word));
  const minAgentShare = numbers.length > 0 ? MIN_AGENT_SHARE_WITH_NUMBER : MIN_AGENT_SHARE;
  return [agentText, ...agentText.split(/[.!?]+\s+/u)].some((part) => {
    const agent = words(part);
    const shared = sharedWords(user, agent);
    return (
      shared >= MIN_SHARED_WORDS &&
      shared >= MIN_USER_SHARE * user.length &&
      shared >= minAgentShare * agent.length &&
      numbers.every((word) => agent.includes(word))
    );
  });
}

/** An echo starts at the latest this time after the end of the agent audio. */
export const ECHO_TEXT_WINDOW_MS = 1500;

/** True when the speech started before the agent audio ended, or in ECHO_TEXT_WINDOW_MS after it. */
export function isInEchoWindow(speechStartedAt: number, agentAudioEndedAt: number): boolean {
  return speechStartedAt <= agentAudioEndedAt + ECHO_TEXT_WINDOW_MS;
}
