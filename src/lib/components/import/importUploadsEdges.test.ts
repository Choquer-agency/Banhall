import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FILES_HERE_MAX,
  SKIPS_MAX,
  STAGE_FILES_MAX,
  UPLOAD_URLS_MAX,
  type FilesHereRow,
  type ImportSkipReason,
  type SkipRecord,
  type StageFile,
  type StageRow,
} from "./importContract";
import { sortIntake } from "./importIntake";
import type { FileEntryHandle, FolderHandle, PlannedFile } from "./importPick";
import { IndexedDbRunStore, MemoryRunStore, type RunStore, type SavedFile, type SavedRun } from "./importRunStore";
import { REFUSAL_TEXT, skipReasonText, type SkipEntry } from "./importSkips";
import {
  ADD_AGAIN_DETAIL,
  CHECK_GROUP,
  CHECK_GROUP_BYTES,
  checkGroups,
  ImportUploads,
  sha256Hex,
  type UploadDeps,
} from "./importUploads.svelte";
import {
  readFileOnce,
  retryDelayMs,
  UnreadableFileError,
  UPLOAD_TRIES,
  uploadBytes,
} from "$lib/uploads/originalUpload";
import {
  HANDLED_REFUSAL_FUNCTIONS,
  isHandledRefusalLog,
  QUIET_FAILURE_FUNCTIONS,
} from "$lib/errors";

// importUploads.svelte.ts uses Svelte 5 $state/$state.raw on class fields.
// Provide a minimal identity shim so unit tests run in Node without a browser.
vi.hoisted(() => {
  const g = globalThis as Record<string, unknown>;
  if (typeof g.$state !== "function") {
    const state = <T>(v: T) => v;
    g.$state = Object.assign(state, { raw: <T>(v: T) => v });
  }
});

function makeFile(
  path: string,
  content: string | Uint8Array = path,
  opts: { type?: string; lastModified?: number; from?: string; context?: PlannedFile["context"] } = {}
): PlannedFile {
  const name = path.split("/").pop() ?? path;
  const part = typeof content === "string" ? content : new Uint8Array(content);
  const file = new File([part], name, {
    type: opts.type ?? "application/pdf",
    lastModified: opts.lastModified ?? 1_700_000_000_000,
  });
  return {
    path,
    file,
    ...(opts.from ? { from: opts.from } : {}),
    ...(opts.context ? { context: opts.context } : {}),
  };
}

/** Lightweight fake File for 20,000-file scale tests without allocating 20k Web File blobs up front. */
function makeFastFile(path: string, size = 1024, lastModified = 1_700_000_000_000): PlannedFile {
  const bytes = new Uint8Array([1, 2, 3, 4]).buffer;
  const fakeFile = {
    name: path.split("/").pop() ?? path,
    size,
    type: "application/pdf",
    lastModified,
    arrayBuffer: async () => bytes,
  } as unknown as File;
  return { path, file: fakeFile };
}

type HarnessOptions = {
  store?: RunStore;
  filesHere?: UploadDeps["filesHere"];
  startBatch?: UploadDeps["startBatch"];
  uploadUrls?: UploadDeps["uploadUrls"];
  stage?: UploadDeps["stage"];
  recordSkips?: UploadDeps["recordSkips"];
  finish?: UploadDeps["finish"];
  reopen?: UploadDeps["reopen"];
  fetch?: UploadDeps["fetch"];
  hash?: UploadDeps["hash"];
  sleep?: UploadDeps["sleep"];
  hereState?: (file: { path: string; hash: string; size: number }) => FilesHereRow;
  stageOutcome?: (file: StageFile) => StageRow;
  failUpload?: (url: string, body: Blob) => boolean;
};

function createHarness(opts: HarnessOptions = {}) {
  let batchSeq = 0;
  let urlSeq = 0;
  let storageSeq = 0;
  const store = opts.store ?? new MemoryRunStore();

  const calls = {
    filesHere: [] as Array<Array<{ path: string; hash: string; size: number }>>,
    startBatch: [] as Array<{ toSend: number; alreadyHere: number }>,
    uploadUrls: [] as number[],
    uploads: [] as Array<{ url: string; body: Blob; isFile: boolean }>,
    stage: [] as StageFile[][],
    recordSkips: [] as Array<{ batchId: string; skips: SkipRecord[] }>,
    finish: [] as Array<{ batchId: string; failed: number; alreadyHere?: number }>,
    reopen: [] as Array<{ batchId: string }>,
    reads: [] as string[],
  };

  const deps: UploadDeps = {
    filesHere:
      opts.filesHere ??
      (async (files) => {
        calls.filesHere.push(files);
        return files.map((file) => opts.hereState?.(file) ?? { path: file.path, state: "new" });
      }),
    startBatch:
      opts.startBatch ??
      (async (args) => {
        calls.startBatch.push(args);
        return `batch-${++batchSeq}` as never;
      }),
    uploadUrls:
      opts.uploadUrls ??
      (async (count) => {
        calls.uploadUrls.push(count);
        return Array.from({ length: count }, () => `https://upload.test/${++urlSeq}`);
      }),
    stage:
      opts.stage ??
      (async ({ files }) => {
        calls.stage.push(files);
        return files.map((file) => opts.stageOutcome?.(file) ?? { path: file.path, outcome: "staged" });
      }),
    recordSkips:
      opts.recordSkips ??
      (async ({ batchId, skips }) => {
        calls.recordSkips.push({ batchId, skips });
        return skips.length;
      }),
    finish:
      opts.finish ??
      (async (args) => {
        calls.finish.push(args);
        return null;
      }),
    reopen:
      opts.reopen ??
      (async (args) => {
        calls.reopen.push(args);
        return null;
      }),
    fetch:
      opts.fetch ??
      ((async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const body = init?.body as Blob;
        calls.uploads.push({ url, body, isFile: body instanceof File });
        if (opts.failUpload?.(url, body)) throw new TypeError("Failed to fetch");
        return Response.json({ storageId: `storage-${++storageSeq}` });
      }) as unknown as typeof fetch),
    hash:
      opts.hash ??
      (async (bytes) => {
        const text = new TextDecoder().decode(bytes);
        calls.reads.push(text);
        let acc = 0;
        for (let i = 0; i < text.length; i++) acc = (acc * 31 + text.charCodeAt(i)) >>> 0;
        return acc.toString(16).padStart(64, "0");
      }),
    store,
    ...(opts.sleep !== undefined ? { sleep: opts.sleep } : { sleep: async () => {} }),
  };

  const uploads = new ImportUploads();
  uploads.connect(deps);
  return { uploads, calls, store, deps };
}

function makeFolderHandle(
  name: string,
  entries: Array<FolderHandle | FileEntryHandle>,
  permission: "granted" | "denied" = "granted"
): FolderHandle {
  return {
    kind: "directory",
    name,
    values: async function* () {
      for (const entry of entries) yield entry;
    },
    queryPermission: async () => permission,
    requestPermission: async () => permission,
  } as unknown as FolderHandle;
}

function convexLog(path: string, data: Record<string, unknown> | null, kind: "Q" | "M" | "A" | "?" = "M") {
  const body = data
    ? `[Request ID: 9a2b] Server Error\nUncaught ConvexError: ${JSON.stringify(data)}\n    at handler (../convex/ingestion.ts:1:1)`
    : "[Request ID: 9a2b] Server Error\nUncaught Error: Internal failure";
  return `[CONVEX ${kind}(${path})] ${body}`;
}

async function flushMicrotasks(turns = 8) {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("OneDrive changes, missing files, and read failures", () => {
  it("skips a file that disappears or throws before read without calling filesHere or console.error", async () => {
    const errorSpy = vi.spyOn(console, "error");
    const { uploads, calls } = createHarness();
    const missing = makeFile("Halden Foods/2026 - Jul 31/gone.pdf");
    Object.defineProperty(missing.file, "arrayBuffer", {
      value: () => Promise.reject(new DOMException("File not found", "NotFoundError")),
    });

    await uploads.add({ files: [missing] });

    expect(calls.filesHere).toEqual([]);
    expect(calls.uploadUrls).toEqual([]);
    expect(calls.stage).toEqual([]);
    expect(uploads.skips).toEqual([
      { path: "Halden Foods/2026 - Jul 31/gone.pdf", size: missing.file.size, reason: "unreadable" },
    ]);
    expect(uploads.failed.map((f) => f.path)).toEqual(["Halden Foods/2026 - Jul 31/gone.pdf"]);
    expect(calls.finish).toEqual([{ batchId: "batch-1", failed: 1, alreadyHere: 0 }]);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("reads once and uploads an in-memory Blob (never the live File) when OneDrive mutates the File after read", async () => {
    let arrayBufferCalls = 0;
    let uploadAttempts = 0;
    const { uploads, calls } = createHarness({
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        uploadAttempts += 1;
        const body = init?.body as Blob;
        calls.uploads.push({ url: String(input), body, isFile: body instanceof File });
        // Fail first attempt so retry re-sends the in-memory Blob even though the File is now unreadable.
        if (uploadAttempts === 1) throw new TypeError("Failed to fetch");
        expect(await body.text()).toBe("onedrive-bytes-v1");
        return Response.json({ storageId: "storage-onedrive" });
      }) as unknown as typeof fetch,
    });

    const onedriveFile = makeFile("Cedarline Systems/2026 - Jul 31/PD.pdf", "onedrive-bytes-v1");
    const originalArrayBuffer = onedriveFile.file.arrayBuffer.bind(onedriveFile.file);
    Object.defineProperty(onedriveFile.file, "arrayBuffer", {
      value: async () => {
        arrayBufferCalls += 1;
        if (arrayBufferCalls === 1) return originalArrayBuffer();
        // Any second read mimics ERR_UPLOAD_FILE_CHANGED / NotReadableError after OneDrive download.
        throw new DOMException("The requested file could not be read", "NotReadableError");
      },
    });

    await uploads.add({ files: [onedriveFile] });

    expect(arrayBufferCalls).toBe(1);
    expect(calls.uploads).toHaveLength(2);
    expect(calls.uploads.every((u) => !u.isFile && u.body instanceof Blob)).toBe(true);
    expect(uploads.sent).toBe(1);
    expect(uploads.skips).toEqual([]);
    expect(uploads.failed).toEqual([]);
  });

  it("wraps arbitrary non-DOMException read rejections in UnreadableFileError", async () => {
    const throwsError = { arrayBuffer: () => Promise.reject(new Error("EIO")) } as unknown as Blob;
    const throwsString = { arrayBuffer: () => Promise.reject("locked") } as unknown as Blob;
    await expect(readFileOnce(throwsError)).rejects.toBeInstanceOf(UnreadableFileError);
    await expect(readFileOnce(throwsString)).rejects.toBeInstanceOf(UnreadableFileError);
  });

  it("propagates a non-UnreadableFileError from hashing to callbacks.onError", async () => {
    const { uploads } = createHarness({
      hash: async () => {
        throw new TypeError("crypto.subtle unavailable");
      },
    });
    const errors: unknown[] = [];
    await uploads.add({ files: [makeFile("Northgate Labs/a.pdf")] }, { onError: (e) => errors.push(e) });
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe("crypto.subtle unavailable");
    expect(uploads.phase).toBe("done");
  });

  it("marks a bytes_known file as unreadable if it disappears before its bytes_missing resend pass", async () => {
    let reads = 0;
    const { uploads, calls } = createHarness({
      hereState: (file) => ({ path: file.path, state: "bytes_known" }),
      stageOutcome: (file) => ({ path: file.path, outcome: "refused", reason: "bytes_missing" }),
    });
    const volatile = makeFile("Halden Foods/volatile.pdf", "initial-bytes");
    const orig = volatile.file.arrayBuffer.bind(volatile.file);
    Object.defineProperty(volatile.file, "arrayBuffer", {
      value: async () => {
        reads += 1;
        if (reads === 1) return orig();
        throw new DOMException("Gone", "NotFoundError");
      },
    });

    await uploads.add({ files: [volatile] });

    expect(reads).toBe(2);
    expect(calls.uploads).toEqual([]);
    expect(uploads.skips).toEqual([{ path: "Halden Foods/volatile.pdf", size: volatile.file.size, reason: "unreadable" }]);
    expect(uploads.failed.map((f) => f.path)).toEqual(["Halden Foods/volatile.pdf"]);
  });
});

describe("upload retries with 1 s, 3 s, and 9 s backoff (fake timers)", () => {
  const body = new Blob([new Uint8Array([10, 20, 30])], { type: "application/pdf" });

  it("succeeds after 1 failure at exactly 1,000 ms (pending at 999 ms) with a fresh URL", async () => {
    vi.useFakeTimers();
    let tries = 0;
    const urls: number[] = [];
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => {
      tries += 1;
      if (tries === 1) return new Response("unavailable", { status: 503 });
      return Response.json({ storageId: "s-after-1" });
    });

    let settled = false;
    const promise = uploadBytes({
      body,
      nextUrl: async (attempt) => {
        urls.push(attempt);
        return `https://upload.test/${attempt}`;
      },
      fetch: fetchMock,
      random: () => 0,
    }).then((r) => {
      settled = true;
      return r;
    });

    await vi.advanceTimersByTimeAsync(999);
    expect(settled).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
    expect(await promise).toEqual({ ok: true, storageId: "s-after-1" });
    expect(urls).toEqual([0, 1]);
  });

  it("succeeds after 2 failures at 4,000 ms (1 s + 3 s) and stays pending at 3,999 ms", async () => {
    vi.useFakeTimers();
    let tries = 0;
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => {
      tries += 1;
      if (tries <= 2) throw new TypeError("Failed to fetch");
      return Response.json({ storageId: "s-after-2" });
    });

    let settled = false;
    const promise = uploadBytes({
      body,
      nextUrl: async (attempt) => `https://upload.test/${attempt}`,
      fetch: fetchMock,
      random: () => 0,
    }).then((r) => {
      settled = true;
      return r;
    });

    await vi.advanceTimersByTimeAsync(3_999);
    expect(settled).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(1);
    expect(await promise).toEqual({ ok: true, storageId: "s-after-2" });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("succeeds after 3 failures at 13,000 ms (1 s + 3 s + 9 s) and stays pending at 12,999 ms", async () => {
    vi.useFakeTimers();
    let tries = 0;
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => {
      tries += 1;
      if (tries <= 3) return new Response("rate limit", { status: 429 });
      return Response.json({ storageId: "s-after-3" });
    });

    let settled = false;
    const promise = uploadBytes({
      body,
      nextUrl: async (attempt) => `https://upload.test/${attempt}`,
      fetch: fetchMock,
      random: () => 0,
    }).then((r) => {
      settled = true;
      return r;
    });

    await vi.advanceTimersByTimeAsync(12_999);
    expect(settled).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(1);
    expect(await promise).toEqual({ ok: true, storageId: "s-after-3" });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("gives up after 4 tries (13,000 ms) with plain reasons for HTTP, invalid JSON, and timeout without console.error", async () => {
    vi.useFakeTimers();
    const errorSpy = vi.spyOn(console, "error");

    const httpPromise = uploadBytes({
      body,
      nextUrl: async () => "https://upload.test/http",
      fetch: vi.fn<typeof fetch>().mockResolvedValue(new Response("err", { status: 502 })),
      random: () => 0,
    });
    await vi.advanceTimersByTimeAsync(13_000);
    expect(await httpPromise).toEqual({ ok: false, reason: "The upload was refused (HTTP 502)." });

    const badJsonPromise = uploadBytes({
      body,
      nextUrl: async () => "https://upload.test/bad",
      fetch: vi.fn<typeof fetch>().mockResolvedValue(Response.json({ storageId: "   " })),
      random: () => 0,
      tries: 1,
    });
    expect(await badJsonPromise).toEqual({ ok: false, reason: "The upload gave no file back." });

    const hungFetch = vi.fn<typeof fetch>().mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        })
    );
    const timeoutPromise = uploadBytes({
      body,
      nextUrl: async () => "https://upload.test/slow",
      fetch: hungFetch,
      tries: 1,
    });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(await timeoutPromise).toEqual({ ok: false, reason: "The upload took too long." });

    const hungUrlPromise = uploadBytes({
      body,
      nextUrl: () => new Promise<string>(() => {}),
      fetch: vi.fn<typeof fetch>(),
      tries: 1,
    });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await hungUrlPromise).toEqual({ ok: false, reason: "The upload took too long." });

    expect(errorSpy).not.toHaveBeenCalled();
    expect(retryDelayMs(1, () => 0)).toBe(1_000);
    expect(retryDelayMs(2, () => 0)).toBe(3_000);
    expect(retryDelayMs(3, () => 0)).toBe(9_000);
    expect(UPLOAD_TRIES).toBe(4);
  });

  it("uses the group URL on attempt 0 and requests fresh single URLs on attempts 1-3 inside ImportUploads", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    let postCount = 0;
    const seenUrls: string[] = [];
    const { uploads, calls } = createHarness({
      sleep: undefined,
      fetch: (async (input: string | URL | Request) => {
        postCount += 1;
        seenUrls.push(String(input));
        if (postCount < 4) throw new TypeError("Failed to fetch");
        return Response.json({ storageId: "storage-ok" });
      }) as unknown as typeof fetch,
    });

    const runPromise = uploads.add({ files: [makeFile("Halden Foods/flaky.pdf")] });
    await vi.advanceTimersByTimeAsync(13_000);
    await runPromise;

    expect(calls.uploadUrls).toEqual([1, 1, 1, 1]);
    expect(new Set(seenUrls).size).toBe(4);
    expect(uploads.sent).toBe(1);
    expect(uploads.skips).toEqual([]);
  });

  it("aborts immediately when signal fires during the retry backoff wait", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const fetchMock = vi.fn<typeof fetch>().mockRejectedValue(new TypeError("Failed to fetch"));

    let outcome: "pending" | "rejected" | "resolved" = "pending";
    const promise = uploadBytes({
      body,
      nextUrl: async () => "https://upload.test/retry",
      fetch: fetchMock,
      signal: controller.signal,
      random: () => 0,
    }).then(
      () => {
        outcome = "resolved";
      },
      () => {
        outcome = "rejected";
      }
    );

    // Attempt 0 fails immediately and enters the 1,000 ms backoff sleep.
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    controller.abort(new DOMException("Cancelled", "AbortError"));
    await flushMicrotasks();

    // Must reject right away without waiting for the 1,000 ms backoff timer.
    expect(outcome).toBe("rejected");
    await vi.advanceTimersByTimeAsync(1_000);
    await promise;
  });
});

describe("server states, stage outcomes, and every refusal code", () => {
  it("handles every filesHere state, out-of-order rows, truncated responses, and filesHere failure fallback", async () => {
    const { uploads, calls } = createHarness({
      filesHere: async (files) => {
        calls.filesHere.push(files);
        // Return rows reversed and omit "missing-row.pdf" so it defaults to "new".
        return [
          { path: "Halden Foods/deleted.pdf", state: "in_deleted", itemId: "item-del" as never },
          { path: "Halden Foods/known.pdf", state: "bytes_known" },
          { path: "Halden Foods/here.pdf", state: "here", itemId: "item-here" as never },
        ];
      },
    });

    await uploads.add({
      files: [
        makeFile("Halden Foods/here.pdf"),
        makeFile("Halden Foods/known.pdf"),
        makeFile("Halden Foods/deleted.pdf"),
        makeFile("Halden Foods/missing-row.pdf"),
      ],
    });

    expect(calls.uploads).toHaveLength(1);
    expect(calls.stage.flat().map((f) => [f.path, Boolean(f.storageId)])).toEqual([
      ["Halden Foods/known.pdf", false],
      ["Halden Foods/missing-row.pdf", true],
    ]);
    expect(uploads.alreadyHere).toBe(1);
    expect(uploads.sent).toBe(2);
    expect(uploads.skips).toEqual([
      { path: "Halden Foods/deleted.pdf", size: "Halden Foods/deleted.pdf".length, reason: "in_deleted", itemId: "item-del" },
    ]);
    // recordSkips must not include itemId (server validator rejects unknown fields).
    expect(calls.recordSkips[0]?.skips).toEqual([
      { path: "Halden Foods/deleted.pdf", size: "Halden Foods/deleted.pdf".length, reason: "in_deleted" },
    ]);
    expect("itemId" in (calls.recordSkips[0]?.skips[0] ?? {})).toBe(false);

    // When filesHere throws, all readable files fall back to "new" and upload.
    const fallback = createHarness({
      filesHere: async () => {
        throw new Error("Transient query error");
      },
    });
    await fallback.uploads.add({ files: [makeFile("Cedarline Systems/a.pdf")] });
    expect(fallback.calls.uploads).toHaveLength(1);
    expect(fallback.uploads.sent).toBe(1);
  });

  it("handles every stage outcome, stage rejection (hiding CONVEX prefix), and forwards context", async () => {
    let firstAddedCount = 0;
    const context = { companyName: "Halden Foods", fiscalYearLabel: "2026 - Jul 31", category: "draft" as const };
    const { uploads, calls } = createHarness({
      stageOutcome: (file) => {
        if (file.path.endsWith("staged.pdf")) return { path: file.path, outcome: "staged", itemId: "i-1" as never };
        if (file.path.endsWith("dup.pdf")) return { path: file.path, outcome: "already_here", itemId: "i-2" as never };
        if (file.path.endsWith("del.pdf")) return { path: file.path, outcome: "in_deleted", itemId: "i-3" as never };
        return { path: file.path, outcome: "refused", reason: "hash" };
      },
    });

    await uploads.add(
      {
        files: [
          makeFile("Halden Foods/staged.pdf", "s", { context }),
          makeFile("Halden Foods/dup.pdf", "d"),
          makeFile("Halden Foods/del.pdf", "x"),
          makeFile("Halden Foods/ref.pdf", "r"),
        ],
      },
      { onFirstAdded: () => (firstAddedCount += 1) }
    );

    expect(firstAddedCount).toBe(1);
    expect(uploads.sent).toBe(1);
    expect(uploads.alreadyHere).toBe(1);
    expect(calls.stage.flat().find((f) => f.path.endsWith("staged.pdf"))?.context).toEqual(context);
    expect("context" in (calls.stage.flat().find((f) => f.path.endsWith("dup.pdf")) ?? {})).toBe(false);
    expect(uploads.skips.map((s) => [s.path, s.reason, s.detail ?? null, s.itemId ?? null])).toEqual([
      ["Halden Foods/del.pdf", "in_deleted", null, "i-3"],
      ["Halden Foods/ref.pdf", "refused", "hash", null],
    ]);
    // Only refused is retryable; in_deleted is not.
    expect(uploads.failed.map((f) => f.path)).toEqual(["Halden Foods/ref.pdf"]);

    // Stage throwing a Convex error omits raw "[CONVEX ...]" detail; plain error keeps message.
    const convexFail = createHarness({
      stage: async () => {
        throw new Error("[CONVEX M(ingestion:stageImportFiles)] Server Error");
      },
    });
    await convexFail.uploads.add({ files: [makeFile("Cedarline Systems/c.pdf")] });
    expect(convexFail.uploads.skips[0]).toMatchObject({ reason: "upload_failed" });
    expect(convexFail.uploads.skips[0]?.detail).toBeUndefined();

    const plainFail = createHarness({
      stage: async () => {
        throw new Error("Offline while staging");
      },
    });
    await plainFail.uploads.add({ files: [makeFile("Cedarline Systems/p.pdf")] });
    expect(plainFail.uploads.skips[0]).toMatchObject({ reason: "upload_failed", detail: "Offline while staging" });
  });

  it("records every single server refusal code cleanly in skips and failedBatches", async () => {
    const refusalCodes = [
      "missing",
      "not_this_batch",
      "in_use",
      "path",
      "junk",
      "type",
      "hash",
      "empty",
      "size",
      "path_taken",
      "bytes_missing",
    ] as const;

    const { uploads, calls } = createHarness({
      // All files are "new" (so uploaded = true), meaning even "bytes_missing" is immediately refused.
      stageOutcome: (file) => {
        const code = file.name.replace(/\.pdf$/, "");
        return { path: file.path, outcome: "refused", reason: code };
      },
    });

    await uploads.add({
      files: refusalCodes.map((code) => makeFile(`Northgate Labs/${code}.pdf`, `body-${code}`)),
    });

    expect(uploads.sent).toBe(0);
    expect(uploads.skips).toHaveLength(refusalCodes.length);
    expect(uploads.failed).toHaveLength(refusalCodes.length);
    expect(calls.finish).toEqual([{ batchId: "batch-1", failed: refusalCodes.length, alreadyHere: 0 }]);

    for (const code of refusalCodes) {
      const entry = uploads.skips.find((s) => s.path === `Northgate Labs/${code}.pdf`);
      expect(entry, code).toMatchObject({ reason: "refused", detail: code });
      expect(skipReasonText(entry!), code).toBe(`Refused by Banhall. ${REFUSAL_TEXT[code]}`);
    }
  });

  it("never fires onFirstAdded when no file is staged", async () => {
    let fired = 0;
    const { uploads } = createHarness({
      hereState: (file) =>
        file.path.endsWith("here.pdf")
          ? { path: file.path, state: "here" }
          : { path: file.path, state: "new" },
      stageOutcome: (file) => ({ path: file.path, outcome: "already_here" }),
    });
    await uploads.add(
      { files: [makeFile("Halden Foods/here.pdf"), makeFile("Halden Foods/dup.pdf")] },
      { onFirstAdded: () => (fired += 1) }
    );
    expect(fired).toBe(0);
  });
});

describe("already_here counted exactly once", () => {
  it("counts filesHere 'here' via finish and stage 'already_here' only on the tab (never double-counted on the server batch)", async () => {
    let serverBatchAlreadyHere = 0;
    const { uploads, calls } = createHarness({
      hereState: (file) =>
        file.path.includes("check-here")
          ? { path: file.path, state: "here" }
          : { path: file.path, state: "new" },
      stage: async ({ files }) => {
        calls.stage.push(files);
        return files.map((file) => {
          if (file.path.includes("stage-dup")) {
            serverBatchAlreadyHere += 1;
            return { path: file.path, outcome: "already_here" as const };
          }
          return { path: file.path, outcome: "staged" as const };
        });
      },
      finish: async (args) => {
        calls.finish.push(args);
        serverBatchAlreadyHere += args.alreadyHere ?? 0;
        return null;
      },
    });

    await uploads.add({
      files: [
        makeFile("Halden Foods/check-here-1.pdf"),
        makeFile("Halden Foods/check-here-2.pdf"),
        makeFile("Halden Foods/check-here-3.pdf"),
        makeFile("Halden Foods/stage-dup-1.pdf"),
        makeFile("Halden Foods/stage-dup-2.pdf"),
        makeFile("Halden Foods/new-1.pdf"),
      ],
    });

    // 3 from filesHere + 2 from stageImportFiles = 5 total.
    expect(uploads.alreadyHere).toBe(5);
    expect(calls.finish).toEqual([{ batchId: "batch-1", failed: 0, alreadyHere: 3 }]);
    expect(serverBatchAlreadyHere).toBe(5);
    expect(uploads.sent).toBe(1);
    expect(uploads.skips).toEqual([]);
  });
});

describe("abort mid-run and resume after page reload", () => {
  it("resumes from the run store after a mid-run abort without re-reading finished groups", async () => {
    const sharedStore = new MemoryRunStore();
    const files = Array.from({ length: 50 }, (_, i) =>
      makeFile(`Halden Foods/2026 - Jul 31/doc-${String(i).padStart(2, "0")}.pdf`, `content-${i}`)
    );

    // Run 1: Group 0 (25 files) finishes and flushes; Group 1 hangs indefinitely (simulating tab crash / close).
    let filesHereCalls = 0;
    let resolveMidAbort!: () => void;
    const hitGroup1 = new Promise<void>((r) => (resolveMidAbort = r));
    const tab1 = createHarness({
      store: sharedStore,
      filesHere: async (batch) => {
        filesHereCalls += 1;
        if (filesHereCalls === 2) {
          resolveMidAbort();
          return new Promise<FilesHereRow[]>(() => {});
        }
        return batch.map((f) => ({ path: f.path, state: "new" }));
      },
    });

    // Start run 1 (intentionally never resolves because tab 1 dies on group 1).
    void tab1.uploads.add({
      files,
      folderName: "Halden Foods",
      plan: { roots: [{ name: "Halden Foods", kind: "company" }] },
    });
    await hitGroup1;
    // Wait for Group 0's async stageWaiting + flush to settle in store.
    await flushMicrotasks(20);

    // Tab 2 mounts after reload against the same RunStore.
    const tab2 = createHarness({ store: sharedStore });
    await flushMicrotasks(20);

    expect(tab2.uploads.saved).not.toBeNull();
    expect(tab2.uploads.saved?.left).toBe(25);
    expect(tab2.uploads.saved?.folderName).toBe("Halden Foods");

    await tab2.uploads.add({ files, resume: true });

    // Reopened batch-1, never re-read Group 0 (doc-00..doc-24), sent only Group 1 (doc-25..doc-49).
    expect(tab2.calls.reopen).toEqual([{ batchId: "batch-1" }]);
    expect(tab2.calls.startBatch).toEqual([]);
    expect(tab2.calls.reads).toHaveLength(25);
    expect(tab2.calls.reads[0]).toBe("content-25");
    expect(tab2.calls.stage.flat()).toHaveLength(25);
    expect(await sharedStore.load()).toBeNull();
    expect(tab2.uploads.saved).toBeNull();
  });

  it("on reload skips done and in_deleted, retries upload_failed/refused/pending, and re-reads edited files", async () => {
    const store = new MemoryRunStore();
    const fDone = makeFile("Cedarline Systems/done.pdf", "done", { lastModified: 100 });
    const fEdited = makeFile("Cedarline Systems/edited.pdf", "edited-v2", { lastModified: 200 });
    const fDeleted = makeFile("Cedarline Systems/deleted.pdf", "del", { lastModified: 100 });
    const fFailed = makeFile("Cedarline Systems/failed.pdf", "fail", { lastModified: 100 });
    const fRefused = makeFile("Cedarline Systems/refused.pdf", "ref", { lastModified: 100 });
    const fPending = makeFile("Cedarline Systems/pending.pdf", "pend", { lastModified: 100 });

    const savedRun: SavedRun = {
      id: "r-reload",
      batchId: "batch-prev",
      startedAt: 1,
      updatedAt: 2,
      folderName: "Cedarline Systems",
      plan: { roots: [{ name: "Cedarline Systems", kind: "company" }] },
    };
    const savedFiles: SavedFile[] = [
      { path: fDone.path, size: fDone.file.size, lastModified: 100, state: "done" },
      // Previous run saved edited.pdf with older lastModified (100), now disk has 200.
      { path: fEdited.path, size: fEdited.file.size, lastModified: 100, state: "done" },
      { path: fDeleted.path, size: fDeleted.file.size, lastModified: 100, state: "skipped", reason: "in_deleted" },
      { path: fFailed.path, size: fFailed.file.size, lastModified: 100, state: "skipped", reason: "upload_failed" },
      { path: fRefused.path, size: fRefused.file.size, lastModified: 100, state: "skipped", reason: "refused", detail: "hash" },
      { path: fPending.path, size: fPending.file.size, lastModified: 100, state: "pending" },
    ];
    await store.begin(savedRun, savedFiles);

    const { uploads, calls } = createHarness({ store });
    await flushMicrotasks();
    expect(uploads.saved?.left).toBe(3);

    await uploads.add({ files: [fDone, fEdited, fDeleted, fFailed, fRefused, fPending], resume: true });

    expect(calls.reopen).toEqual([{ batchId: "batch-prev" }]);
    expect(calls.stage.flat().map((f) => f.path).sort()).toEqual([
      "Cedarline Systems/edited.pdf",
      "Cedarline Systems/failed.pdf",
      "Cedarline Systems/pending.pdf",
      "Cedarline Systems/refused.pdf",
    ]);
    expect(calls.reads).not.toContain("done");
    expect(calls.reads).not.toContain("del");
    expect(await store.load()).toBeNull();
  });

  it("clears the store when resuming finds nothing left to send, and starts a batch when kept.run.batchId is null", async () => {
    const store1 = new MemoryRunStore();
    const f = makeFile("Northgate Labs/done.pdf", "ok", { lastModified: 10 });
    // Keep a pending file that was later removed from disk so #loadSaved() keeps the run until resume runs.
    await store1.begin(
      { id: "r1", batchId: "b1", startedAt: 1, updatedAt: 1, folderName: "Northgate Labs", plan: { roots: [] } },
      [
        { path: f.path, size: f.file.size, lastModified: 10, state: "done" },
        { path: "Northgate Labs/removed.pdf", size: 50, lastModified: 10, state: "pending" },
      ]
    );
    const h1 = createHarness({ store: store1 });
    await flushMicrotasks();
    expect(h1.uploads.saved?.left).toBe(1);
    await h1.uploads.add({ files: [f], resume: true });
    expect(h1.calls.startBatch).toEqual([]);
    expect(h1.calls.reopen).toEqual([]);
    expect(await store1.load()).toBeNull();

    const store2 = new MemoryRunStore();
    const f2 = makeFile("Northgate Labs/todo.pdf", "todo", { lastModified: 10 });
    await store2.begin(
      { id: "r2", batchId: null, startedAt: 1, updatedAt: 1, folderName: "Northgate Labs", plan: { roots: [] } },
      [{ path: f2.path, size: f2.file.size, lastModified: 10, state: "pending" }]
    );
    const h2 = createHarness({ store: store2 });
    await h2.uploads.add({ files: [f2], resume: true });
    expect(h2.calls.startBatch).toEqual([{ toSend: 1, alreadyHere: 0 }]);
    expect(h2.calls.reopen).toEqual([]);
    expect(h2.uploads.sent).toBe(1);
  });

  it("does not show saved resume offer when connect runs again on the same tab holding its failed batch", async () => {
    const { uploads, deps } = createHarness({ failUpload: () => true });
    await uploads.add({ files: [makeFile("Halden Foods/fail.pdf")] });
    expect(uploads.failed).toHaveLength(1);

    // Simulates navigating away from /admin/import and back within the same tab.
    uploads.connect(deps);
    await flushMicrotasks();
    expect(uploads.saved).toBeNull();
  });

  it("does not resurrect a forgotten saved run when an earlier connect() load resolves late", async () => {
    let resolveSlowLoad!: (v: { run: SavedRun; files: SavedFile[] } | null) => void;
    const staleSnapshot = {
      run: {
        id: "stale-run",
        batchId: "batch-old",
        startedAt: 1,
        updatedAt: 1,
        folderName: "Halden Foods",
        plan: { roots: [] },
      },
      files: [{ path: "Halden Foods/a.pdf", size: 10, lastModified: 1, state: "pending" as const }],
    };
    const delayedStore: RunStore = {
      load: () =>
        new Promise((resolve) => {
          resolveSlowLoad = resolve;
        }),
      begin: async () => {},
      update: async () => {},
      clear: async () => {},
    };

    const { uploads } = createHarness({ store: delayedStore });
    // User clicks "Forget it" before IndexedDB load finishes.
    await uploads.forgetSaved();
    expect(uploads.saved).toBeNull();

    // Now the earlier load() from connect() resolves with stale data.
    resolveSlowLoad(staleSnapshot);
    await flushMicrotasks();

    expect(uploads.saved).toBeNull();
  });
});

describe("private window / broken IndexedDB", () => {
  it("completes uploads cleanly without calling onError when IndexedDB throws SecurityError", async () => {
    vi.stubGlobal("indexedDB", {
      open: () => {
        throw new DOMException("SecurityError: private window", "SecurityError");
      },
    });
    const errors: unknown[] = [];
    const { uploads, calls } = createHarness({ store: new IndexedDbRunStore() });

    await uploads.add(
      { files: [makeFile("Halden Foods/2026 - Jul 31/PD.pdf"), makeFile("Halden Foods/2026 - Jul 31/notes.docx")] },
      { onError: (e) => errors.push(e) }
    );

    expect(errors).toEqual([]);
    expect(uploads.sent).toBe(2);
    expect(uploads.saved).toBeNull();
    expect(calls.finish).toEqual([{ batchId: "batch-1", failed: 0, alreadyHere: 0 }]);
  });
});

describe("Try again with fresh File vs stale File", () => {
  it("re-reads a fresh File from the picked container FolderHandle using entry.from instead of the stale File", async () => {
    let fail = true;
    const { uploads, calls } = createHarness({ failUpload: () => fail });

    // Container pick: path has "Applications/" stripped, from keeps "Applications/...".
    const staleEntry = makeFile("Halden Foods/2026 - Jul 31/PD.pdf", "stale-bytes", {
      from: "Applications/Halden Foods/2026 - Jul 31/PD.pdf",
    });
    const freshBlob = new File(["fresh-onedrive-bytes"], "PD.pdf", { type: "application/pdf", lastModified: 2_000 });
    const fileHandle: FileEntryHandle = { kind: "file", name: "PD.pdf", getFile: async () => freshBlob };
    const yearHandle = makeFolderHandle("2026 - Jul 31", [fileHandle]);
    const companyHandle = makeFolderHandle("Halden Foods", [yearHandle]);
    const rootHandle = makeFolderHandle("Applications", [companyHandle]);

    await uploads.add({ files: [staleEntry], handle: rootHandle, folderName: "Applications" });
    expect(uploads.failed).toHaveLength(1);

    // Stale File now throws (OneDrive changed it); freshFile() must supply freshBlob.
    Object.defineProperty(staleEntry.file, "arrayBuffer", {
      value: () => Promise.reject(new DOMException("Stale handle", "NotReadableError")),
    });
    fail = false;

    let addAgainCount = 0;
    await uploads.retry({ onAddAgain: (n) => (addAgainCount = n) });

    expect(addAgainCount).toBe(0);
    expect(calls.reads.at(-1)).toBe("fresh-onedrive-bytes");
    expect(uploads.skips).toEqual([]);
    expect(uploads.failed).toEqual([]);
    expect(calls.reopen).toEqual([{ batchId: "batch-1" }]);
  });

  it("keeps a file retryable when the fresh File itself is still unreadable (locked in OneDrive)", async () => {
    let fail = true;
    const { uploads } = createHarness({ failUpload: () => fail });
    const entry = makeFile("Cedarline Systems/locked.pdf", "initial");
    const lockedFresh = new File(["still-locked"], "locked.pdf", { type: "application/pdf" });
    Object.defineProperty(lockedFresh, "arrayBuffer", {
      value: () => Promise.reject(new DOMException("Locked", "NotReadableError")),
    });
    const fileHandle: FileEntryHandle = { kind: "file", name: "locked.pdf", getFile: async () => lockedFresh };
    const companyHandle = makeFolderHandle("Cedarline Systems", [fileHandle]);

    await uploads.add({ files: [entry], handle: companyHandle });
    fail = false;

    let addAgain = 0;
    await uploads.retry({ onAddAgain: (n) => (addAgain = n) });

    expect(addAgain).toBe(0);
    expect(uploads.skips).toEqual([{ path: "Cedarline Systems/locked.pdf", size: lockedFresh.size, reason: "unreadable" }]);
    expect(uploads.failed.map((f) => f.path)).toEqual(["Cedarline Systems/locked.pdf"]);
  });

  it("asks to add again when permission is denied or file is gone and stale File cannot be read, but succeeds if stale File is still readable", async () => {
    // Case A: permission denied and stale File throws -> ADD_AGAIN_DETAIL, removed from failedBatches.
    const hDenied = createHarness({ failUpload: () => true });
    const entryA = makeFile("Northgate Labs/a.pdf", "old");
    const deniedHandle = makeFolderHandle("Northgate Labs", [], "denied");
    await hDenied.uploads.add({ files: [entryA], handle: deniedHandle });
    Object.defineProperty(entryA.file, "arrayBuffer", {
      value: () => Promise.reject(new DOMException("Stale", "NotReadableError")),
    });

    let addAgain = 0;
    await hDenied.uploads.retry({ onAddAgain: (n) => (addAgain = n) });
    expect(addAgain).toBe(1);
    expect(hDenied.uploads.skips).toEqual([
      { path: "Northgate Labs/a.pdf", size: entryA.file.size, reason: "unreadable", detail: ADD_AGAIN_DETAIL },
    ]);
    expect(hDenied.uploads.failed).toEqual([]);
    expect(await hDenied.store.load()).toBeNull();

    // Case B: no folder handle, transient network error, stale File still readable -> succeeds on retry.
    let offline = true;
    const hLocal = createHarness({ failUpload: () => offline });
    const entryB = makeFile("Northgate Labs/b.pdf", "local-ok");
    await hLocal.uploads.add({ files: [entryB] });
    offline = false;
    await hLocal.uploads.retry();
    expect(hLocal.uploads.sent).toBe(1);
    expect(hLocal.uploads.failed).toEqual([]);
    expect(hLocal.uploads.skips).toEqual([]);
  });

  it("does not carry a later batch's alreadyHere count onto an earlier batch during retry()", async () => {
    let failFirst = true;
    const { uploads } = createHarness({
      hereState: (file) =>
        file.path.includes("batch2") ? { path: file.path, state: "here" } : { path: file.path, state: "new" },
      failUpload: () => failFirst,
    });

    // Run 1 (batch-1): 1 file fails, 0 alreadyHere.
    await uploads.add({ files: [makeFile("Halden Foods/batch1-fail.pdf")] });
    expect(uploads.failed).toHaveLength(1);
    expect(uploads.alreadyHere).toBe(0);

    // Run 2 (batch-2): 3 files already here, 0 failed.
    await uploads.add({
      files: [
        makeFile("Cedarline Systems/batch2-1.pdf"),
        makeFile("Cedarline Systems/batch2-2.pdf"),
        makeFile("Cedarline Systems/batch2-3.pdf"),
      ],
    });
    expect(uploads.batchId).toBe("batch-2");
    expect(uploads.alreadyHere).toBe(3);

    // Retry reopens batch-1; batch-1 has 0 alreadyHere, not 3 from batch-2.
    failFirst = false;
    await uploads.retry();
    expect(uploads.batchId).toBe("batch-1");
    expect(uploads.alreadyHere).toBe(0);
    expect(uploads.local?.alreadyHere).toBe(0);
  });
});

describe("same file picked twice, two runs at once, and 0-byte files", () => {
  it("handles the same file picked twice in one run without double-counting already_here", async () => {
    const seen = new Set<string>();
    const { uploads, calls } = createHarness({
      stageOutcome: (file) => {
        const key = `${file.path}:${file.hash}`;
        if (seen.has(key)) return { path: file.path, outcome: "already_here" };
        seen.add(key);
        return { path: file.path, outcome: "staged" };
      },
    });

    const copy1 = makeFile("Halden Foods/2026 - Jul 31/PD.pdf", "same-bytes");
    const copy2 = makeFile("Halden Foods/2026 - Jul 31/PD.pdf", "same-bytes");
    await uploads.add({ files: [copy1, copy2] });

    expect(calls.filesHere[0]).toHaveLength(2);
    expect(calls.stage.flat()).toHaveLength(2);
    expect(uploads.sent).toBe(1);
    expect(uploads.alreadyHere).toBe(1);
    expect(calls.finish).toEqual([{ batchId: "batch-1", failed: 0, alreadyHere: 0 }]);
    expect(uploads.skips).toEqual([]);
  });

  it("serializes two concurrent runs without interleaving, preserves run 1 failures across run 2, and recovers when run 1 fails to start", async () => {
    const order: string[] = [];
    let releaseRun1!: () => void;
    const gateRun1 = new Promise<void>((r) => (releaseRun1 = r));

    const { uploads, calls } = createHarness({
      startBatch: async (args) => {
        calls.startBatch.push(args);
        const id = `batch-${calls.startBatch.length}`;
        order.push(`start:${id}`);
        return id as never;
      },
      fetch: (async (_url: string, init?: RequestInit) => {
        const text = await (init?.body as Blob).text();
        order.push(`upload:${text}`);
        if (text === "run1-slow") await gateRun1;
        if (text === "run1-fail") throw new TypeError("Failed to fetch");
        return Response.json({ storageId: `s-${text}` });
      }) as unknown as typeof fetch,
      finish: async (args) => {
        calls.finish.push(args);
        order.push(`finish:${args.batchId}`);
        return null;
      },
    });

    const p1 = uploads.add({
      files: [makeFile("Halden Foods/slow.pdf", "run1-slow"), makeFile("Halden Foods/fail.pdf", "run1-fail")],
    });
    const p2 = uploads.add({
      files: [makeFile("Cedarline Systems/second.pdf", "run2-ok")],
    });

    await flushMicrotasks(10);
    // Run 2 has not started while run 1 is still uploading.
    expect(order).not.toContain("start:batch-2");

    releaseRun1();
    await Promise.all([p1, p2]);

    // Strict serialization: finish:batch-1 happened before start:batch-2.
    expect(order.indexOf("finish:batch-1")).toBeLessThan(order.indexOf("start:batch-2"));
    // Run 1's failed file is still kept for Try again after run 2 succeeded.
    expect(uploads.failed.map((f) => f.path)).toEqual(["Halden Foods/fail.pdf"]);
    expect(uploads.failedBatches[0]?.batchId).toBe("batch-1");

    // If run 1 throws in startBatch, run 2 still executes cleanly.
    let attempt = 0;
    const errors: unknown[] = [];
    const hErr = createHarness({
      startBatch: async () => {
        attempt += 1;
        if (attempt === 1) throw new Error("startBatch boom");
        return "batch-2" as never;
      },
    });
    const e1 = hErr.uploads.add({ files: [makeFile("Halden Foods/a.pdf")] }, { onError: (e) => errors.push(e) });
    const e2 = hErr.uploads.add({ files: [makeFile("Halden Foods/b.pdf")] });
    await Promise.all([e1, e2]);
    expect(errors).toHaveLength(1);
    expect(hErr.uploads.sent).toBe(1);
    expect(hErr.uploads.batchId).toBe("batch-2");
  });

  it("handles 0-byte files both via sortIntake pre-send skips and when passed directly to ImportUploads", async () => {
    const empty = makeFile("Northgate Labs/empty.pdf", "");
    expect(empty.file.size).toBe(0);

    // Path 1: normal page flow through sortIntake -> files: [], skips: [{ reason: "empty" }].
    const sorted = sortIntake([empty]);
    expect(sorted.add).toEqual([]);
    expect(sorted.skips).toEqual([{ path: "Northgate Labs/empty.pdf", size: 0, reason: "empty" }]);

    const h1 = createHarness();
    await h1.uploads.add({ files: sorted.add, skips: sorted.skips });
    expect(h1.calls.startBatch).toEqual([{ toSend: 0, alreadyHere: 0 }]);
    expect(h1.calls.recordSkips).toEqual([{ batchId: "batch-1", skips: [{ path: "Northgate Labs/empty.pdf", size: 0, reason: "empty" }] }]);
    expect(h1.calls.finish).toEqual([{ batchId: "batch-1", failed: 0, alreadyHere: 0 }]);
    expect(h1.uploads.phase).toBe("done");
    expect(h1.uploads.local?.notTakenIn).toBe(1);

    // Path 2: 0-byte file passed directly to ImportUploads (real sha256Hex + server refuses "empty").
    const h2 = createHarness({
      hash: sha256Hex,
      stageOutcome: (file) =>
        file.size === 0 ? { path: file.path, outcome: "refused", reason: "empty" } : { path: file.path, outcome: "staged" },
    });
    await h2.uploads.add({ files: [empty] });
    expect(h2.calls.stage.flat()[0]).toMatchObject({
      path: "Northgate Labs/empty.pdf",
      size: 0,
      hash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    });
    expect(h2.uploads.skips).toEqual([{ path: "Northgate Labs/empty.pdf", size: 0, reason: "refused", detail: "empty" }]);
  });
});

describe("skips sent in batches of 200 and not resent", () => {
  it("batches 450 pre-send skips and 30 runtime skips at SKIPS_MAX (200) without resending earlier skips", async () => {
    const preSkips: SkipEntry[] = Array.from({ length: 450 }, (_, i) => ({
      path: `Halden Foods/pre-${i}.png`,
      size: 512,
      reason: "file_type" as ImportSkipReason,
    }));
    const runtimeFiles = Array.from({ length: 30 }, (_, i) =>
      makeFastFile(`Halden Foods/del-${i}.pdf`)
    );

    const { uploads, calls } = createHarness({
      hereState: (file) => ({ path: file.path, state: "in_deleted", itemId: `del-${file.path}` as never }),
    });

    await uploads.add({ files: runtimeFiles, skips: preSkips });

    const batchSizes = calls.recordSkips.map((call) => call.skips.length);
    expect(batchSizes.every((len) => len > 0 && len <= SKIPS_MAX)).toBe(true);
    // 450 pre-send skips -> [200, 200, 50], then 25 + 5 runtime skips across 2 groups.
    expect(batchSizes).toEqual([200, 200, 50, 25, 5]);

    const allSentPaths = calls.recordSkips.flatMap((call) => call.skips.map((s) => s.path));
    expect(allSentPaths).toHaveLength(480);
    expect(new Set(allSentPaths).size).toBe(480);
    expect(uploads.skips).toHaveLength(480);
  });

  it("continues sending remaining skip batches quietly when one recordSkips call fails", async () => {
    let callIndex = 0;
    const errors: unknown[] = [];
    const { uploads, calls } = createHarness({
      recordSkips: async ({ batchId, skips }) => {
        callIndex += 1;
        if (callIndex === 1) throw new Error("recordSkips transient error");
        calls.recordSkips.push({ batchId, skips });
        return skips.length;
      },
    });

    const preSkips: SkipEntry[] = Array.from({ length: 450 }, (_, i) => ({
      path: `Cedarline Systems/skip-${i}.zip`,
      reason: "file_type",
    }));

    await uploads.add({ files: [], skips: preSkips }, { onError: (e) => errors.push(e) });

    expect(errors).toEqual([]);
    // Batches 2 (200) and 3 (50) still went through after batch 1 failed.
    expect(calls.recordSkips.map((c) => c.skips.length)).toEqual([200, 50]);
    expect(uploads.skips).toHaveLength(450);
  });
});

describe("20,000 files queued: scale, memory bound, contract limits, and no quadratic blowup", () => {
  it("streams 20,000 files within contract batch limits, keeping at most 2 groups in flight and linear time", async () => {
    const total = 20_000;
    const files = Array.from({ length: total }, (_, i) =>
      makeFastFile(`Company ${Math.floor(i / 60)}/2026 - Jul 31/file-${i}.pdf`, 1024, 1_700_000_000_000 + i)
    );

    let activeReads = 0;
    let peakActiveReads = 0;
    const filesHereSizes: number[] = [];
    const uploadUrlCounts: number[] = [];
    const stageSizes: number[] = [];

    let hashSeq = 0;
    const { uploads, calls } = createHarness({
      // A hash per file: files with one hash are the same bytes, and a group uploads those once (F20).
      hash: async () => {
        activeReads += 1;
        if (activeReads > peakActiveReads) peakActiveReads = activeReads;
        return (hashSeq++).toString(16).padStart(64, "0");
      },
      filesHere: async (batch) => {
        filesHereSizes.push(batch.length);
        return batch.map((f) => ({ path: f.path, state: "new" }));
      },
      uploadUrls: async (count) => {
        uploadUrlCounts.push(count);
        return Array.from({ length: count }, (_, idx) => `https://upload.test/${idx}`);
      },
      fetch: (async () => {
        activeReads -= 1;
        return Response.json({ storageId: "s-1" });
      }) as unknown as typeof fetch,
      stage: async ({ files: batch }) => {
        stageSizes.push(batch.length);
        return batch.map((f) => ({ path: f.path, outcome: "staged" }));
      },
    });

    const start = performance.now();
    await uploads.add({ files });
    const elapsedMs = performance.now() - start;

    expect(uploads.sent).toBe(total);
    expect(calls.startBatch).toEqual([{ toSend: total, alreadyHere: 0 }]);
    expect(calls.finish).toEqual([{ batchId: "batch-1", failed: 0, alreadyHere: 0 }]);
    expect(Math.max(...filesHereSizes)).toBeLessThanOrEqual(FILES_HERE_MAX);
    expect(Math.max(...filesHereSizes)).toBeLessThanOrEqual(CHECK_GROUP);
    expect(Math.max(...uploadUrlCounts)).toBeLessThanOrEqual(UPLOAD_URLS_MAX);
    expect(Math.max(...stageSizes)).toBeLessThanOrEqual(STAGE_FILES_MAX);
    expect(filesHereSizes).toHaveLength(total / CHECK_GROUP);
    // Pipeline reads group i+1 while group i sends, so peak bytes held <= 2 groups (50 files).
    expect(peakActiveReads).toBeLessThanOrEqual(CHECK_GROUP * 2);
    expect(elapsedMs).toBeLessThan(10_000);
  });

  it("caps checkGroups by 64 MB bytes even when files are 50 MB PDFs", () => {
    const fiftyMb = 50 * 1024 * 1024;
    const bigFiles = [
      makeFastFile("Halden Foods/a.pdf", fiftyMb),
      makeFastFile("Halden Foods/b.pdf", fiftyMb),
      makeFastFile("Halden Foods/c.pdf", fiftyMb),
    ];
    const groups = checkGroups(bigFiles);
    expect(groups.map((g) => g.length)).toEqual([1, 1, 1]);
    expect(CHECK_GROUP_BYTES).toBe(64 * 1024 * 1024);

    // One oversized file (> 64 MB) still forms its own group without stalling.
    const huge = makeFastFile("Halden Foods/huge.pdf", 80 * 1024 * 1024);
    expect(checkGroups([huge]).map((g) => g.length)).toEqual([1]);
  });

  it("does not reallocate this.skips on every individual skipped file (avoids O(N^2) blowup at 20,000 skips)", async () => {
    const count = 4_000;
    const files = Array.from({ length: count }, (_, i) =>
      makeFastFile(`Halden Foods/del-${i}.pdf`, 1024, 1_700_000_000_000 + i)
    );
    const { uploads } = createHarness({
      hash: async () => "b".repeat(64),
      filesHere: async (batch) => batch.map((f) => ({ path: f.path, state: "in_deleted", itemId: "item-1" as never })),
      recordSkips: async ({ skips }) => skips.length,
    });

    let skipAssignments = 0;
    let totalElementsCopied = 0;
    let currentSkips: SkipEntry[] = uploads.skips;
    Object.defineProperty(uploads, "skips", {
      get: () => currentSkips,
      set: (next: SkipEntry[]) => {
        skipAssignments += 1;
        totalElementsCopied += next.length;
        currentSkips = next;
      },
      configurable: true,
    });

    await uploads.add({ files });

    expect(uploads.skips).toHaveLength(count);
    // Batching skip updates per flush (160 flushes) keeps assignments <= groups + 5 and copies well below per-file O(N^2)
    // (current code does 4,001 assignments and ~8,000,000 element copies for 4,000 files, ~200,000,000 at 20,000).
    expect(skipAssignments).toBeLessThanOrEqual(Math.ceil(count / CHECK_GROUP) + 5);
    expect(totalElementsCopied).toBeLessThan(count * 100);
  });
});

describe("quiet errors vs errors that reach the error toast", () => {
  it("keeps every QUIET_FAILURE_FUNCTIONS call quiet on both domain refusals and untyped crashes", () => {
    const expectedQuiet = [
      ["ingestion:sheetFile", "Q"],
      ["ingestion:sheetFileText", "A"],
      ["ingestion:importFilesHere", "Q"],
      ["ingestion:generateImportUploadUrls", "M"],
      ["ingestion:stageImportFiles", "M"],
      ["ingestion:recordImportSkips", "M"],
    ] as const;

    expect([...QUIET_FAILURE_FUNCTIONS].sort()).toEqual(expectedQuiet.map(([fn]) => fn).sort());

    for (const [fn, kind] of expectedQuiet) {
      expect(isHandledRefusalLog(convexLog(fn, null, kind)), `${fn} crash`).toBe(true);
      expect(
        isHandledRefusalLog(convexLog(fn, { code: "INVALID_INPUT", message: "bad" }, kind)),
        `${fn} domain refusal`
      ).toBe(true);
      expect(
        isHandledRefusalLog(convexLog(fn, { code: "NOT_AUTHORIZED", message: "no" }, kind)),
        `${fn} auth refusal`
      ).toBe(true);
    }
  });

  it("lets run-stopping import mutations, untyped crashes of other import calls, and non-Convex errors reach the error toast", () => {
    const mustToast = [
      ["ingestion:startImportBatch", "M"],
      ["ingestion:finishImportBatch", "M"],
      ["ingestion:importHistory", "Q"],
      ["ingestion:importSkips", "Q"],
      ["ingestion:sheetTotals", "Q"],
    ] as const;

    for (const [fn, kind] of mustToast) {
      expect(isHandledRefusalLog(convexLog(fn, null, kind)), `${fn} crash`).toBe(false);
      expect(
        isHandledRefusalLog(convexLog(fn, { code: "INVALID_INPUT", message: "bad" }, kind)),
        `${fn} refusal`
      ).toBe(false);
    }

    // HANDLED_REFUSAL_FUNCTIONS stay quiet only when a domain ConvexError code is present.
    for (const fn of [
      "ingestion:setSheetLabels",
      "ingestion:removeItems",
      "ingestion:restoreItems",
      "ingestion:approveItem",
      "ingestion:getUploaderConfig",
      // Resume and Try again carry on in a new batch when reopening is refused (F17).
      "ingestion:reopenImportBatch",
    ]) {
      expect(HANDLED_REFUSAL_FUNCTIONS.has(fn), fn).toBe(true);
      expect(isHandledRefusalLog(convexLog(fn, { code: "INVALID_STATE", message: "refused" })), fn).toBe(true);
      expect(isHandledRefusalLog(convexLog(fn, null)), `${fn} crash`).toBe(false);
    }

    // Plain console errors and mid-line matches must still trigger the error toast.
    expect(isHandledRefusalLog("storage upload failed TypeError: Failed to fetch")).toBe(false);
    expect(isHandledRefusalLog(`prefix ${convexLog("ingestion:stageImportFiles", null)}`)).toBe(false);
    expect(isHandledRefusalLog("")).toBe(false);
  });

  it("keeps console.error silent across all per-file failures in ImportUploads", async () => {
    const errorSpy = vi.spyOn(console, "error");
    const { uploads } = createHarness({
      filesHere: async () => {
        throw new Error("check down");
      },
      uploadUrls: async () => {
        throw new Error("urls down");
      },
      recordSkips: async () => {
        throw new Error("skips down");
      },
    });
    const unreadable = makeFile("Halden Foods/bad.pdf");
    Object.defineProperty(unreadable.file, "arrayBuffer", {
      value: () => Promise.reject(new DOMException("Unreadable", "NotReadableError")),
    });

    await uploads.add({ files: [unreadable, makeFile("Halden Foods/offline.pdf")] });

    expect(uploads.skips).toHaveLength(2);
    expect(errorSpy).not.toHaveBeenCalled();
  });
});

describe("fix round 2: a staging call that throws, same bytes in one group, a file taken fresh", () => {
  it("tries a failed staging call again one file a call, so only the bad file is not sent (F12)", async () => {
    const { uploads, calls } = createHarness({
      // Stored bytes, so no upload timing decides how the files are grouped for staging.
      hereState: (file) => ({ path: file.path, state: "bytes_known" }),
      stage: async ({ files }) => {
        calls.stage.push(files);
        if (files.some((file) => file.path.endsWith("bad.pdf"))) throw new Error("Value does not match validator");
        return files.map((file) => ({ path: file.path, outcome: "staged" as const }));
      },
    });
    const files = [
      makeFile("Halden Foods/2025 - Dec 31/a.pdf"),
      makeFile("Halden Foods/2025 - Dec 31/bad.pdf"),
      makeFile("Halden Foods/2025 - Dec 31/c.pdf"),
    ];
    await uploads.add({ files });

    // The first file is staged as it comes; the call holding the bad file fails and is tried again one file a call.
    expect(calls.stage.map((group) => group.map((file) => file.path.split("/").pop()))).toEqual([["a.pdf"], ["bad.pdf", "c.pdf"], ["bad.pdf"], ["c.pdf"]]);
    expect(uploads.sent).toBe(2);
    expect(uploads.skips).toEqual([
      { path: "Halden Foods/2025 - Dec 31/bad.pdf", size: files[1]!.file.size, reason: "upload_failed", detail: "Value does not match validator" },
    ]);
    expect(uploads.failed.map((file) => file.path)).toEqual(["Halden Foods/2025 - Dec 31/bad.pdf"]);
    expect(calls.finish).toEqual([{ batchId: "batch-1", failed: 1, alreadyHere: 0 }]);

    // Try again sends the bad file alone, never with the good ones again.
    calls.stage.length = 0;
    await uploads.retry();
    expect(calls.stage.map((group) => group.map((file) => file.path))).toEqual([["Halden Foods/2025 - Dec 31/bad.pdf"]]);
  });

  it("uploads the bytes of two same-bytes files in one group once, and stages the second after the first (F20)", async () => {
    const { uploads, calls } = createHarness();
    await uploads.add({
      files: [
        makeFile("Halden Foods/2025 - Dec 31/Submitted/PD.pdf", "same bytes"),
        makeFile("Halden Foods/2025 - Dec 31/Drafts/PD copy.pdf", "same bytes"),
        makeFile("Halden Foods/2025 - Dec 31/Other.pdf", "other bytes"),
      ],
    });
    expect(calls.uploads).toHaveLength(2);
    expect(calls.stage.flat().map((file) => [file.path, Boolean(file.storageId)])).toEqual([
      ["Halden Foods/2025 - Dec 31/Submitted/PD.pdf", true],
      ["Halden Foods/2025 - Dec 31/Drafts/PD copy.pdf", false],
      ["Halden Foods/2025 - Dec 31/Other.pdf", true],
    ]);
    expect(uploads.sent).toBe(3);
  });

  it("lists a same-bytes copy as not sent when the one upload of its bytes fails (F20)", async () => {
    const { uploads, calls } = createHarness({ failUpload: () => true });
    await uploads.add({
      files: [makeFile("Cedarline Systems/a.pdf", "same bytes"), makeFile("Cedarline Systems/b.pdf", "same bytes")],
    });
    // Four tries of the one upload, none for the copy.
    expect(calls.uploads).toHaveLength(4);
    expect(calls.stage).toEqual([]);
    expect(uploads.skips.map((skip) => [skip.path, skip.reason])).toEqual([
      ["Cedarline Systems/a.pdf", "upload_failed"],
      ["Cedarline Systems/b.pdf", "upload_failed"],
    ]);
    expect(uploads.failed).toHaveLength(2);
  });

  it("uploads each same-bytes file by itself on the second pass, so none is lost to a second bytes_missing (F20)", async () => {
    const { uploads, calls } = createHarness({
      hereState: (file) => ({ path: file.path, state: "bytes_known" }),
      // Stored bytes gone: anything staged with no upload of its own is refused.
      stageOutcome: (file) =>
        file.storageId ? { path: file.path, outcome: "staged" } : { path: file.path, outcome: "refused", reason: "bytes_missing" },
    });
    await uploads.add({
      files: [makeFile("Halden Foods/a.pdf", "same bytes"), makeFile("Halden Foods/b.pdf", "same bytes")],
    });
    expect(calls.uploads).toHaveLength(2);
    expect(uploads.sent).toBe(2);
    expect(uploads.skips).toEqual([]);
  });

  it("finishes the kept entry of a file Try again took fresh with a new size, so Resume counts it once", async () => {
    const store = new MemoryRunStore();
    const { uploads, deps } = createHarness({ store, failUpload: () => true });
    const fresh: FileEntryHandle = {
      kind: "file",
      name: "PD.pdf",
      getFile: async () => new File(["changed by OneDrive"], "PD.pdf", { type: "application/pdf", lastModified: 1_800_000_000_000 }),
    };
    const handle = makeFolderHandle("Northgate Labs", [fresh]);
    await uploads.add({ files: [makeFile("Northgate Labs/PD.pdf", "first", { from: "Northgate Labs/PD.pdf" })], handle });
    expect(uploads.failed).toHaveLength(1);

    // Try again takes the file fresh (new size and last change) and it fails again.
    await uploads.retry();
    expect(uploads.failed).toHaveLength(1);
    const kept = await store.load();
    expect(kept?.files.map((file) => [file.size, file.state])).toEqual([
      [5, "done"],
      [19, "skipped"],
    ]);
    // A later visit offers one file to carry on, not the old copy as well.
    const again = new ImportUploads();
    again.connect(deps);
    await flushMicrotasks();
    expect(again.saved?.left).toBe(1);
  });
});

describe("a run another admin kept, or whose batch is gone (Fable F17)", () => {
  function refusal(): Error {
    return Object.assign(new Error("These files belong to another upload. Add them again."), {
      data: { code: "INVALID_INPUT", message: "These files belong to another upload. Add them again." },
    });
  }

  it("resumes in a new batch when reopening the kept batch is refused", async () => {
    const store = new MemoryRunStore();
    const file = makeFile("Halden Foods/2026 - Jul 31/Submitted/plan.pdf", "kept-by-dana", { lastModified: 100 });
    await store.begin(
      {
        id: "r-other-admin",
        batchId: "batch-dana",
        startedAt: 1,
        updatedAt: 2,
        folderName: "Halden Foods",
        plan: { roots: [{ name: "Halden Foods", kind: "company" }] },
      },
      [{ path: file.path, size: file.file.size, lastModified: 100, state: "pending" }]
    );
    const staged: string[] = [];
    const errors: unknown[] = [];
    const { uploads, calls } = createHarness({
      store,
      reopen: async (args) => {
        calls.reopen.push(args);
        throw refusal();
      },
      stage: async ({ batchId, files }) => {
        staged.push(...files.map((f) => `${batchId}:${f.path}`));
        return files.map((f) => ({ path: f.path, outcome: "staged" as const }));
      },
    });
    await flushMicrotasks();
    expect(uploads.saved?.left).toBe(1);

    await uploads.add({ files: [file], resume: true }, { onError: (error) => errors.push(error) });

    expect(errors).toEqual([]);
    expect(calls.reopen).toEqual([{ batchId: "batch-dana" }]);
    expect(calls.startBatch).toEqual([{ toSend: 1, alreadyHere: 0 }]);
    expect(staged).toEqual(["batch-1:Halden Foods/2026 - Jul 31/Submitted/plan.pdf"]);
    expect(uploads.batchId).toBe("batch-1");
    expect(await store.load()).toBeNull();
    expect(uploads.saved).toBeNull();
  });

  it("sends Try again's files in a new batch when reopening their batch is refused", async () => {
    let refuse = false;
    let failUploads = true;
    const staged: string[] = [];
    const { uploads, calls } = createHarness({
      failUpload: () => failUploads,
      reopen: async (args) => {
        calls.reopen.push(args);
        if (refuse) throw refusal();
        return null;
      },
      stage: async ({ batchId, files }) => {
        staged.push(...files.map((f) => `${batchId}:${f.path}`));
        return files.map((f) => ({ path: f.path, outcome: "staged" as const }));
      },
    });
    await uploads.add({ files: [makeFile("Cedarline Systems/2025 - Dec 31/plan.pdf", "retry-me")] });
    expect(uploads.failedBatches.map((entry) => entry.batchId)).toEqual(["batch-1"]);

    refuse = true;
    failUploads = false;
    const errors: unknown[] = [];
    await uploads.retry({ onError: (error) => errors.push(error) });

    expect(errors).toEqual([]);
    expect(calls.reopen).toEqual([{ batchId: "batch-1" }]);
    expect(calls.startBatch.map((args) => args.toSend)).toEqual([1, 1]);
    expect(staged).toEqual(["batch-2:Cedarline Systems/2025 - Dec 31/plan.pdf"]);
    expect(uploads.failedBatches).toEqual([]);
    expect(uploads.batchId).toBe("batch-2");
  });

  it("does not start a new batch when reopening fails for another reason (offline)", async () => {
    const store = new MemoryRunStore();
    const file = makeFile("Northgate Labs/notes.pdf", "offline", { lastModified: 100 });
    await store.begin(
      { id: "r-offline", batchId: "batch-kept", startedAt: 1, updatedAt: 2, folderName: "Northgate Labs", plan: { roots: [] } },
      [{ path: file.path, size: file.file.size, lastModified: 100, state: "pending" }]
    );
    const errors: unknown[] = [];
    const { uploads, calls } = createHarness({
      store,
      reopen: async () => {
        throw new TypeError("Failed to fetch");
      },
    });
    await flushMicrotasks();

    await uploads.add({ files: [file], resume: true }, { onError: (error) => errors.push(error) });

    expect(errors).toHaveLength(1);
    expect(calls.startBatch).toEqual([]);
    expect((await store.load())?.run.batchId).toBe("batch-kept");
    await flushMicrotasks();
    expect(uploads.saved?.left).toBe(1);
  });
});

/** Two tabs' in-memory stores over one kept run, as every tab of a browser shares one IndexedDB. */
function memoryTabs(): [MemoryRunStore, MemoryRunStore] {
  const shared: { run: SavedRun | null; files: Map<string, SavedFile> } = { run: null, files: new Map() };
  const tab = () => {
    const store = new MemoryRunStore();
    Object.defineProperty(store, "run", { get: () => shared.run, set: (value) => (shared.run = value) });
    Object.defineProperty(store, "files", { get: () => shared.files, set: (value) => (shared.files = value) });
    return store;
  };
  return [tab(), tab()];
}

describe("two Import tabs at once (GR-3)", () => {
  it("keeps the first tab's files out of the run a second tab began, and never clears it", async () => {
    const [storeA, storeB] = memoryTabs();
    let failA = true;
    let failB = true;
    const tabA = createHarness({ store: storeA, failUpload: () => failA });
    await tabA.uploads.add({ files: [makeFile("Halden Foods/a.pdf", "a bytes")], folderName: "Halden Foods" });
    expect(tabA.uploads.failed).toHaveLength(1);

    // A second Import tab starts its own run: it replaces the kept run.
    const tabB = createHarness({ store: storeB, startBatch: async () => "batch-b" as never, failUpload: () => failB });
    await flushMicrotasks();
    await tabB.uploads.add({ files: [makeFile("Cedarline Systems/b.pdf", "b bytes")], folderName: "Cedarline Systems" });
    const runB = (await storeB.load())!.run;
    expect(runB.batchId).toBe("batch-b");

    // The first tab's Try again sends its file and finishes: the second tab's run is left as it was.
    failA = false;
    await tabA.uploads.retry();
    expect(tabA.uploads.failed).toHaveLength(0);
    const kept = await storeB.load();
    expect(kept?.run).toMatchObject({ id: runB.id, batchId: "batch-b", folderName: "Cedarline Systems" });
    expect(kept?.files.map((file) => [file.path, file.state, file.reason])).toEqual([["Cedarline Systems/b.pdf", "skipped", "upload_failed"]]);
    expect(tabA.uploads.saved).toBeNull();

    // The second tab still writes into its own run, and clears it once it is done.
    failB = false;
    await tabB.uploads.retry();
    expect(tabB.uploads.failed).toHaveLength(0);
    expect(await storeB.load()).toBeNull();
  });

  it("stops writing into the kept run once a page visit finds another tab replaced it", async () => {
    const [storeA, storeB] = memoryTabs();
    let failA = true;
    const tabA = createHarness({ store: storeA, failUpload: () => failA });
    await tabA.uploads.add({ files: [makeFile("Halden Foods/a.pdf", "a bytes")], folderName: "Halden Foods" });
    const tabB = createHarness({ store: storeB, startBatch: async () => "batch-b" as never, failUpload: () => true });
    await tabB.uploads.add({ files: [makeFile("Cedarline Systems/b.pdf", "b bytes")], folderName: "Cedarline Systems" });

    // The first tab comes back to Import: it looks up the kept run, which is now the other tab's.
    tabA.uploads.connect(tabA.deps);
    await flushMicrotasks();
    failA = false;
    await tabA.uploads.retry();

    const kept = await storeB.load();
    expect(kept?.run.batchId).toBe("batch-b");
    expect(kept?.files.map((file) => file.path)).toEqual(["Cedarline Systems/b.pdf"]);
  });
});

describe("Resume with a file changed on disk since (GR-4)", () => {
  it("finishes a kept file's old entry when Resume sends it under a new size or last change, in one write with the new one", async () => {
    const store = new MemoryRunStore();
    const changed = makeFile("Northgate Labs/PD.pdf", "edited by OneDrive", { lastModified: 2_000 });
    const retried = makeFile("Northgate Labs/plan.pdf", "plan v2", { lastModified: 2_000 });
    await store.begin(
      { id: "r-changed", batchId: "batch-kept", startedAt: 1, updatedAt: 1, folderName: "Northgate Labs", plan: { roots: [] } },
      [
        { path: changed.path, size: 5, lastModified: 1_000, state: "pending" },
        { path: retried.path, size: 4, lastModified: 1_000, state: "skipped", reason: "upload_failed" },
        // Not picked this time (OneDrive could not open it): still to send.
        { path: "Northgate Labs/offline.pdf", size: 9, lastModified: 1_000, state: "pending" },
      ]
    );
    let staging!: () => void;
    const stageStarted = new Promise<void>((resolve) => (staging = resolve));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { uploads } = createHarness({
      store,
      stage: async ({ files }) => {
        staging();
        await gate;
        return files.map((file) => ({ path: file.path, outcome: "staged" as const }));
      },
    });
    await flushMicrotasks();
    expect(uploads.saved?.left).toBe(3);

    const run = uploads.add({ files: [changed, retried], resume: true });
    await stageStarted;
    // Before anything is staged: the old entries are finished with, the new ones still to send.
    const during = (await store.load())!.files.map((file) => [file.path, file.size, file.state]);
    expect(during).toEqual(
      expect.arrayContaining([
        [changed.path, 5, "done"],
        [changed.path, changed.file.size, "pending"],
        [retried.path, 4, "done"],
        [retried.path, retried.file.size, "pending"],
        ["Northgate Labs/offline.pdf", 9, "pending"],
      ])
    );
    expect(during).toHaveLength(5);
    release();
    await run;

    expect(uploads.sent).toBe(2);
    // Only the file that could not be opened is offered again, not the old copies too.
    await flushMicrotasks();
    expect(uploads.saved?.left).toBe(1);
    const kept = await store.load();
    expect(kept?.files.filter((file) => file.state === "pending").map((file) => file.path)).toEqual(["Northgate Labs/offline.pdf"]);
  });

  it("clears the kept run once a changed file is sent and nothing else is left", async () => {
    const store = new MemoryRunStore();
    const changed = makeFile("Halden Foods/PD.pdf", "a longer edit", { lastModified: 3_000 });
    await store.begin(
      { id: "r-one", batchId: "batch-one", startedAt: 1, updatedAt: 1, folderName: "Halden Foods", plan: { roots: [] } },
      [
        { path: changed.path, size: 3, lastModified: 1_000, state: "pending" },
        { path: "Halden Foods/done.pdf", size: 4, lastModified: 1_000, state: "done" },
      ]
    );
    const { uploads } = createHarness({ store });
    await flushMicrotasks();
    await uploads.add({ files: [changed], resume: true });
    expect(uploads.sent).toBe(1);
    expect(await store.load()).toBeNull();
    expect(uploads.saved).toBeNull();
  });

  it("keeps two different kept files that share a path when both are picked again unchanged", async () => {
    const store = new MemoryRunStore();
    const first = makeFile("Cedarline Systems/PD.pdf", "one", { lastModified: 1_000 });
    const second = makeFile("Cedarline Systems/PD.pdf", "second", { lastModified: 2_000 });
    await store.begin(
      { id: "r-pair", batchId: "batch-pair", startedAt: 1, updatedAt: 1, folderName: "Cedarline Systems", plan: { roots: [] } },
      [
        { path: first.path, size: first.file.size, lastModified: 1_000, state: "pending" },
        { path: second.path, size: second.file.size, lastModified: 2_000, state: "pending" },
      ]
    );
    const updates: SavedFile[][] = [];
    const update = store.update.bind(store);
    store.update = async (run, files) => {
      updates.push([...files]);
      return update(run, files);
    };
    const { uploads } = createHarness({ store });
    await flushMicrotasks();
    await uploads.add({ files: [first, second], resume: true });
    // The resume's first write (the batch) finishes no kept entry: both files are sent under their own keys.
    expect(updates[0]).toEqual([]);
    expect(uploads.sent).toBe(2);
  });

  it("keeps the other same-path file still to send when only one of two is picked again unchanged (Greptile, PR #85)", async () => {
    const store = new MemoryRunStore();
    const first = makeFile("Cedarline Systems/Report.pdf", "one", { lastModified: 1_000 });
    await store.begin(
      { id: "r-half", batchId: "batch-half", startedAt: 1, updatedAt: 1, folderName: "Cedarline Systems", plan: { roots: [] } },
      [
        { path: first.path, size: first.file.size, lastModified: 1_000, state: "pending" },
        // A different file at the same path that was not picked this time.
        { path: first.path, size: 42, lastModified: 2_000, state: "pending" },
      ]
    );
    const { uploads } = createHarness({ store });
    await flushMicrotasks();
    await uploads.add({ files: [first], resume: true });

    expect(uploads.sent).toBe(1);
    const kept = await store.load();
    expect(kept?.files.filter((file) => file.state === "pending").map((file) => [file.path, file.size])).toEqual([[first.path, 42]]);
    await flushMicrotasks();
    expect(uploads.saved?.left).toBe(1);
  });

  it("finishes only one old entry for each changed file at a shared path (Greptile, PR #85)", async () => {
    const store = new MemoryRunStore();
    const changed = makeFile("Cedarline Systems/Report.pdf", "edited since", { lastModified: 3_000 });
    await store.begin(
      { id: "r-one-for-one", batchId: "batch-1for1", startedAt: 1, updatedAt: 1, folderName: "Cedarline Systems", plan: { roots: [] } },
      [
        { path: changed.path, size: 3, lastModified: 1_000, state: "pending" },
        { path: changed.path, size: 42, lastModified: 2_000, state: "pending" },
      ]
    );
    const { uploads } = createHarness({ store });
    await flushMicrotasks();
    await uploads.add({ files: [changed], resume: true });

    expect(uploads.sent).toBe(1);
    const kept = await store.load();
    // One old entry is finished by the changed file; the other is still to send.
    expect(kept?.files.filter((file) => file.state === "pending")).toHaveLength(1);
    await flushMicrotasks();
    expect(uploads.saved?.left).toBe(1);
  });
});
