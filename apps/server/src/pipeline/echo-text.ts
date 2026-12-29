import { YES_FILLER_WORDS, YES_STARTS } from "../tools/confirmation.js";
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
/** The same limit when the user final has a number: the caller often repeats an ID or a time. */
const MIN_AGENT_SHARE_WITH_NUMBER = 0.8;

/** With this number of shared words, a wrong first word ("No order sheets...") is an error of the STT. */
const MIN_SHARED_WORDS_WITH_WRONG_ANSWER = 6;

/** A goodbye with no other word. "Okay bye" and "thanks bye" are not in the list: the agent does not say them. */
const PLAIN_GOODBYES: ReadonlySet<string> = new Set(["bye", "goodbye", "good bye"]);

/** The first word of an answer to the agent. */
const ANSWERS: ReadonlySet<string> = new Set(
  "yes yeah yep yup no nope okay ok sure please".split(" "),
);
/** The words of a yes in the confirmation guard, for example "correct". */
const YES_WORDS: ReadonlySet<string> = new Set([
  ...ANSWERS,
  ...YES_STARTS.flat().map((word) => word.replaceAll("'", "")),
]);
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

/** The STT can write "1 moment" for "One moment". */
const SMALL_NUMBERS: ReadonlyMap<string, string> = new Map(
  "zero one two three four five six seven eight nine ten"
    .split(" ")
    .map((word, value) => [word, String(value)]),
);
/** The words in lower case. A number in groups of digits ("451 289", "4 5 1, 2 8 9") is one word. */
function rawWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/['\u2018\u2019]/gu, "")
    .replace(/(\d):00\b/gu, "$1")
    .replace(/(?<=\d)[\s,-]+(?=\d)/gu, "")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word !== "");
}

/** rawWords, with each small number word as a digit. */
function words(text: string): string[] {
  return rawWords(text).map((word) => SMALL_NUMBERS.get(word) ?? word);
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
 * True when 1 or 2 words are a full sentence of the agent, for example "Understood.". A word that
 * can answer a question ("Yes.", "Correct."), a number, and a question of the agent are never such
 * an echo.
 */
function isShortSentenceOf(user: readonly string[], agentText: string): boolean {
  if (
    user.length === 0 ||
    user.length >= MIN_SHARED_WORDS ||
    user.some((word) => YES_WORDS.has(word) || /\p{N}/u.test(word))
  ) {
    return false;
  }
  return agentText
    .split(/(?<=[.!?])\s+/u)
    .some((sentence) => !sentence.endsWith("?") && words(sentence).join(" ") === user.join(" "));
}

/**
 * Pure rule: is the user final nearly the text that the agent said directly before?
 * It compares the user final with each run of consecutive sentences of the agent text.
 * If the final can also be an answer of the caller, it is no echo: a lost answer is worse.
 * The caller of this function examines the time (isInEchoWindow).
 *
 * In a call with a known echo, an answer word at the start can be an error of the STT: "No order
 * sheets from the warehouse within 1" for "Your order ships from the warehouse within one working
 * day." Then the rule examines the final with no answer word, and it needs more shared words. The
 * STT writes a stop or a comma after a real answer ("No, 1042"), and that is never such an error.
 * It does not always write the comma, so the rule is off when the agent text asks for an answer.
 */
export function isEchoText(userText: string, agentText: string, hasKnownEcho = false): boolean {
  if (isEchoOfAgent(userText, agentText, MIN_SHARED_WORDS)) {
    return true;
  }
  const [, answer, rest] = /^\s*(\p{L}+)\s+(\p{L}.*)$/su.exec(userText) ?? [];
  return (
    hasKnownEcho &&
    answer !== undefined &&
    rest !== undefined &&
    ANSWERS.has(answer.toLowerCase()) &&
    !asksForAnswer(agentText) &&
    // A short full sentence of the agent is no proof here: "No delivery failed" after "Delivery failed.".
    words(rest).length >= MIN_SHARED_WORDS_WITH_WRONG_ANSWER &&
    isEchoOfAgent(rest, agentText, MIN_SHARED_WORDS_WITH_WRONG_ANSWER)
  );
}

/** True for a text with a question, or with a "yes" or "no" as in "Say yes to confirm.". */
function asksForAnswer(agentText: string): boolean {
  return agentText.includes("?") || words(agentText).some((word) => word === "yes" || word === "no");
}

function isEchoOfAgent(userText: string, agentText: string, minSharedWords: number): boolean {
  const user = words(userText);
  if (PLAIN_GOODBYES.has(user.join(" "))) {
    return isGoodbyeOnly(agentText);
  }
  const numbers = user.filter((word) => /\p{N}/u.test(word));
  // "1 moment" for "One moment" is no number of the agent.
  const agentWords = rawWords(agentText);
  const minAgentShare = numbers.some((word) => agentWords.includes(word))
    ? MIN_AGENT_SHARE_WITH_NUMBER
    : MIN_AGENT_SHARE;
  if (userText.trimEnd().endsWith("?") && !agentText.includes("?")) {
    return false;
  }
  if (isShortSentenceOf(user, agentText)) {
    return true;
  }
  return sentenceRuns(agentText).some((part) => {
    const agent = words(part);
    const shared = sharedWords(user, agent);
    return (
      shared >= minSharedWords &&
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

/**
 * The places in the final at which a new sentence can start: after ".", "!" or "?", or at a capital
 * letter. "I" and a name that the agent said ("BlueDart") also have a capital letter there.
 */
function sentenceStarts(text: string, agentText: string): number[] {
  const agentNames = new Set(agentText.match(/\p{Lu}[\p{L}\p{N}]*/gu));
  return [...text.matchAll(/(?<=([.!?])\s+|\s)[\p{L}\p{N}]+/gu)]
    .filter(
      ([word, stop]) =>
        stop !== undefined || (/^\p{Lu}/u.test(word) && word !== "I" && !agentNames.has(word)),
    )
    .map((match) => match.index);
}

/** The final with no echo sentences at its start, or null if it does not start with an echo. */
function textAfterEcho(userText: string, agentText: string, hasKnownEcho: boolean): string | null {
  const start = sentenceStarts(userText, agentText).find((at) =>
    isEchoText(userText.slice(0, at), agentText, hasKnownEcho),
  );
  if (start === undefined) {
    return null;
  }
  const rest = userText.slice(start).trim();
  return isEchoText(rest, agentText, hasKnownEcho)
    ? ""
    : (textAfterEcho(rest, agentText, hasKnownEcho) ?? rest);
}

/**
 * The words of the caller in a final that has an echo of the agent, or null if it has no echo.
 * "Say yes to the Yes." after "Say yes to confirm." gives "Yes.". An empty text says that the full
 * final is an echo. The words of the caller start at a new sentence, because the STT writes 2
 * voices as 2 sentences.
 *
 * The result is no proof of a confirmation: an echo with errors can also give these words.
 * `hasKnownEcho` says that the call had an echo before (isEchoText).
 */
export function callerWords(
  userText: string,
  agentText: string,
  hasKnownEcho = false,
): string | null {
  const rest = textAfterEcho(userText, agentText, hasKnownEcho);
  if (!isEchoText(userText, agentText, hasKnownEcho)) {
    return rest;
  }
  // The full final agrees with the agent. Then the rest is an echo with errors, or a short answer.
  return ANSWERS.has(words(rest ?? "")[0] ?? "") ? rest : "";
}

/** The longest wait of a mic frame in the echo mask of the client (HOLD_FRAMES in echo-mask.ts). */
const MASK_WAIT_MS = 280;
/** The longest delay of a speaker. In the live calls it was 605 ms to 730 ms. */
const MAX_ECHO_DELAY_MS = 1000;
/** The longest delay that the client finds. It counts after an echo came to the server in the call. */
const MAX_CLIENT_ECHO_DELAY_MS = 1500;
/** A fast TTS voice says 1 character in this time. The rule must not give a time that is too early. */
const MIN_MS_PER_CHAR = 50;
const FILLERS: ReadonlySet<string> = new Set(YES_FILLER_WORDS);

/**
 * Can the first word of the user final be the echo of the same word of the agent? `startedAfterMs` is
 * the start of the speech after the end of the agent audio. The time that the agent needed from the
 * start of the word to the end of the text makes the echo of the word earlier. An answer word is the
 * same as each other answer word, because the STT can write "Yeah." for the echo of "yes".
 */
export function canBeEchoOfWord(
  userText: string,
  agentText: string,
  startedAfterMs: number,
  hasEchoInCall: boolean,
): boolean {
  const first = words(userText).find((word) => !FILLERS.has(word));
  if (first === undefined) {
    return false;
  }
  const last = [...agentText.matchAll(/[\p{L}\p{N}'\u2019]+/gu)].findLast(([raw]) => {
    const word = words(raw)[0] ?? "";
    return word === first || (ANSWERS.has(word) && ANSWERS.has(first));
  });
  if (last === undefined) {
    return false;
  }
  const delayMs = MASK_WAIT_MS + (hasEchoInCall ? MAX_CLIENT_ECHO_DELAY_MS : MAX_ECHO_DELAY_MS);
  return startedAfterMs <= delayMs - (agentText.length - last.index) * MIN_MS_PER_CHAR;
}
