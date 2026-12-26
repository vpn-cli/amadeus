import { open, stat, type FileHandle } from "node:fs/promises";
import path from "node:path";
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { REFUSALS, refusalBody } from "../abuse/refusal.js";
import { callRecordFileNames } from "./call-recorder.js";

const RecordParamsSchema = z.object({
  id: z.string().uuid(),
});

/** The only file names that `GET /sessions/:id/record/:file` accepts. */
const WAV_FILES = {
  "mic.wav": "mic",
  "agent.wav": "agent",
} as const satisfies Record<string, "mic" | "agent">;

const NOT_FOUND_CODES = new Set(["ENOENT", "ENOTDIR", "EISDIR"]);

function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string" &&
    NOT_FOUND_CODES.has(error.code)
  );
}

function sendBadId(reply: FastifyReply): FastifyReply {
  return reply.code(400).send({
    error: "bad_request",
    message: "Malformed session id",
  });
}

/** Sends the 401 of a session token that is absent or not valid. The body is the same for each cause. */
function sendInvalidToken(reply: FastifyReply): FastifyReply {
  const refusal = REFUSALS.invalid_session_token;
  return reply.code(refusal.status).send(refusalBody(refusal));
}

function sendNotFound(reply: FastifyReply): FastifyReply {
  return reply.code(404).send({
    error: "not_found",
    message: "Call record not found",
  });
}

/**
 * Gives the absolute path of `name` in the record folder, or null if that path
 * is not below the folder.
 */
function pathInFolder(root: string, name: string): string | null {
  const full = path.resolve(root, name);
  const relative = path.relative(root, full);
  if (
    relative === "" ||
    relative.startsWith("..") ||
    path.isAbsolute(relative)
  ) {
    return null;
  }
  return full;
}

/** Gives true if `full` is a regular file. */
async function isFile(full: string): Promise<boolean> {
  try {
    return (await stat(full)).isFile();
  } catch (error) {
    if (isNotFound(error)) {
      return false;
    }
    throw error;
  }
}

/** Opens a regular file for a read, or gives null if it is not there. */
async function openFile(
  full: string,
): Promise<{ readonly handle: FileHandle; readonly size: number } | null> {
  let handle: FileHandle;
  try {
    handle = await open(full, "r");
  } catch (error) {
    if (isNotFound(error)) {
      return null;
    }
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      await handle.close();
      return null;
    }
    return { handle, size: info.size };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/** Sends the bytes of one file of the record folder, or the 404 body. */
async function sendFile(
  reply: FastifyReply,
  full: string,
  contentType: string,
): Promise<FastifyReply> {
  const opened = await openFile(full);
  if (opened === null) {
    return sendNotFound(reply);
  }
  // The stream closes the file handle at its end or when the reply stops.
  return reply
    .code(200)
    .type(contentType)
    .header("content-length", opened.size)
    .send(opened.handle.createReadStream());
}

/**
 * Registers the read-only routes of the call record:
 * `GET /sessions/:id/record` (the JSON file) and
 * `GET /sessions/:id/record/:file` (`mic.wav` or `agent.wav`).
 * Each path comes only from `callRecordFileNames(id)` and the record folder.
 * With `isTokenValid`, each route checks the query parameter `token` after the
 * check of the ID form and before each read of the disk. With no `isTokenValid`,
 * the routes have no token check.
 */
export function registerCallRecordRoutes(
  app: FastifyInstance,
  options: {
    readonly dir: string;
    readonly isTokenValid?: (sessionId: string, token: unknown) => boolean;
  },
): void {
  const root = path.resolve(options.dir);
  const isTokenValid = options.isTokenValid;
  /** Gives false only when a token check is on and the token is not valid. */
  const tokenAccepted = (sessionId: string, query: unknown): boolean => {
    if (isTokenValid === undefined) {
      return true;
    }
    const token =
      typeof query === "object" && query !== null && "token" in query
        ? query.token
        : undefined;
    return isTokenValid(sessionId, token);
  };

  app.get<{ Params: { id: string }; Querystring: { token?: unknown } }>(
    "/sessions/:id/record",
    async (request, reply) => {
      const parsed = RecordParamsSchema.safeParse(request.params);
      if (!parsed.success) {
        return sendBadId(reply);
      }
      if (!tokenAccepted(parsed.data.id, request.query)) {
        return sendInvalidToken(reply);
      }
      const names = callRecordFileNames(parsed.data.id);
      const manifest = pathInFolder(root, names.manifest);
      if (manifest === null) {
        return sendNotFound(reply);
      }
      return sendFile(reply, manifest, "application/json; charset=utf-8");
    },
  );

  app.get<{ Params: { id: string; file: string }; Querystring: { token?: unknown } }>(
    "/sessions/:id/record/:file",
    async (request, reply) => {
      const parsed = RecordParamsSchema.safeParse({ id: request.params.id });
      if (!parsed.success) {
        return sendBadId(reply);
      }
      // The token check comes before the check of the file name.
      if (!tokenAccepted(parsed.data.id, request.query)) {
        return sendInvalidToken(reply);
      }
      const file = request.params.file;
      if (!Object.hasOwn(WAV_FILES, file)) {
        return sendNotFound(reply);
      }
      const stream = WAV_FILES[file as keyof typeof WAV_FILES];
      const names = callRecordFileNames(parsed.data.id);
      const manifest = pathInFolder(root, names.manifest);
      const wav = pathInFolder(root, names[stream]);
      if (manifest === null || wav === null) {
        return sendNotFound(reply);
      }
      // The JSON file is written last, so a WAV file without it is not complete.
      if (!(await isFile(manifest))) {
        return sendNotFound(reply);
      }
      return sendFile(reply, wav, "audio/wav");
    },
  );
}
