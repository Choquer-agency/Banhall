import type { Id } from "../../../convex/_generated/dataModel";
import { UploadTimeoutError, withUploadTimeout } from "./outboxFlush";

const POST_TIMEOUT_MS = 120_000;

type OriginalUploadDependencies = {
  generateUploadUrl: () => Promise<string>;
  fetch: typeof fetch;
};

/** Transport only. Exhaustion preserves the caller's extracted-text fallback. */
export async function uploadOriginal({
  file,
  generateUploadUrl,
  fetch: uploadFetch,
  signal,
}: OriginalUploadDependencies & { file: File; signal?: AbortSignal }): Promise<Id<"_storage"> | undefined> {
  for (let attempt = 0; attempt < 2; attempt++) {
    signal?.throwIfAborted();
    try {
      // Await the bounded wrapper: a late URL must never launch a late POST.
      const url = await withUploadTimeout(generateUploadUrl());
      signal?.throwIfAborted();
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const deadline = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new UploadTimeoutError());
            controller.abort();
          }, POST_TIMEOUT_MS);
        });
        const transfer = async () => {
          const response = await uploadFetch(url, {
            method: "POST",
            headers: { "Content-Type": file.type || "application/octet-stream" },
            body: file,
            signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
          });
          if (!response.ok) throw new Error("Original upload HTTP failure");
          const body: unknown = await response.json();
          if (
            typeof body !== "object" || body === null || Array.isArray(body) ||
            !("storageId" in body) || typeof body.storageId !== "string" ||
            body.storageId.trim().length === 0
          ) {
            throw new Error("Invalid original upload response");
          }
          signal?.throwIfAborted();
          // Validate the wire shape here; Convex validates actual ID validity.
          return body.storageId as Id<"_storage">;
        };
        return await Promise.race([transfer(), deadline]);
      } finally {
        clearTimeout(timer);
        controller.abort();
      }
    } catch (error) {
      signal?.throwIfAborted();
      if (attempt === 1) console.error("storage upload failed", error);
      // Each retry acquires a fresh URL. Never delete possibly orphaned bytes.
    }
  }
  return undefined;
}

// ─── Import uploads (2026-12-10, import at scale) ──────────────────────────
// A file in OneDrive "online only" changes under the browser while it is
// read: hashing it makes OneDrive download it and touch its metadata, and a
// POST that streams the live File then fails with "Failed to fetch"
// (Chromium's ERR_UPLOAD_FILE_CHANGED). So an Import file is read ONCE into
// memory, hashed from those bytes, and the upload sends a Blob made from the
// same bytes, never the File. A failed try is tried again three times, each
// with a fresh URL, after 1 s, 3 s and 9 s (a little jitter on top). Nothing
// here writes to the console: a file that could not be sent is a per-file
// reason the page lists, not an app error.

/** Tries per file: the first and three more. */
export const UPLOAD_TRIES = 4;
/** The first wait before a retry; each later wait is three times the one before. */
export const UPLOAD_RETRY_BASE_MS = 1_000;

/** The slowest upload speed one try allows for: 50 KB a second. */
export const UPLOAD_SLOWEST_BYTES_PER_SECOND = 50 * 1024;

/**
 * How long one try may take to send `size` bytes: 120 s, or longer for a
 * big file, so a 50 MB PDF on a slow connection (about 17 minutes at 50 KB a
 * second) can finish instead of failing every try.
 */
export function uploadDeadlineMs(size: number): number {
  const bySize = Number.isFinite(size) && size > 0 ? Math.ceil((size / UPLOAD_SLOWEST_BYTES_PER_SECOND) * 1000) : 0;
  return Math.max(POST_TIMEOUT_MS, bySize);
}

/** The words for a file the browser could not read. */
export const UNREADABLE_REASON = "Could not read the file. If it is in OneDrive, make it available offline and try again.";

/** A file the browser could not read (OneDrive online only, moved, or locked). */
export class UnreadableFileError extends Error {
  constructor() {
    super(UNREADABLE_REASON);
    this.name = "UnreadableFileError";
  }
}

/** A file's bytes, read once. Any failure is an UnreadableFileError. */
export async function readFileOnce(file: Blob): Promise<ArrayBuffer> {
  try {
    return await file.arrayBuffer();
  } catch {
    throw new UnreadableFileError();
  }
}

/** The wait before retry `attempt` (1, 2, 3): 1 s, 3 s, 9 s, plus up to a fifth more at random. */
export function retryDelayMs(attempt: number, random: () => number = Math.random, base = UPLOAD_RETRY_BASE_MS): number {
  const plain = base * 3 ** Math.max(0, attempt - 1);
  return Math.round(plain + plain * 0.2 * Math.min(1, Math.max(0, random())));
}

export type BytesUploadResult = { ok: true; storageId: Id<"_storage"> } | { ok: false; reason: string };

/** The plain words for why one try failed. */
function failureReason(error: unknown, status: number | null): string {
  if (status !== null) return `The upload was refused (HTTP ${status}).`;
  if (error instanceof UploadTimeoutError) return "The upload took too long.";
  if (error instanceof Error && error.message === "Invalid original upload response") return "The upload gave no file back.";
  return "The connection dropped while sending the file.";
}

/** Waits for `wait`, but stops at once (rejecting with the abort reason) when `signal` aborts. */
function untilAborted<T>(wait: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return wait;
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
    wait.then(
      (value) => {
        signal.removeEventListener("abort", stop);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", stop);
        reject(error);
      }
    );
  });
}

/**
 * Sends bytes already in memory to Convex storage. `nextUrl` gives an
 * upload URL for each try (the first may be one asked for in a group). Up to
 * `tries` tries, waiting retryDelayMs between them, each try given
 * uploadDeadlineMs for its size; an abort stops at once, also while a URL is
 * asked for. Never throws for a failed upload: it says why instead.
 */
export async function uploadBytes({
  body,
  nextUrl,
  fetch: uploadFetch,
  signal,
  tries = UPLOAD_TRIES,
  sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  random = Math.random,
}: {
  body: Blob;
  nextUrl: (attempt: number) => Promise<string>;
  fetch: typeof fetch;
  signal?: AbortSignal;
  tries?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}): Promise<BytesUploadResult> {
  let reason = "The file could not be sent.";
  for (let attempt = 0; attempt < tries; attempt++) {
    signal?.throwIfAborted();
    // The wait between tries ends at once on an abort, not when its timer does.
    if (attempt > 0) await untilAborted(sleep(retryDelayMs(attempt, random)), signal);
    signal?.throwIfAborted();
    let status: number | null = null;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const url = await untilAborted(withUploadTimeout(nextUrl(attempt)), signal);
      signal?.throwIfAborted();
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new UploadTimeoutError());
          controller.abort();
        }, uploadDeadlineMs(body.size));
      });
      const transfer = async () => {
        const response = await uploadFetch(url, {
          method: "POST",
          headers: { "Content-Type": body.type || "application/octet-stream" },
          body,
          signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
        });
        if (!response.ok) {
          status = response.status;
          throw new Error("Original upload HTTP failure");
        }
        const json: unknown = await response.json();
        if (
          typeof json !== "object" || json === null || Array.isArray(json) ||
          !("storageId" in json) || typeof json.storageId !== "string" || json.storageId.trim().length === 0
        ) {
          throw new Error("Invalid original upload response");
        }
        return json.storageId as Id<"_storage">;
      };
      const storageId = await Promise.race([transfer(), deadline]);
      return { ok: true, storageId };
    } catch (error) {
      signal?.throwIfAborted();
      reason = failureReason(error, status);
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }
  return { ok: false, reason };
}
