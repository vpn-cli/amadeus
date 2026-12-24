import { createReadStream, lstatSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

/** One file of the built web client, read one time at the start of the server. */
export interface WebClientFile {
  /** Key of the map: "/" + the path below the folder, with "/" between the parts. */
  readonly urlPath: string;
  /** Absolute path of the file on the disk. */
  readonly filePath: string;
  /** Size of the file in bytes. */
  readonly size: number;
  readonly contentType: string;
  readonly cacheControl: string;
}

const OCTET_STREAM = "application/octet-stream";
const IMMUTABLE = "public, max-age=31536000, immutable";
const NO_CACHE = "no-cache";

const CONTENT_TYPES: ReadonlyMap<string, string> = new Map([
  [".html", "text/html; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".map", "application/json; charset=utf-8"],
  [".txt", "text/plain; charset=utf-8"],
  [".svg", "image/svg+xml"],
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".gif", "image/gif"],
  [".ico", "image/x-icon"],
  [".woff", "font/woff"],
  [".woff2", "font/woff2"],
  [".wasm", "application/wasm"],
]);

/** Gives the content type for the extension of a file name. The case of the extension is ignored. */
export function contentTypeFor(fileName: string): string {
  const extension = path.extname(fileName).toLowerCase();
  return CONTENT_TYPES.get(extension) ?? OCTET_STREAM;
}

/**
 * Reads the folder of the built web client and its subfolders one time.
 * It skips names that start with ".", and it takes regular files only (no symbolic link).
 * It throws when the folder is absent, is not a folder, or has no index.html at its top level.
 */
export function indexWebClientDir(dir: string): ReadonlyMap<string, WebClientFile> {
  const root = path.resolve(dir);
  let isFolder = false;
  try {
    isFolder = statSync(root).isDirectory();
  } catch {
    isFolder = false;
  }
  if (!isFolder) {
    throw new Error(`WEB_CLIENT_DIR is not a folder: ${root}`);
  }

  const files = new Map<string, WebClientFile>();
  const walk = (folder: string): void => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) {
        continue;
      }
      const filePath = path.join(folder, entry.name);
      if (entry.isDirectory()) {
        walk(filePath);
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      const urlPath = "/" + path.relative(root, filePath).split(path.sep).join("/");
      files.set(urlPath, {
        urlPath,
        filePath,
        size: lstatSync(filePath).size,
        contentType: contentTypeFor(entry.name),
        cacheControl: urlPath.startsWith("/assets/") ? IMMUTABLE : NO_CACHE,
      });
    }
  };
  walk(root);

  if (!files.has("/index.html")) {
    throw new Error(`WEB_CLIENT_DIR has no file index.html at its top level: ${root}`);
  }
  return files;
}

/** Gives the key of the map for the URL of a request, or null when the path is not valid. */
function lookupKey(url: string): string | null {
  const queryStart = url.indexOf("?");
  const rawPath = queryStart === -1 ? url : url.slice(0, queryStart);
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  return decoded === "/" ? "/index.html" : decoded;
}

/**
 * Adds GET "/*" (and its HEAD route) for the files of the map. The map is the only
 * source of files, so a path outside the map (also a path with "..") gives the 404 of Fastify.
 * The route has no abuse guard.
 */
export function registerWebClient(
  app: FastifyInstance,
  files: ReadonlyMap<string, WebClientFile>,
): void {
  app.get("/*", (request: FastifyRequest, reply: FastifyReply) => {
    const key = lookupKey(request.url);
    const file = key === null ? undefined : files.get(key);
    if (file === undefined) {
      reply.callNotFound();
      return;
    }
    reply
      .code(200)
      .header("content-type", file.contentType)
      .header("content-length", String(file.size))
      .header("cache-control", file.cacheControl)
      .header("x-content-type-options", "nosniff")
      .send(createReadStream(file.filePath));
  });
}
