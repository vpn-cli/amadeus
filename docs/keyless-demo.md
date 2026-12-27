# Keyless demo

The keyless demo is a support call that needs no API key, no `.env` file and no network. It is for the first run of a reviewer.

The demo uses the real Silero VAD, the real session runtime and the real tool executor with the seeded orders. Only STT, LLM and TTS are fakes. Each turn shows a user caption, an agent caption and the turn metrics. The server saves the transcript.

## Start with pnpm

Run one of these commands from the repo root.

PowerShell:

```powershell
$env:VOICE_ADAPTERS="demo"; $env:VOICE_MODE="agent"; pnpm dev
```

Bash:

```bash
VOICE_ADAPTERS=demo VOICE_MODE=agent pnpm dev
```

Then open http://127.0.0.1:5173 in Chrome and click Start Call. Speak one short sentence for each turn, then wait for the agent reply.

The demo needs no API key, no `.env` file and no network. The demo selection does not read a key.

## Start with Docker

The file `compose.yaml` starts the image with the setting `VOICE_ADAPTERS: demo`. It also sets `VOICE_MODE: agent` and `VAD_PROVIDER: silero`. Run this command from the repo root:

```bash
docker compose up --detach --wait
```

Then open http://127.0.0.1:8787 in Chrome and click Start Call. The file `compose.yaml` has no variable substitution and no env_file, so a local `.env` file changes nothing. For the build, the volume and the stop of the container, see [container.md](container.md).

## The script

The demo script is the data file `apps/server/config/demo-script.json`. It has 5 user lines. Each end of speech gives the next line as the user text.

| Line | User line | Agent reply |
| --- | --- | --- |
| 1 | Hello. I need help with an order. | Hello. I can check the status of an order. Please tell me the order number. |
| 2 | What is the status of order 1042? | Order 1042 is in transit with BlueDart. Your Wireless Headphones should arrive tomorrow by 6 PM. |
| 3 | When will it arrive? | Order 1042 should arrive tomorrow by 6 PM. |
| 4 | Which carrier has it? | The carrier of order 1042 is BlueDart. |
| 5 | Thank you. That is all. | You are welcome. Goodbye. |

Line 2 names the seeded order 1042. It causes one `get_order_status` tool call with the order ID 1042. The reply of line 2 names the status from the tool result.

Lines 3 and 4 do not name an order. Their replies use the tool result of turn 2, which is in the history of the call.

Line 5 ends with a goodbye phrase (rule G28 in [DESIGN.md](DESIGN.md)), and its reply has no question mark. Thus the server ends the call 1.5 s after the reply of line 5, with the end reason `user_end_call` (rule G32). If you interrupt that reply or start a new turn in that time, the call stays open. Then the script starts again at line 1, and the next turn gets the text of line 1.

Each call starts at line 1, because each call gets new demo adapters.

## Real and fake parts

| Part | Real or fake | What it does in the demo |
| --- | --- | --- |
| VAD | Real | The Silero VAD model `apps/server/src/assets/models/silero_vad.onnx` finds the start and the end of speech. |
| Session runtime | Real | The runtime of the server runs each turn and records the turn metrics. |
| Tool executor | Real | The tool executor runs `get_order_status` on the seeded orders. |
| Saved transcript | Real | The server saves the turns, the tool call and the metrics. `GET /sessions/:id` gives the rows. |
| STT | Fake: `demo-stt` | Each end of speech gives the next script line. |
| LLM | Fake: `demo-llm` | A fixed rule selects the tool call and the reply. It is not a language model. |
| TTS | Fake: `demo-tts` | It gives a tone. The tone length follows the length of the reply text. |

The demo STT does not read the words of the user: each end of speech gives the next script line. Thus the words that you speak do not change the user text.

The agent voice of the demo is a tone. The length of the tone follows the number of characters of the reply. Thus the caption and the audio end at about the same time.

The rule of `demo-llm` has these parts:

- If the user text has an order ID, the first request gives a `get_order_status` tool call with that ID.
- The follow-up request gives a reply that names the status from the tool result.
- A question about the arrival or the carrier uses the newest found order of an earlier tool result in the call.
- A reply is never a copy of the tool result JSON, and it has 40 words or fewer.

## Variables

- `VOICE_ADAPTERS=demo` selects the demo. The default value `fake` does not change.
- With `VOICE_ADAPTERS=fake`, the server keeps the fake adapters, as before the demo.
- The demo ignores VAD_PROVIDER, STT_PROVIDER, LLM_PROVIDER and TTS_PROVIDER. The demo selection wins over each of these variables.
- If one of these variables has a value, the server writes the warn log `demo_ignores_provider_vars` with the names of the variables. The server does not stop.
- The value `silero` of VAD_PROVIDER agrees with the demo, so it gives no warn log.
- A value that is not valid, for example `STT_PROVIDER=bogus`, stops the start, as with `fake`.

## Tests

The tests need no API key and make no network call.

- `apps/server/src/runtime/keyless-demo.int.test.ts` is the proof test. It streams `fixtures/audio/speech-normal.wav` (4 turns) through the real Silero VAD and the demo adapters.
- The proof test asserts the user texts of lines 1 to 4 and the 4 replies. It also asserts one `get_order_status` call with the seeded result, and the rows of `GET /sessions/:id`.
- `apps/server/src/adapters/factory.demo.test.ts` tests the selection of the demo, the warn log and the default `fake`.
- The files `demo-script.test.ts`, `demo-stt.test.ts`, `demo-llm.test.ts` and `demo-tts.test.ts` in `apps/server/src/adapters/fakes/` test each fake. They also test the abort of a demo LLM request and a demo TTS turn.
- `apps/server/src/container/compose-demo.test.ts` tests the demo setting of `compose.yaml`.

Run the proof test from the repo root with `pnpm -C apps/server exec vitest run src/runtime/keyless-demo.int.test.ts`.

## Limits

- The agent voice is a tone, not speech.
- The demo has no speech recognition. The user text comes from the script, not from the words of the user.
- The rule knows only the status, the arrival and the carrier of an order.
- The turn metrics show the delays of the fakes, not the delays of a provider.
- The demo has no local STT, LLM or TTS model. A local open-source model is a later option in section 14 of [ROADMAP.md](ROADMAP.md).

## Licences

| Component | Licence |
| --- | --- |
| Silero VAD model (https://github.com/snakers4/silero-vad) | Silero VAD has the MIT licence. |
| onnxruntime-node | onnxruntime-node has the MIT licence. |

The demo adds no dependency. The 2 components were in the repo before the demo.

## Human steps

1. Voice check with pnpm. Start the demo with the Bash or the PowerShell command. Speak 5 turns. Listen to each tone and compare its end with the end of the caption. Reason: only a person can listen.
2. Container run with Docker. Run `docker compose up --detach --wait`, then make a call at http://127.0.0.1:8787. Reason: the Docker daemon of the development machine does not run.
