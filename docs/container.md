# Container

One container image runs the server. The server gives the API, the WebSocket `/ws/voice` and the built web client from one origin. This doc describes the build, the run, the variables and the volume of the image.

## Files

| File | Job |
| --- | --- |
| `Dockerfile` | Builds the image in 4 stages. |
| `.dockerignore` | Keeps secrets, dependencies, local databases and private notes out of the build context. |
| `compose.yaml` | Starts the image with the keyless demo adapters, a volume and a health check. |
| `scripts/container-smoke.sh` | Sends requests to a server that runs, and prints one line for each check. |
| `.github/workflows/ci.yml` | The job `container` builds the image and starts a container on each pull request. |
| `apps/server/src/static/web-client.ts` | Gives the files of the built web client from the folder in `WEB_CLIENT_DIR`. |
| `apps/server/src/static/web-client.test.ts` | Tests the static files with Fastify inject and a temporary folder. |
| `apps/server/src/container/dockerfile.test.ts` | Tests the rules of the `Dockerfile` and `.dockerignore`. It compares the versions with `.nvmrc` and the CI workflow. |
| `apps/server/src/container/embeddings-image.test.ts` | Tests the build argument `HELP_EMBEDDINGS`, the model folder in `.dockerignore` and `.gitignore`, and the CI build. |
| `apps/server/scripts/download-embeddings-model.ts` | Downloads the files of the embeddings model and checks the size and the SHA-256 of each file. |
| `apps/server/src/container/compose.test.ts` | Tests the adapters, the volume, the health check and the stop period of `compose.yaml`. |

## Build

Run this command from the repo root:

```bash
docker build --tag amadeus:local .
```

The `Dockerfile` has 4 stages:

| Stage | Job |
| --- | --- |
| `base` | Starts from the Node image, installs pnpm and copies the source of the build context. |
| `build` | Installs all dependencies with `--frozen-lockfile` and builds apps/web. |
| `server-deps` | Installs only the dependencies of the server and of its workspace packages, with `--frozen-lockfile`. |
| `runtime` | The image that runs. It holds the server, its dependencies and the built web client. |

The image uses Node 24.24.0, the version in `.nvmrc`. It uses pnpm 12.23.0, the same version as the CI workflow. A test compares these versions.

The stage `build` runs `RUN pnpm install --frozen-lockfile`. The stage `server-deps` runs this install:

```dockerfile
RUN pnpm install --frozen-lockfile --filter "@amadeus/server..."
```

So the image uses the exact versions of the lockfile.

The stage `runtime` starts again from `FROM node:${NODE_VERSION}-bookworm-slim`. It has these properties:

- It is a Debian slim image. Debian is necessary, because onnxruntime-node needs glibc.
- It has no pnpm.
- It copies no file directly from the build context. It copies files only from the stages `server-deps` and `build`.
- The image has no `.env` file.
- The `USER node` instruction makes the server run as the user node, not as root.
- It has no `VOLUME` instruction, because Railway does not build a Dockerfile with this instruction. A test makes sure that the instruction stays out.
- The command is `CMD ["node", "--import", "tsx", "src/main.ts"]` in the folder /app/apps/server.

There is no compiled build of the server. tsx runs the TypeScript source.

### Build argument HELP_EMBEDDINGS

The build argument `HELP_EMBEDDINGS` adds the files of the embeddings model to the image. The help search uses this model when `HELP_RETRIEVER=minilm`. The argument has 2 values:

| Value | Result |
| --- | --- |
| `off` (default) | The build does not download the model. The default build makes no request to huggingface.co. |
| `minilm` | The stage `server-deps` runs `pnpm -C apps/server model:embeddings` after the install. |

A different value stops the build with an error. To build the image with the model, run this command from the repo root:

```bash
docker build --build-arg HELP_EMBEDDINGS=minilm --tag amadeus:local .
```

The download gets 2 files from huggingface.co at a pinned commit. It checks the size and the SHA-256 of each file. If a check fails, the build stops. The files go to apps/server/models/minilm-l6-v2-int8/ in the image. The `.dockerignore` file excludes the local folder apps/server/models, and `.gitignore` also lists it. The CI job `container` uses the default build.

The `.dockerignore` file excludes `.env` files at each level, node_modules, handoff/ and local databases. It also excludes dist folders, `.git`, docs and fixtures.

### Build argument TURN_DETECTOR_MODEL

The build argument `TURN_DETECTOR_MODEL` adds the Smart Turn v3.2 model file to the image. The turn detector reads this file when `TURN_DETECTOR=smart-turn`. The argument has 2 values:

| Value | Result |
| --- | --- |
| `off` (default) | The build does not download the model. The default build makes no request to huggingface.co. |
| `smart-turn` | The stage `server-deps` runs `pnpm -C apps/server model:smart-turn` after the step of `HELP_EMBEDDINGS`. |

A different value stops the build with exit code 1 and the message `TURN_DETECTOR_MODEL must be off or smart-turn`. To build the image with the model, run this command from the repo root:

```bash
docker build --build-arg TURN_DETECTOR_MODEL=smart-turn --tag amadeus:local .
```

The download gets 1 file from huggingface.co at a pinned commit. It checks the size of 8679182 bytes and the SHA-256 of the file. If a check fails, the build stops. The file goes to apps/server/models/smart-turn/ in the image. This folder holds the default path of `SMART_TURN_MODEL_PATH`.

The default build has no model file. If such an image runs with `TURN_DETECTOR=smart-turn`, the server starts and writes the warn line `smart_turn_model_missing`. Then each call uses the fixed wait. The CI job `container` uses the default build. The doc [smart-turn-adapter.md](smart-turn-adapter.md) describes the adapter.

No real build with `TURN_DETECTOR_MODEL=smart-turn` was done on 2026-12-28, because the Docker engine did not run on the machine. This build is a human step.

## Run

The file `compose.yaml` starts the image with the keyless demo adapters for STT, LLM and TTS, and the local Silero VAD model. Each user turn gets the next line of a fixed demo script, not the text that the person speaks. The run needs no API key. The file has no variable substitution and no env_file, so a local `.env` file changes nothing.

Start the container from the repo root:

```bash
docker compose up --detach --wait
```

If the image `amadeus:local` is absent, this command builds it first. The `--wait` option waits until the health check on GET `/readyz` gives 200.

The server is at http://127.0.0.1:8787. The port is open on 127.0.0.1 only.

Run the smoke script:

```bash
bash scripts/container-smoke.sh http://127.0.0.1:8787
```

The script prints a `PASS:` line for GET `/readyz`, GET `/healthz`, GET `/` and the script of the web client. The last line is `SMOKE PASS`. If a check fails, the script prints a `FAIL:` line and exits with code 1.

Other commands:

| Command | Result |
| --- | --- |
| `docker compose logs` | Shows the log of the server. |
| `docker compose stop` | Stops the container with SIGTERM. The container stays. |
| `docker compose down` | Removes the container. The volume stays. |

## Variables

| Variable | Value | Set by | Meaning |
| --- | --- | --- | --- |
| `NODE_ENV` | `production` | image | The mode of Node. |
| `HOST` | `0.0.0.0` | image | The address where the server listens. |
| `PORT` | `8787` | image | The port of the server. |
| `DATABASE_PATH` | `/data/amadeus.db` | image | The SQLite database file in the volume. |
| `WEB_CLIENT_DIR` | `/app/apps/web/dist` | image | The folder of the built web client. |
| `VOICE_MODE` | `agent` | compose.yaml | The server runs the voice agent. |
| `VOICE_ADAPTERS` | `demo` | compose.yaml | The keyless demo adapters for STT, LLM and TTS. They make no provider call. |
| `VAD_PROVIDER` | `silero` | compose.yaml | The local Silero VAD model. |
| `SHUTDOWN_DRAIN_MS` | `15000` | compose.yaml | The maximum wait in ms for the open calls after SIGTERM. |

`WEB_CLIENT_DIR` is the only new variable. The file `.env.example` lists it.

- With no value of `WEB_CLIENT_DIR`, the server gives no static file.
- A relative value starts at the repo root.
- If the folder is absent or has no index.html, the server does not start.

You can set the other variables of the server in the same way. See `.env.example` and docs/abuse-protection.md.

An empty value replaces the value of the image. For example, an empty `WEB_CLIENT_DIR` gives no static file. An empty `HOST` gives the default 127.0.0.1, and then the published port does not reach the server.

## Volume

The database is in the folder `/data` of the container. The `compose.yaml` file mounts the named volume `amadeus-data` at `/data`.

- The database file is `/data/amadeus.db`.
- SQLite also writes the files `/data/amadeus.db-wal` and `/data/amadeus.db-shm` there.
- The user of the `USER node` instruction owns the folder `/data`.

The image has no `VOLUME` instruction. When Docker mounts a new empty named volume, it copies the folder `/data` of the image and its owner into the volume. Thus the user node can write to the volume `amadeus-data`. The CI job `container` starts the server with this volume. A container with no volume keeps the database in its own file system. Then `docker rm` removes the database.

`docker compose down` keeps the volume and the database. This command removes the volume and the database:

```bash
docker compose down --volumes
```

## Web client

The server reads the folder of `WEB_CLIENT_DIR` one time at the start. A file that you add later gives 404.

- GET `/` gives index.html.
- The files below `/assets/` get `cache-control: public, max-age=31536000, immutable`.
- The other files get `cache-control: no-cache`.
- The server gives no file whose name starts with ".".
- An unknown path gives 404.
- The API routes and `/ws/voice` come first. A file with the same path as a route does not replace the route.
- The abuse limits do not apply to the static files.

The web client calls `/sessions` and `/ws/voice` on its own origin. When `ALLOWED_ORIGINS` has a value, it must contain the origin of the page.

To examine the static files without Docker, do these steps from the repo root:

1. Run the `build` script of apps/web. It writes the folder apps/web/dist.
2. Set `WEB_CLIENT_DIR=apps/web/dist` in the shell.
3. Start the server with the `start` script of apps/server.
4. Run `bash scripts/container-smoke.sh http://127.0.0.1:8787` in a different shell.

## Stop

`docker compose stop` sends SIGTERM to the server. Then the server does these steps:

1. It gives 503 at `/readyz` and accepts no new session.
2. It waits a maximum of `SHUTDOWN_DRAIN_MS` for the open calls.
3. It closes the app with a limit of 5 s.
4. It exits with code 0.

If the close fails or takes more than 5 s, the exit code is 1.

`SHUTDOWN_DRAIN_MS` is 15 s in `compose.yaml`. With no value, it is 0. The value `stop_grace_period: 30s` is longer than 15 s + 5 s. If `SHUTDOWN_DRAIN_MS` becomes larger, `stop_grace_period` must also become larger. After the stop period, Docker kills the container.

## CI job

The job `container` in `.github/workflows/ci.yml` runs on each pull request and on each push to main. It has a time limit of 20 minutes. Its steps are in this sequence:

1. Checkout.
2. Check the compose file with `docker compose -f compose.yaml config --quiet`.
3. Build the image with `docker build --tag amadeus:local .`.
4. Make sure that the user of the image is not root.
5. Make sure that the image has no `.env` file below /app and /data.
6. Run the smoke script of the Silero worker pool in the image with `docker run --rm --entrypoint node amadeus:local --import tsx scripts/vad-pool-smoke.ts --workers=2`.
7. Start the container with `docker compose up --detach --no-build --wait --wait-timeout 120`.
8. Run `bash scripts/container-smoke.sh http://127.0.0.1:8787`.
9. Stop the container with `docker compose stop` and make sure that its exit code is 0.
10. Show the log of the container, also after a failure.
11. Remove the container and the volume with `docker compose down --volumes`, also after a failure.

The job uses no secret and no API key. It pushes no image.

## Known limits

- No agent built or ran the image on the development machine. The CI job is the only check of the image.
- The image has the dev dependencies of the server, because tsx runs the TypeScript source.
- CI builds the image for linux/amd64 only.
- The container has no HTTPS. A browser gives the mic only to http://127.0.0.1, http://localhost or an HTTPS page.
- No image is pushed to a registry.
- The session token and the host of the public demo are not part of this work. [deploy-railway.md](deploy-railway.md) gives the steps to deploy the image to Railway Free.

## Human steps

1. A local run with Docker. Run these commands from the repo root:

   ```bash
   docker compose up --detach --wait
   bash scripts/container-smoke.sh http://127.0.0.1:8787
   docker compose stop
   docker compose ps --all
   docker compose down
   ```

   Expected: the smoke script prints `SMOKE PASS` as its last line. Before the stop, open http://127.0.0.1:8787 and make a call. The demo agent answers with a caption and a tone. After the stop, `docker compose ps --all` shows `Exited (0)`. Reason: the Docker daemon of the development machine does not run, and only a human can listen.
2. A run with real adapters. The image `amadeus:local` from step 1 is necessary. Set `DEEPGRAM_API_KEY` and `GROQ_API_KEY` in the shell. Then run this command:

   ```bash
   docker run --rm --name amadeus-real --publish 127.0.0.1:8787:8787 --volume amadeus-real-data:/data --env VOICE_MODE=agent --env VOICE_ADAPTERS=real --env DEEPGRAM_API_KEY --env GROQ_API_KEY amadeus:local
   ```

   An `--env NAME` option with no value copies the value from the shell. So no key is in a file of the image. Warning: do not use `--env-file .env`, because a line with no value (for example `WEB_CLIENT_DIR=`) replaces the value of the image. Expected: open http://127.0.0.1:8787, make a call and listen to the voice of the agent. Stop the container with `docker stop amadeus-real`. Reason: the step needs keys, makes live calls to Deepgram and Groq, and a human must listen to the voice.
