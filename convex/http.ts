import { httpRouter } from "convex/server";
import { httpAction, env } from "./_generated/server";
import { internal } from "./_generated/api";
import { authComponent, createAuth } from "./auth";
import {
  INGEST_EXTENSIONS,
  MAX_FILE_BYTES,
  extensionOf,
  isJunkPath,
  sanitizeRelPath,
  uploadUpsertFields,
} from "./lib/ingestionClassify";
import { parsePdFilename } from "../shared/pdFilename";

const http = httpRouter();

authComponent.registerRoutes(http, createAuth);

/** Constant-time-ish comparison — no early exit on first mismatched byte. */
function keysMatch(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * The uploader's bearer key check, shared by every /ingestion route: null
 * when the request may go on, else the response to send.
 */
function uploaderKeyRefusal(req: Request): Response | null {
  const configured = env.INGEST_API_KEY?.trim();
  if (!configured || configured.length < 32) {
    return Response.json({ error: "Upload intake is not configured" }, { status: 503 });
  }
  const auth = req.headers.get("Authorization") ?? "";
  const presented = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!presented || !keysMatch(presented, configured)) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  return null;
}

/**
 * The largest JSON body an uploader route reads. A full check call (500
 * files with long paths) is well under it; anything larger is refused with
 * 413 before it is parsed, so no oversized value ever reaches a function.
 */
const JSON_BODY_MAX_BYTES = 2 * 1024 * 1024;
/** The longest text one field of an uploader route's JSON may hold. */
const JSON_TEXT_MAX_CHARS = 128 * 1024;

function bodyTooLarge(): Response {
  return Response.json({ error: "Request too large: send fewer files at once" }, { status: 413 });
}

/**
 * A JSON request body: the object, null when it is not a JSON object, or a
 * 413 response when it is larger than JSON_BODY_MAX_BYTES.
 */
async function jsonBody(req: Request): Promise<Record<string, unknown> | null | Response> {
  const declared = Number(req.headers.get("Content-Length") ?? "");
  if (Number.isFinite(declared) && declared > JSON_BODY_MAX_BYTES) return bodyTooLarge();
  let bytes: ArrayBuffer;
  try {
    bytes = await req.arrayBuffer();
  } catch {
    return null;
  }
  if (bytes.byteLength > JSON_BODY_MAX_BYTES) return bodyTooLarge();
  try {
    const body: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return body !== null && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function badRequest(error: string): Response {
  return Response.json({ error }, { status: 400 });
}

/** A text field of an uploader route's JSON, no longer than JSON_TEXT_MAX_CHARS. */
const isString = (value: unknown): value is string =>
  typeof value === "string" && value.length <= JSON_TEXT_MAX_CHARS;
const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** An array of objects of at most `max` items, each passing `check`, or an error message. */
function listOf<T>(value: unknown, max: number, what: string, check: (item: Record<string, unknown>) => T | null): T[] | string {
  if (!Array.isArray(value)) return `Expected "${what}" to be a list`;
  if (value.length > max) return `Send at most ${max} ${what} at once`;
  const items: T[] = [];
  for (const item of value) {
    const checked = isObject(item) ? check(item) : null;
    if (checked === null) return `A "${what}" entry is not in the expected shape`;
    items.push(checked);
  }
  return items;
}

/** The optional run id an uploader names its run with. */
function batchKeyOf(body: Record<string, unknown>): string | undefined | null {
  if (body.batchKey === undefined) return undefined;
  return isString(body.batchKey) && body.batchKey.trim().length > 0 && body.batchKey.length <= 200 ? body.batchKey : null;
}

const SKIP_REASONS = new Set([
  "file_type",
  "too_large",
  "empty",
  "junk",
  "unreadable",
  "upload_failed",
  "refused",
  "in_deleted",
  "excluded_folder",
  "read_failed",
]);
type SkipReason =
  | "file_type"
  | "too_large"
  | "empty"
  | "junk"
  | "unreadable"
  | "upload_failed"
  | "refused"
  | "in_deleted"
  | "excluded_folder"
  | "read_failed";

// ─── The desktop uploader at real scale (2026-12-10) ────────────────────────
// JSON routes with the same bearer key. The uploader asks which files are
// already here by path, size and modified time before it hashes or sends
// anything (/ingestion/check), gets upload URLs and sends the bytes straight
// to storage several at a time (/ingestion/upload-url), stages what it sent
// (/ingestion/stage) and says which files it did not take in and why
// (/ingestion/skips). Staging is the Import page's own (ingestion.stageOne):
// files land in Import for an admin to review, never in the Brain, a
// company or a project. `batchKey` names the uploader's run, so its files
// join one batch; without it the quiet-gap batch holds as before.

/** Files one check or stage call may name, and URLs one call may ask for. */
const CHECK_FILES_MAX = 500;
const STAGE_FILES_MAX = 50;
const UPLOAD_URLS_MAX = 25;
const SKIPS_MAX = 200;

http.route({
  path: "/ingestion/check",
  method: "POST",
  handler: httpAction(async (ctx, req) => {
    const refusal = uploaderKeyRefusal(req);
    if (refusal) return refusal;
    const body = await jsonBody(req);
    if (body instanceof Response) return body;
    if (!body) return badRequest("Expected a JSON object");
    const files = listOf(body.files, CHECK_FILES_MAX, "files", (file) =>
      isString(file.path) && isNumber(file.size) && isNumber(file.mtime) && (file.hash === undefined || isString(file.hash))
        ? { path: file.path, size: file.size, mtime: file.mtime, ...(isString(file.hash) ? { hash: file.hash } : {}) }
        : null
    );
    if (typeof files === "string") return badRequest(files);
    const results = await ctx.runQuery(internal.ingestion.uploaderCheck, { files });
    return Response.json({ results }, { status: 200 });
  }),
});

http.route({
  path: "/ingestion/upload-url",
  method: "POST",
  handler: httpAction(async (ctx, req) => {
    const refusal = uploaderKeyRefusal(req);
    if (refusal) return refusal;
    const body = await jsonBody(req);
    if (body instanceof Response) return body;
    const count = body?.count;
    if (!isNumber(count) || !Number.isInteger(count) || count < 1 || count > UPLOAD_URLS_MAX) {
      return badRequest(`Ask for 1 to ${UPLOAD_URLS_MAX} upload URLs`);
    }
    const urls: string[] = [];
    for (let i = 0; i < count; i++) urls.push(await ctx.storage.generateUploadUrl());
    return Response.json({ urls }, { status: 200 });
  }),
});

http.route({
  path: "/ingestion/stage",
  method: "POST",
  handler: httpAction(async (ctx, req) => {
    const refusal = uploaderKeyRefusal(req);
    if (refusal) return refusal;
    const body = await jsonBody(req);
    if (body instanceof Response) return body;
    if (!body) return badRequest("Expected a JSON object");
    const batchKey = batchKeyOf(body);
    if (batchKey === null) return badRequest("batchKey must be a short text");
    const files = listOf(body.files, STAGE_FILES_MAX, "files", (file) =>
      isString(file.path) &&
      isNumber(file.size) &&
      isNumber(file.mtime) &&
      isString(file.hash) &&
      (file.storageId === undefined || isString(file.storageId))
        ? {
            path: file.path,
            size: file.size,
            mtime: file.mtime,
            hash: file.hash,
            ...(isString(file.storageId) ? { storageId: file.storageId } : {}),
          }
        : null
    );
    if (typeof files === "string") return badRequest(files);
    const outcomes = await ctx.runMutation(internal.ingestion.stageUploaderFiles, {
      ...(batchKey ? { batchKey } : {}),
      files,
    });
    const results = outcomes.map((outcome) => ({
      path: outcome.path,
      outcome: outcome.outcome === "already_here" ? ("unchanged" as const) : outcome.outcome,
      ...(outcome.reason ? { reason: outcome.reason } : {}),
    }));
    return Response.json({ results }, { status: 200 });
  }),
});

http.route({
  path: "/ingestion/skips",
  method: "POST",
  handler: httpAction(async (ctx, req) => {
    const refusal = uploaderKeyRefusal(req);
    if (refusal) return refusal;
    const body = await jsonBody(req);
    if (body instanceof Response) return body;
    if (!body) return badRequest("Expected a JSON object");
    const batchKey = batchKeyOf(body);
    if (batchKey === null) return badRequest("batchKey must be a short text");
    const skips = listOf(body.skips, SKIPS_MAX, "skips", (skip) =>
      isString(skip.path) &&
      isString(skip.reason) &&
      SKIP_REASONS.has(skip.reason) &&
      (skip.size === undefined || isNumber(skip.size)) &&
      (skip.detail === undefined || isString(skip.detail))
        ? {
            path: skip.path,
            reason: skip.reason as SkipReason,
            ...(isNumber(skip.size) ? { size: skip.size } : {}),
            ...(isString(skip.detail) ? { detail: skip.detail } : {}),
          }
        : null
    );
    if (typeof skips === "string") return badRequest(skips);
    const recorded = await ctx.runMutation(internal.ingestion.recordUploaderSkips, {
      ...(batchKey ? { batchKey } : {}),
      skips,
    });
    return Response.json({ recorded }, { status: 200 });
  }),
});

// ─── Path B: crawler upload intake (BNH-17) ─────────────────────────────────
// scripts/onedrive-crawler.mjs walks a locally synced OneDrive folder and
// POSTs one file per request. Server never trusts the client: bearer key,
// path sanitization, extension allowlist, and size cap are all re-checked
// here, and classification happens server-side. Uploads land as staged
// ingestionItems (pending admin review) — never directly in the Brain.
http.route({
  path: "/ingestion/upload",
  method: "POST",
  handler: httpAction(async (ctx, req) => {
    const refusal = uploaderKeyRefusal(req);
    if (refusal) return refusal;

    const url = new URL(req.url);
    const relPath = sanitizeRelPath(url.searchParams.get("path") ?? "");
    const mtimeRaw = Number(url.searchParams.get("mtime") ?? "");
    const claimedHash = (url.searchParams.get("hash") ?? "").trim().toLowerCase();
    const baseName = relPath ? relPath.split("/").pop()! : "";
    const allowSingleSegment = Boolean(relPath && relPath.split("/").length === 1 && parsePdFilename(baseName));
    if (!relPath || (relPath.split("/").length < 2 && !allowSingleSegment)) {
      return Response.json(
        { error: "Invalid or missing ?path (expected Client/Fiscal year/.../file or a scheme-named PD)" },
        { status: 400 }
      );
    }
    if (!/^[a-f0-9]{64}$/.test(claimedHash)) {
      return Response.json(
        { error: "Missing ?hash (sha256 hex of file bytes)" },
        { status: 400 }
      );
    }
    if (isJunkPath(relPath)) {
      return Response.json(
        { skipped: true, reason: "system or hidden file" },
        { status: 200 }
      );
    }
    const name = baseName;
    if (!INGEST_EXTENSIONS.has(extensionOf(name))) {
      return Response.json(
        { skipped: true, reason: "unsupported file type" },
        { status: 200 }
      );
    }

    const bytes = await req.arrayBuffer();
    if (bytes.byteLength === 0) {
      return Response.json({ error: "Empty body" }, { status: 400 });
    }
    if (bytes.byteLength > MAX_FILE_BYTES) {
      return Response.json(
        { skipped: true, reason: "file too large" },
        { status: 200 }
      );
    }
    // Never trust the client's hash: recompute from the received bytes. The
    // claimed hash is only an integrity check on the upload itself — a
    // mismatch means corruption in transit (or a lying client) and would
    // otherwise poison content dedupe.
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const hash = [...new Uint8Array(digest)]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    if (hash !== claimedHash) {
      return Response.json(
        { error: "Body does not match ?hash — upload corrupted?" },
        { status: 400 }
      );
    }

    // The same fields the Import page's drop stages (uploadUpsertFields).
    // The uploader sends no person or batch: the server groups its files
    // into one batch by the quiet gap between them (2026-11-12).
    const fields = uploadUpsertFields(relPath, bytes.byteLength, mtimeRaw, hash);
    const itemId = await ctx.runMutation(internal.ingestion.upsertDiscoveredItem, {
      ...fields,
      via: "uploader",
      resumeMissingBytes: true,
    });
    if (itemId === null) {
      // Same content already staged (or already reviewed) — idempotent no-op.
      return Response.json({ skipped: true, reason: "unchanged" }, { status: 200 });
    }

    const storageId = await ctx.storage.store(new Blob([bytes]));
    await ctx.runMutation(internal.ingestion.attachUpload, {
      itemId,
      storageId,
      expectedContentHash: hash,
    });
    return Response.json(
      { staged: true, docKind: fields.docKind, group: fields.pairGroupKey },
      { status: 200 }
    );
  }),
});

export default http;
