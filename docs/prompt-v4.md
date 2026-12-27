# Prompt voice-v4 and the fixes of live call 3

This document tells why the prompt version `voice-v4` exists and what changed after live call 3. It also tells how to go back to `voice-v3.3`.

The code is in `apps/server/src/pipeline/prompt.ts`, `apps/server/src/agent/prompt-profile.ts`, `apps/server/src/pipeline/closing-turn.ts` and `apps/server/src/runtime/fallback-clip.ts`.

## Why

Vipin did live call 3 on 2026-12-26. The call had 17 user turns in 143.0 s (n = 1 call). These are the problems of that call:

- The agent said "Sure thing." before a question back. Reason: the `voice-v3.3` prompt in `prompt.ts` asks for a short reaction at the start of most replies.
- From turn 8, Groq refused the first model of the chain at its rate limit. On 2 turns, all 3 models were at the rate limit (n = 1 call).
- On those 2 turns, the caller said "Bye" and "Bye bye". The agent said "Sorry, I didn't catch that, could you repeat?". That text is wrong for a rate limit, because the agent heard the caller.
- The caller asked for the return policy, and the agent did not give it. Reason: `HELP_SEARCH` was off by default, so the agent had no help articles.

The research of 2026-12-26 measured a mean of 1,630 input tokens for each request (n = 1 call, 19 requests, call `6d98b894` of 2026-12-25). The free Groq limit is 8,000 tokens per minute for each model and each key (docs/llm-failover.md section 6). The research estimated about 17,000 input tokens each minute for a fast call (n = 1 call), which is more than this limit.

The prompt version `voice-v4` is the new default of the server. The variable `PROMPT_VERSION` selects the version. The old version `voice-v3.3` stays available.

## Reactions

The `voice-v3.3` prompt tells the model to start most replies with a reaction of 2 to 4 words, for example "Sure thing." or "Got it.".

The `voice-v4` prompt permits a short reaction only when it fits:

- "Good news!" for good news.
- "Done." for a finished action.
- "Sorry about that." for an apology.

The prompt tells the model to never start with a reaction before a question, a refusal, or when it does not know the answer. The constant `VOICE_V4_REACTION_EXAMPLES` in `prompt.ts` holds the 3 examples.

The lookahead hold of rule G29 in `apps/server/src/pipeline/pretool-lead-in.ts` did not change. Its comment now gives "Sorry about that!" as the example of a reaction, which agrees with the new rule.

This rule is in the prompt only. The server does not remove a reaction from the text of the model. A live call must show if the models obey the rule.

## Fallback text by cause

The fallback clip now has 2 texts. The cause of the failure selects the text:

| Cause | Stage of the failure | Clip file | Text |
| --- | --- | --- | --- |
| `not_heard` | `stt`, or a failure in the state `LISTENING` | `fallback.pcm` | "Sorry, I didn't catch that, could you repeat?" |
| `agent_error` | `llm`, `tool` or `tts` | `fallback-error.pcm` | "Sorry, I am having trouble on my side. Please try again in a moment." |

A rate limit of all models, a timeout and a provider error are failures of the `llm` stage. Thus they give the cause `agent_error`. Each clip plays with no LLM request.

The constant `AGENT_ERROR_CLIP_TEXT` in `fallback-clip.ts` holds the new text. The function `selectFallbackClipVariant` selects the clip, and the stored text agrees with the audio that plays.

The audio file `apps/server/src/assets/clips/fallback-error.pcm` is not in the repo yet. It needs a live TTS request (see the human steps). Until the file is there, these rules apply:

- At the start, the server logs the warn line `agent_error_clip_missing` with the file name.
- The `not_heard` clip and its text play for each cause.

## Goodbye with no LLM request

If the final transcript of a turn is only a goodbye phrase, the agent plays the goodbye clip and sends no LLM request. The clip is `goodbye.pcm` with the text "Goodbye.". It is already in the repo.

The closed list of phrases is `GOODBYE_ONLY_PHRASES` in `apps/server/src/pipeline/closing-turn.ts`. It has these 18 phrases, in the order of the code:

- `bye`
- `bye bye`
- `bye now`
- `bye for now`
- `bye thanks`
- `bye thank you`
- `goodbye`
- `good bye`
- `ok bye`
- `okay bye`
- `ok goodbye`
- `okay goodbye`
- `thanks bye`
- `thanks bye bye`
- `thanks goodbye`
- `thank you bye`
- `thank you bye bye`
- `thank you goodbye`

The pure function `isGoodbyeOnly` compares the text with the list. These are its rules:

1. If the text has a question mark, the result is false.
2. The function makes the text lower case and changes each punctuation character to a space.
3. It collapses the white space and removes the spaces at the start and the end.
4. The result is true only when the text is an entry of the list.

Thus "Thanks, bye." matches, but "Bye, where is my order?" does not match.

The reducer calls `startGoodbyeReply` for such a turn, and the server logs `goodbye_reply`. Rule G32 in [DESIGN.md](DESIGN.md) changes the end of the turn: the call ends 1.5 s after the clip, with the end reason `user_end_call`. If a new user turn starts in that time, the call continues. A longer goodbye text starts an LLM request as before, and rule G28 applies. The call can also end 1.5 s after the reply of that turn. This occurs when the text is only closing text with a goodbye (`endsWithGoodbye`). The turn must have no tool call, and the reply must have no question mark. The whitelist of rule G32 in DESIGN.md gives all the conditions. Examples are a real STT final and no capture at the end of the playback.

This change is in the reducer, not in the prompt. Thus it applies to each prompt version and to each LLM provider.

## Help search on by default

With a real LLM and `voice-v4`, the help search is on by default. The help search uses the lexical retriever, which needs no model file. The agent can then call `search_help` and give the return policy from a help article.

- `HELP_SEARCH=off` still turns the help search off.
- `HELP_SEARCH=on` turns it on with each prompt version.
- With `voice-v3.3` and no `HELP_SEARCH` value, the help search stays off.
- With the fake or demo LLM, the help search stays off.

The labels of a `voice-v4` call with the help search are `voice-v4+help-v2` and `tools-v5+help-v2`. docs/help-search.md gives the full rules.

## Fewer tokens for each request

`voice-v4` makes each request smaller with 4 changes:

1. A shorter system prompt. The meaning of each rule stays the same.
2. The tool set `tools-v5`. It has shorter tool descriptions and the same argument schemas as `tools-v4`.
3. The context lines after the history. The time line and the known order IDs line go in a second system message, after the history and before the user message. Thus the start of each request stays the same during a call, and a prompt cache of a provider can use it again.
4. A history cap of 600 estimated tokens in place of 1500. An estimated token is 4 characters.

No tokenizer is in the repo. Thus the unit of the measurement is characters, not tokens.

Report command: `pnpm -C packages/evals prompt-size`

The command reads the 119 requests of the 40 conversation recordings (n = 119 requests of 40 scenarios). It builds each request again with `voice-v3.3` and with `voice-v4`. The history, the user message and the tool messages stay the same. The count includes the text of each message, each tool call and the JSON text of each tool definition. The command sends no request and reads no key.

Output of one run on 2026-12-27 (n = 119 requests, unit characters):

```
CONFIG recordings=recordings/conversation files=40 requests=119 unit=characters
SIZE tools=default version=voice-v3.3 n=119 unit=characters mean=2235.4 median=2182.0 min=1957 max=3552
SIZE tools=default version=voice-v4 n=119 unit=characters mean=1610.4 median=1557.0 min=1332 max=2927
CHANGE tools=default n=119 unit=characters mean_change_pct=-28.0
SIZE tools=help+action version=voice-v3.3 n=119 unit=characters mean=3935.4 median=3882.0 min=3657 max=5252
SIZE tools=help+action version=voice-v4 n=119 unit=characters mean=2939.4 median=2886.0 min=2661 max=4256
CHANGE tools=help+action n=119 unit=characters mean_change_pct=-25.3
FIXED tools=default version=voice-v3.3 system_chars=1517 tool_chars=344
FIXED tools=default version=voice-v4 system_chars=967 tool_chars=271
FIXED tools=help version=voice-v3.3 system_chars=1840 tool_chars=785
FIXED tools=help version=voice-v4 system_chars=1241 tool_chars=618
FIXED tools=action version=voice-v3.3 system_chars=2038 tool_chars=759
FIXED tools=action version=voice-v4 system_chars=1340 tool_chars=606
FIXED tools=help+action version=voice-v3.3 system_chars=2361 tool_chars=1200
FIXED tools=help+action version=voice-v4 system_chars=1614 tool_chars=953
HISTORY n=119 unit=estimated_tokens max=431 cap_v3.3=1500 cap_v4=600 over_cap_v4=0
RESULT tools=default n=119 unit=characters before=voice-v3.3 after=voice-v4 mean_before=2235.4 mean_after=1610.4 dropped_turn_requests=0
```

The results are:

- With the default tools, the mean size went from 2235.4 to 1610.4 characters (n = 119 requests). That is a change of -28.0%.
- With both optional tools, the mean size went from 3935.4 to 2939.4 characters (n = 119 requests). That is a change of -25.3%.
- The history cap of 600 removed earlier turns in 0 of the 119 requests. The largest history was 431 estimated tokens (n = 119 requests).
- The `FIXED` lines give the size of each fixed text (n = 1 text for each value). They do not change from request to request.

The default `voice-v4` server has the help search on. Its fixed part has 1241 + 618 characters. The default `voice-v3.3` server has the help search off, with 1517 + 344 characters. Thus the help search costs about the characters that the shorter texts save.

The report measures characters of recorded requests. It does not measure the tokens of a live call. A live call can show the new token count in the `turn_usage` table.

## Go back to voice-v3.3

Set `PROMPT_VERSION=voice-v3.3` in `.env` at the repo root, and start the server again. Then each request of a real LLM has these settings:

- The old system prompt, with the reaction rule of `voice-v3.3`.
- The tool set `tools-v4`.
- The context placement `system_end`: the time line and the order IDs line are at the end of the system prompt.
- The history cap of 1500 estimated tokens.
- The help search is off by default. `HELP_SEARCH=on` turns it on.

The new fallback text and the goodbye clip do not change back. They are not a part of the prompt version.

`PROMPT_VERSION` accepts only `voice-v4` and `voice-v3.3`. If the variable has no value, the server uses `voice-v4`. A different value stops the server start.

## Eval recordings

The constant `EVAL_PROMPT_VERSION` in `packages/evals/src/runner/prompt-version.ts` sets the prompt version of each eval session. Its value is `voice-v3.3`.

The 40 recordings of the conversation set hold `voice-v3.3` requests. Thus the evals replay them with no change, and the keyless CI needs no new recording. The test `packages/evals/src/prompt-size/measure.test.ts` builds each of the 119 recorded requests again with `voice-v3.3` and compares them.

No scenario of the eval sets has a goodbye-only user turn. The test `packages/evals/src/goodbye-only-scenarios.test.ts` makes sure of this. Thus the goodbye clip does not change a recorded turn.

To move the evals to `voice-v4`, change `EVAL_PROMPT_VERSION` to `voice-v4`. Then all 40 recordings are out of date, and a live record run is necessary. The section "Move the evals to voice-v4" of packages/evals/README.md gives the steps.

## Human steps

These steps need Vipin. They need a key or a person who listens.

1. Make the audio file `fallback-error.pcm` of the agent error clip. Put `DEEPGRAM_API_KEY` in the shell, then run `pnpm -C apps/server gen:clips --only fallback_error` from the repo root. The run makes one live TTS request. Listen to the clip, and commit the file if it is correct.
2. Do the live record run of the eval recordings with `voice-v4`. Change `EVAL_PROMPT_VERSION` first, then follow packages/evals/README.md.
3. Do a live call with the default `voice-v4`. Listen to the reactions, the goodbye clip and the new fallback text. Ask for the return policy.
