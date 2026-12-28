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

/** The first word of an answer to the agent. */
const ANSWERS: ReadonlySet<string> = new Set(
  "yes yeah yep no nope okay ok sure please".split(" "),
);
/** The words that say who speaks. The caller changes them: "You want" gives "I want". */
const PERSONS: ReadonlySet<string> = new Set(
  "i im ive id ill me my mine you youre youve your yours we our us".split(" "),
);
const NEGATIONS: ReadonlySet<string> = new Set(
  (
    "no not never none nothing cannot cant dont doesnt didnt isnt arent wasnt werent " +
    "hasnt havent hadnt couldnt wont wouldnt shouldnt"
  ).split(" "),
);

/** The words in lower case. A number in groups of digits ("451 289", "4 5 1, 2 8 9") is one word. */
function words(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/['\u2018\u2019]/gu, "")
    .replace(/(\d):00\b/gu, "$1")
    .replace(/(?<=\d)[\s,-]+(?=\d)/gu, "")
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

/** Each run of consecutive sentences of the text, also 1 sentence and the full text. */
function sentenceRuns(text: string): string[] {
  const sentences = text.split(/(?<=[.!?])\s+/u);
  return sentences.flatMap((_sentence, from) =>
    sentences.slice(from).map((_last, count) => sentences.slice(from, from + count + 1).join(" ")),
  );
}

/** The number of letters before the first word of `list` that the other list also has. */
function lettersBeforeShared(list: readonly string[], other: readonly string[]): number {
  const first = list.findIndex((word) => other.includes(word));
  return list.slice(0, Math.max(0, first)).join("").length;
}

/** The STT can write a word in a different form with this number of letters more, but not a new word. */
const MAX_EXTRA_LETTERS = 1;

/** True when the final has words of the caller before or after the words of the agent. */
function hasWordsAroundEcho(user: readonly string[], agent: readonly string[]): boolean {
  return [
    [user, agent],
    [user.toReversed(), agent.toReversed()],
  ].some(
    ([u, a]) => lettersBeforeShared(u!, a!) > lettersBeforeShared(a!, u!) + MAX_EXTRA_LETTERS,
  );
}

/** True when the final has a sign that the caller answers with the words of the agent. */
function isAnswer(user: readonly string[], agent: readonly string[]): boolean {
  const isNegative = (list: readonly string[]) => list.some((word) => NEGATIONS.has(word));
  return (
    (ANSWERS.has(user[0]!) && user[0] !== agent[0]) ||
    user.some((word) => PERSONS.has(word) && !agent.includes(word)) ||
    isNegative(user) !== isNegative(agent)
  );
}

/**
 * Pure rule: is the user final nearly the text that the agent said directly before?
 * It compares the user final with each run of consecutive sentences of the agent text.
 * If the final can also be an answer of the caller, it is no echo: a lost answer is worse.
 * The caller of this function examines the time (isInEchoWindow).
 */
export function isEchoText(userText: string, agentText: string): boolean {
  const user = words(userText);
  if (PLAIN_GOODBYES.has(user.join(" "))) {
    return isGoodbyeOnly(agentText);
  }
  const numbers = user.filter((word) => /\p{N}/u.test(word));
  const minAgentShare = numbers.length > 0 ? MIN_AGENT_SHARE_WITH_NUMBER : MIN_AGENT_SHARE;
  if (userText.trimEnd().endsWith("?") && !agentText.includes("?")) {
    return false;
  }
  return sentenceRuns(agentText).some((part) => {
    const agent = words(part);
    const shared = sharedWords(user, agent);
    return (
      shared >= MIN_SHARED_WORDS &&
      shared >= MIN_USER_SHARE * user.length &&
      shared >= minAgentShare * agent.length &&
      numbers.every((word) => agent.includes(word)) &&
      !isAnswer(user, agent) &&
      !hasWordsAroundEcho(user, agent)
    );
  });
}

/** An echo starts at the latest this time after the end of the agent audio. */
export const ECHO_TEXT_WINDOW_MS = 1500;

/** True when the speech started before the agent audio ended, or in ECHO_TEXT_WINDOW_MS after it. */
export function isInEchoWindow(speechStartedAt: number, agentAudioEndedAt: number): boolean {
  return speechStartedAt <= agentAudioEndedAt + ECHO_TEXT_WINDOW_MS;
}
