import { afterEach, describe, expect, it, vi } from "vitest";
import type { Id } from "../../../../convex/_generated/dataModel";
import { contextPath } from "../../../../convex/lib/ingestionClassify";
import {
  companyQuestion,
  folderNameOf,
  offersSortLater,
  planPick,
  planWalkSkips,
  readPick,
  UNREADABLE_FOLDER_DETAIL,
  UNREADABLE_WALK_FILE_DETAIL,
  walkFolderHandle,
  withSavedKinds,
  type FileEntryHandle,
  type FolderHandle,
  type PlannedFile,
} from "./importPick";
import type { IntakeFile } from "./importIntake";
import type { FilesHereRow, SkipRecord, StageFile, StageRow } from "./importContract";
import {
  doneKeys,
  fileKey,
  IndexedDbRunStore,
  MemoryRunStore,
  stillToDo,
  type RunStore,
  type SavedFile,
  type SavedRun,
} from "./importRunStore";
import type { SkipEntry } from "./importSkips";
import { CHECK_GROUP, ImportUploads, type UploadDeps } from "./importUploads.svelte";
import { uploadBytes } from "$lib/uploads/originalUpload";

// importUploads.svelte.ts uses Svelte 5 $state/$state.raw on class fields.
vi.hoisted(() => {
  const g = globalThis as Record<string, unknown>;
  if (typeof g.$state !== "function") {
    const state = <T>(v: T) => v;
    g.$state = Object.assign(state, { raw: <T>(v: T) => v });
  }
});

const BATCH = (n: number) => `batch-${n}` as Id<"importBatches">;
const STORAGE = (n: number) => `storage-${n}` as Id<"_storage">;

function makeIntake(path: string, body = path, lastModified = 1_700_000_000_000): IntakeFile {
  const name = path.split("/").pop() ?? path;
  return { path, file: new File([body], name, { type: "application/pdf", lastModified }) };
}

function makePlanned(
  path: string,
  body = path,
  opts: { lastModified?: number; from?: string; context?: PlannedFile["context"] } = {}
): PlannedFile {
  const name = path.split("/").pop() ?? path;
  const file = new File([body], name, {
    type: "application/pdf",
    lastModified: opts.lastModified ?? 1_700_000_000_000,
  });
  return {
    path,
    file,
    ...(opts.from ? { from: opts.from } : {}),
    ...(opts.context ? { context: opts.context } : {}),
  };
}

function makeFolder(
  name: string,
  children: Array<FolderHandle | FileEntryHandle>,
  opts: { perm?: PermissionState; throwAfter?: number } = {}
): FolderHandle {
  const perm = opts.perm ?? "granted";
  return {
    kind: "directory",
    name,
    values: async function* () {
      let yielded = 0;
      for (const child of children) {
        if (opts.throwAfter !== undefined && yielded >= opts.throwAfter) {
          throw new DOMException("Folder unreadable", "NotReadableError");
        }
        yielded += 1;
        yield child;
      }
      if (opts.throwAfter !== undefined && yielded >= opts.throwAfter) {
        throw new DOMException("Folder unreadable", "NotReadableError");
      }
    },
    getDirectoryHandle: async (childName: string) => {
      const hit = children.find((entry) => entry.kind === "directory" && entry.name === childName);
      if (!hit || hit.kind !== "directory") throw new DOMException("Not found", "NotFoundError");
      return hit;
    },
    getFileHandle: async (childName: string) => {
      const hit = children.find((entry) => entry.kind === "file" && entry.name === childName);
      if (!hit || hit.kind !== "file") throw new DOMException("Not found", "NotFoundError");
      return hit;
    },
    queryPermission: async () => perm,
    requestPermission: async () => perm,
  } as FolderHandle;
}

function makeFileEntry(name: string, body = name, lastModified = 1_700_000_000_000): FileEntryHandle {
  const file = new File([body], name, { type: "application/pdf", lastModified });
  return { kind: "file", name, getFile: async () => file };
}

function makeUnreadableFileEntry(name: string): FileEntryHandle {
  return {
    kind: "file",
    name,
    getFile: async () => {
      throw new DOMException("Locked", "NotReadableError");
    },
  };
}

function makeInvalidInputError(message = "These files belong to another upload. Add them again."): Error {
  const err = new Error(message) as Error & { data?: { code: string; message: string } };
  err.data = { code: "INVALID_INPUT", message };
  return err;
}

function makeDeps(overrides: Partial<UploadDeps> = {}) {
  let batchSeq = 0;
  let urlSeq = 0;
  let storageSeq = 0;
  const store = overrides.store ?? new MemoryRunStore();
  const stagedCalls: Array<{ batchId: Id<"importBatches">; files: StageFile[] }> = [];
  const skipCalls: Array<{ batchId: Id<"importBatches">; skips: SkipRecord[] }> = [];
  const finishCalls: Array<{ batchId: Id<"importBatches">; failed: number; alreadyHere?: number }> = [];
  const reopenCalls: Array<{ batchId: Id<"importBatches"> }> = [];
  const uploadUrlCounts: number[] = [];
  const fetchCalls: string[] = [];

  const deps: UploadDeps = {
    filesHere: async (files) => files.map((file): FilesHereRow => ({ path: file.path, state: "new" })),
    startBatch: async () => BATCH(++batchSeq),
    uploadUrls: async (count) => {
      uploadUrlCounts.push(count);
      return Array.from({ length: count }, () => `https://upload.test/${++urlSeq}`);
    },
    stage: async (args) => {
      stagedCalls.push({ batchId: args.batchId, files: args.files });
      return args.files.map((file): StageRow => ({ path: file.path, outcome: "staged" }));
    },
    recordSkips: async (args) => {
      skipCalls.push(args);
    },
    finish: async (args) => {
      finishCalls.push(args);
    },
    reopen: async (args) => {
      reopenCalls.push(args);
    },
    fetch: (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      fetchCalls.push(url);
      return Response.json({ storageId: STORAGE(++storageSeq) });
    }) as typeof fetch,
    hash: async (bytes) => {
      const view = new Uint8Array(bytes);
      let acc = 0;
      for (const b of view) acc = (acc * 31 + b) >>> 0;
      return acc.toString(16).padStart(64, "0");
    },
    sleep: async () => {},
    store,
    ...overrides,
  };

  return { deps, store, stagedCalls, skipCalls, finishCalls, reopenCalls, uploadUrlCounts, fetchCalls };
}

function makeRun(overrides: Partial<SavedRun> = {}): SavedRun {
  return {
    id: "run-1",
    batchId: BATCH(1),
    startedAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    folderName: "Halden Foods",
    plan: { roots: [{ name: "Halden Foods", kind: "company" }] },
    ...overrides,
  };
}

function makeSaved(path: string, state: SavedFile["state"], overrides: Partial<SavedFile> = {}): SavedFile {
  return {
    path,
    size: 128,
    lastModified: 1_700_000_000_000,
    state,
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// --- 1. readPick with known companies and saved kinds ---

describe("readPick with known companies and saved kinds", () => {
  it("matches known company folders across case, diacritics and extra spaces, while keeping partial-name lookalikes unknown", () => {
    const files = [
      makeIntake("Cafe  Nord/notes.pdf"),
      makeIntake("Technical/spec.pdf"),
    ];
    const roots = readPick(files, ["Café Nord", "Technical Solutions"]);
    expect(roots.map((r) => [r.name, r.kind])).toEqual([
      ["Cafe  Nord", "company"],
      ["Technical", "unknown"],
    ]);
  });

  it("treats folders without year subfolders as unknown when knownCompanies is empty, while keeping structured folders", () => {
    const files = [
      makeIntake("Financial Info/budget.pdf"),
      makeIntake("Halden Foods/2025 - Mar 31/PD.pdf"),
      makeIntake("2026 - Jul 31/PD.pdf"),
      makeIntake("Submitted/PD.pdf"),
    ];
    const roots = readPick(files, []);
    expect(roots.map((r) => [r.name, r.kind])).toEqual([
      ["Financial Info", "unknown"],
      ["Halden Foods", "company"],
      ["2026 - Jul 31", "year"],
      ["Submitted", "stage"],
    ]);
  });

  it("withSavedKinds swaps company and unknown in both directions on resume without altering other root kinds", () => {
    const nowKnown = readPick(
      [
        makeIntake("Financial Info/2026 - Mar 31/new.pdf"),
        makeIntake("Northgate Labs/notes.pdf"),
        makeIntake("Submitted/PD.pdf"),
      ],
      []
    );
    expect(nowKnown.map((r) => [r.name, r.kind])).toEqual([
      ["Financial Info", "company"],
      ["Northgate Labs", "unknown"],
      ["Submitted", "stage"],
    ]);

    const restored = withSavedKinds(nowKnown, [
      { name: "Financial Info", kind: "unknown" },
      { name: "Northgate Labs", kind: "company" },
      { name: "Submitted", kind: "unknown" },
    ]);
    expect(restored.map((r) => [r.name, r.kind])).toEqual([
      ["Financial Info", "unknown"],
      ["Northgate Labs", "company"],
      ["Submitted", "stage"],
    ]);
  });

  it("companyQuestion offers folderName only when exactly one unplaced folder is picked", () => {
    const one = readPick([makeIntake("Financial Info/budget.pdf")], []);
    expect(companyQuestion(one)).toMatchObject({ what: "folder", folderName: "Financial Info", askYear: true });

    const two = readPick(
      [makeIntake("Project Alpha/budget.pdf"), makeIntake("Project Beta/notes.pdf")],
      []
    );
    expect(companyQuestion(two)).toMatchObject({ what: "folder", folderName: null, askYear: true });
  });
});

// --- 2. planPick name cleaning and folderNameOf ---

describe("planPick name cleaning and folderNameOf", () => {
  it("cleans mixed slashes, collapses whitespace, caps length at 200, and aligns planned paths with server contextPath", () => {
    expect(folderNameOf(".")).toBeNull();
    expect(folderNameOf("..")).toBeNull();
    expect(folderNameOf("   ")).toBeNull();
    expect(folderNameOf("Halden / Foods\\East")).toBe("Halden - Foods - East");
    expect(folderNameOf("A".repeat(250))?.length).toBe(200);

    const roots = readPick([makeIntake("Submitted/PD.pdf")], []);
    const { files } = planPick(roots, null, {
      companyName: "Halden / Foods\\East",
      fiscalYearLabel: "2025/03/31",
    });
    expect(files).toHaveLength(1);
    expect(files[0]!.path).toBe("Halden - Foods - East/2025 - 03 - 31/Submitted/PD.pdf");
    expect(contextPath(files[0]!.path, files[0]!.context)).toBe(files[0]!.path);
  });

  it("strips the unknown folder's own name when matched by company key across case and diacritics, and keeps from", () => {
    const roots = readPick([makeIntake("cafe nord/Sub/notes.pdf")], []);
    const { files } = planPick(roots, null, {
      companyName: "Café Nord",
      fiscalYearLabel: "2025 - Mar 31",
    });
    expect(files[0]!.path).toBe("Café Nord/2025 - Mar 31/Sub/notes.pdf");
    expect(files[0]!.from).toBe("cafe nord/Sub/notes.pdf");
    expect(files[0]!.context).toEqual({ companyName: "Café Nord", fiscalYearLabel: "2025 - Mar 31" });
  });

  it("keeps paths untouched with no context when planPick gets no answer for an unknown folder, which the page never offers", () => {
    const roots = readPick([makeIntake("Financial Info/budget.pdf")], []);
    const { files } = planPick(roots, null, null);
    expect(files[0]!.path).toBe("Financial Info/budget.pdf");
    expect(files[0]!.context).toBeUndefined();
    // Sent like this, the server would take "Financial Info" as the company: no "Sort them later" for it (GR-5).
    expect(offersSortLater(roots)).toBe(false);
  });
});

// --- 3. walkFolderHandle and planWalkSkips ---

describe("walkFolderHandle and planWalkSkips for unreadable folders and files", () => {
  it("reports an unreadable subfolder (even after yielding one good file) and an unreadable file without dropping good files", async () => {
    const root = makeFolder("Halden Foods", [
      makeFolder("2025 - Mar 31", [makeFileEntry("Good.pdf"), makeUnreadableFileEntry("Locked.pdf")]),
      makeFolder("2024 - Mar 31", [makeFileEntry("Partial.pdf")], { throwAfter: 1 }),
    ]);
    const skips: SkipEntry[] = [];
    const found: number[] = [];
    const files = await walkFolderHandle(root, (count) => found.push(count), (skip) => skips.push(skip));

    expect(files.map((f) => f.path)).toEqual([
      "Halden Foods/2025 - Mar 31/Good.pdf",
      "Halden Foods/2024 - Mar 31/Partial.pdf",
    ]);
    expect(skips).toEqual([
      { path: "Halden Foods/2025 - Mar 31/Locked.pdf", reason: "unreadable", detail: UNREADABLE_WALK_FILE_DETAIL },
      { path: "Halden Foods/2024 - Mar 31", reason: "unreadable", detail: UNREADABLE_FOLDER_DETAIL },
    ]);
    expect(found[found.length - 1]).toBe(2);
  });

  it("ignores locked Office lock files and system junk during walkFolderHandle instead of reporting them as unreadable", async () => {
    const root = makeFolder("Halden Foods", [
      makeFileEntry("PD.pdf"),
      makeUnreadableFileEntry("~$PD.docx"),
      makeUnreadableFileEntry("Thumbs.db"),
      makeUnreadableFileEntry("desktop.ini"),
      makeFolder("__MACOSX", [], { throwAfter: 0 }),
    ]);
    const skips: SkipEntry[] = [];
    const files = await walkFolderHandle(root, undefined, (skip) => skips.push(skip));

    expect(files.map((f) => f.path)).toEqual(["Halden Foods/PD.pdf"]);
    expect(skips).toEqual([]);
  });

  it("keeps walk skips for an unreadable company folder (and loose unreadable file) under a container when every listed company is ticked", () => {
    const roots = readPick([makeIntake("Applications/Halden Foods/2025 - Mar 31/PD.pdf")], []);
    expect(roots[0]!.kind).toBe("container");
    expect(roots[0]!.companies).toEqual(["Halden Foods"]);

    const checklist = new Map([["Applications", new Set(["Halden Foods"])]]);
    const walkSkips: SkipEntry[] = [
      { path: "Applications/Cedarline Systems", reason: "unreadable", detail: UNREADABLE_FOLDER_DETAIL },
      { path: "Applications/Broken.pdf", reason: "unreadable", detail: UNREADABLE_WALK_FILE_DETAIL },
    ];

    expect(planWalkSkips(roots, checklist, walkSkips)).toEqual([
      { path: "Cedarline Systems", reason: "unreadable", detail: UNREADABLE_FOLDER_DETAIL },
      { path: "Broken.pdf", reason: "unreadable", detail: UNREADABLE_WALK_FILE_DETAIL },
    ]);
  });

  it("drops walk skips under an unticked company when the offered folders are not known (a kept run read again with no files)", () => {
    // Resume where nothing could be opened: the roots come from the kept plan, which has no folder list.
    const roots = [{ name: "Applications", kind: "container" as const, files: [] }];
    const checklist = new Map([["Applications", new Set(["Halden Foods"])]]);
    const walkSkips: SkipEntry[] = [
      { path: "Applications/Halden Foods/PD.pdf", reason: "unreadable", detail: UNREADABLE_WALK_FILE_DETAIL },
      { path: "Applications/Cedarline Systems/PD.pdf", reason: "unreadable", detail: UNREADABLE_WALK_FILE_DETAIL },
    ];
    expect(planWalkSkips(roots, checklist, walkSkips)).toEqual([
      { path: "Halden Foods/PD.pdf", reason: "unreadable", detail: UNREADABLE_WALK_FILE_DETAIL },
    ]);
  });

  it("drops walk skips inside a company folder that was offered in the checklist and explicitly left unticked", () => {
    const roots = readPick(
      [
        makeIntake("Applications/Halden Foods/2025 - Mar 31/PD.pdf"),
        makeIntake("Applications/Cedarline Systems/2025 - Mar 31/PD.pdf"),
      ],
      []
    );
    const checklist = new Map([["Applications", new Set(["Halden Foods"])]]);
    const walkSkips: SkipEntry[] = [
      { path: "Applications/Halden Foods/2025 - Mar 31/Locked.pdf", reason: "unreadable", detail: UNREADABLE_WALK_FILE_DETAIL },
      { path: "Applications/Cedarline Systems/2025 - Mar 31/Locked.pdf", reason: "unreadable", detail: UNREADABLE_WALK_FILE_DETAIL },
      { path: "Applications", reason: "unreadable", detail: UNREADABLE_FOLDER_DETAIL },
    ];

    expect(planWalkSkips(roots, checklist, walkSkips)).toEqual([
      { path: "Halden Foods/2025 - Mar 31/Locked.pdf", reason: "unreadable", detail: UNREADABLE_WALK_FILE_DETAIL },
      { path: "Applications", reason: "unreadable", detail: UNREADABLE_FOLDER_DETAIL },
    ]);
  });
});

// --- 4. Upload engine fixes and interactions ---

describe("upload engine: skips per group, stage retry, same-bytes dedup, retry and resume", () => {
  it("appends skips per group flush and still surfaces skips found so far if a later group aborts", async () => {
    const uploads = new ImportUploads();
    const total = CHECK_GROUP + 3;
    const files = Array.from({ length: total }, (_, i) => makePlanned(`Halden Foods/f${i}.pdf`, `body-${i}`));
    const snapshots: number[] = [];
    let hashCount = 0;

    const { deps } = makeDeps({
      filesHere: async (batch) => batch.map((f) => ({ path: f.path, state: "in_deleted" as const })),
      recordSkips: async () => {
        snapshots.push(uploads.skips.length);
      },
      hash: async () => {
        hashCount += 1;
        if (hashCount === total) throw new Error("Simulated unexpected hash abort");
        return String(hashCount).padStart(64, "0");
      },
    });

    const errors: unknown[] = [];
    uploads.connect(deps);
    await uploads.add({ files }, { onError: (err) => errors.push(err) });

    // Group 1 flushed all 25 skips in one batch before group 2 threw on the last file.
    expect(snapshots[0]).toBe(CHECK_GROUP);
    expect(uploads.skips).toHaveLength(CHECK_GROUP);
    expect(errors).toHaveLength(1);
  });

  it("retries staging one file per call after a group throw, isolating only the bad file and hiding raw CONVEX errors", async () => {
    const uploads = new ImportUploads();
    const files = Array.from({ length: 5 }, (_, i) => makePlanned(`Halden Foods/f${i}.pdf`, `body-${i}`));
    const stageSizes: number[] = [];

    const { deps } = makeDeps({
      stage: async ({ files: group }) => {
        stageSizes.push(group.length);
        if (group.some((f) => f.path === "Halden Foods/f2.pdf")) {
          throw new Error("[CONVEX M(ingestion:stageImportFiles)] Server Error");
        }
        return group.map((f): StageRow => ({ path: f.path, outcome: "staged" }));
      },
    });

    uploads.connect(deps);
    await uploads.add({ files });

    // First worker triggers a 1-file stage; the next group of 4 throws and retries one file per call.
    expect(stageSizes.some((size) => size > 1)).toBe(true);
    expect(stageSizes.slice(-4)).toEqual([1, 1, 1, 1]);
    expect(uploads.sent).toBe(4);
    expect(uploads.failed.map((f) => f.path)).toEqual(["Halden Foods/f2.pdf"]);
    expect(uploads.skips).toEqual([
      { path: "Halden Foods/f2.pdf", size: files[2]!.file.size, reason: "upload_failed" },
    ]);
  });

  it("uploads identical bytes once per check group and falls back to individual uploads in the second pass when the first is refused", async () => {
    const uploads = new ImportUploads();
    const sharedBody = "identical-pdf-bytes";
    const files = [
      makePlanned("Halden Foods/A.pdf", sharedBody),
      makePlanned("Cedarline Systems/B.pdf", sharedBody),
      makePlanned("Northgate Labs/C.pdf", sharedBody),
    ];
    let pass = 0;

    const { deps, fetchCalls, stagedCalls } = makeDeps({
      stage: async ({ files: group }) => {
        pass += 1;
        stagedCalls.push({ batchId: BATCH(1), files: group });
        if (pass === 1) {
          // First file is refused (so its upload is deleted); the two copies without storageId get bytes_missing.
          return [
            { path: "Halden Foods/A.pdf", outcome: "refused", reason: "path_taken" },
            { path: "Cedarline Systems/B.pdf", outcome: "refused", reason: "bytes_missing" },
            { path: "Northgate Labs/C.pdf", outcome: "refused", reason: "bytes_missing" },
          ];
        }
        return group.map((f): StageRow => ({ path: f.path, outcome: "staged" }));
      },
    });

    uploads.connect(deps);
    await uploads.add({ files });

    // Pass 1: 1 upload for A; Pass 2: 2 separate uploads for B and C (no dedup on second pass).
    expect(fetchCalls).toHaveLength(3);
    expect(stagedCalls[0]!.files.map((f) => Boolean(f.storageId))).toEqual([true, false, false]);
    expect(stagedCalls.slice(1).flatMap((c) => c.files.map((f) => Boolean(f.storageId)))).toEqual([true, true]);
    expect(uploads.sent).toBe(2);
    expect(uploads.skips.map((s) => [s.path, s.reason, s.detail])).toEqual([
      ["Halden Foods/A.pdf", "refused", "path_taken"],
    ]);
  });

  it("marks all same-bytes copies upload_failed and keeps them all retryable when the single upload fails", async () => {
    const uploads = new ImportUploads();
    const files = [
      makePlanned("Halden Foods/A.pdf", "same-bytes"),
      makePlanned("Cedarline Systems/B.pdf", "same-bytes"),
    ];
    let uploadTries = 0;

    const { deps } = makeDeps({
      fetch: (async () => {
        uploadTries += 1;
        return new Response(null, { status: 500 });
      }) as typeof fetch,
    });

    uploads.connect(deps);
    await uploads.add({ files });

    // Only A tried to upload (4 tries); B never uploaded on its own, yet both are retryable.
    expect(uploadTries).toBe(4);
    expect(uploads.failed.map((f) => f.path)).toEqual(["Halden Foods/A.pdf", "Cedarline Systems/B.pdf"]);
    expect(uploads.skips.map((s) => [s.path, s.reason])).toEqual([
      ["Halden Foods/A.pdf", "upload_failed"],
      ["Cedarline Systems/B.pdf", "upload_failed"],
    ]);
  });

  it("resets alreadyHere when retry switches to a different or newly started batch, and preserves it when reopening the same batch", async () => {
    const uploads = new ImportUploads();
    let failFirst = true;
    let reopenRefuse = false;

    const { deps } = makeDeps({
      filesHere: async (batch) =>
        batch.map((f): FilesHereRow => ({
          path: f.path,
          state: f.path.endsWith("Here.pdf") ? "here" : "new",
        })),
      fetch: (async () => {
        if (failFirst) return new Response(null, { status: 500 });
        return Response.json({ storageId: STORAGE(1) });
      }) as typeof fetch,
      reopen: async () => {
        if (reopenRefuse) throw makeInvalidInputError();
      },
    });

    uploads.connect(deps);
    await uploads.add({
      files: [makePlanned("Halden Foods/Here.pdf"), makePlanned("Halden Foods/Fail.pdf")],
    });
    expect(uploads.alreadyHere).toBe(1);
    expect(uploads.batchId).toBe(BATCH(1));

    // Retry same batch (reopen succeeds) while still failing: alreadyHere stays 1.
    await uploads.retry();
    expect(uploads.batchId).toBe(BATCH(1));
    expect(uploads.alreadyHere).toBe(1);

    // Retry when reopen is refused with INVALID_INPUT -> new batch starts -> alreadyHere resets to 0.
    failFirst = false;
    reopenRefuse = true;
    await uploads.retry();
    expect(uploads.batchId).toBe(BATCH(2));
    expect(uploads.alreadyHere).toBe(0);
    expect(uploads.sent).toBe(1);
  });

  it("carries on in a new batch on Resume when reopen fails with INVALID_INPUT, and preserves saved run on non-INVALID_INPUT failure", async () => {
    const uploads = new ImportUploads();
    const f1 = makePlanned("Halden Foods/Done.pdf", "one");
    const f2 = makePlanned("Halden Foods/Left.pdf", "two");
    const store = new MemoryRunStore();
    await store.begin(makeRun({ batchId: BATCH(99) }), [
      makeSaved(f1.path, "done", { size: f1.file.size, lastModified: f1.file.lastModified }),
      makeSaved(f2.path, "pending", { size: f2.file.size, lastModified: f2.file.lastModified }),
    ]);

    let reopenError: Error = new Error("Network offline");
    const { deps, stagedCalls } = makeDeps({
      store,
      reopen: async () => {
        throw reopenError;
      },
    });

    const errors: unknown[] = [];
    uploads.connect(deps);
    await vi.waitFor(() => expect(uploads.saved?.left).toBe(1));

    // Non-INVALID_INPUT error stops resume and keeps the saved run resumable.
    await uploads.add({ files: [f1, f2], resume: true }, { onError: (e) => errors.push(e) });
    expect(errors).toHaveLength(1);
    await vi.waitFor(() => expect(uploads.saved?.left).toBe(1));

    // INVALID_INPUT (another admin's batch) starts a fresh batch and sends only Left.pdf.
    reopenError = makeInvalidInputError();
    await uploads.add({ files: [f1, f2], resume: true });
    expect(uploads.batchId).toBe(BATCH(1));
    expect(stagedCalls.flatMap((c) => c.files.map((f) => f.path))).toEqual(["Halden Foods/Left.pdf"]);
    expect(await store.load()).toBeNull();
  });

  it("on Resume lists what the walk could not open, except a file the run already finished", async () => {
    const uploads = new ImportUploads();
    const store = new MemoryRunStore();
    await store.begin(makeRun({ batchId: BATCH(7) }), [
      makeSaved("Halden Foods/Done.pdf", "done"),
      makeSaved("Halden Foods/Left.pdf", "pending"),
    ]);
    const { deps, skipCalls } = makeDeps({ store });
    uploads.connect(deps);
    await vi.waitFor(() => expect(uploads.saved?.left).toBe(1));

    // Both are open in another program now: the walk could not open either.
    await uploads.add({
      files: [],
      skips: [
        { path: "Halden Foods/Done.pdf", reason: "unreadable", detail: UNREADABLE_WALK_FILE_DETAIL },
        { path: "Halden Foods/Left.pdf", reason: "unreadable", detail: UNREADABLE_WALK_FILE_DETAIL },
      ],
      resume: true,
    });

    expect(uploads.skips.map((skip) => skip.path)).toEqual(["Halden Foods/Left.pdf"]);
    expect(skipCalls.flatMap((call) => call.skips.map((skip) => skip.path))).toEqual(["Halden Foods/Left.pdf"]);
    expect(uploads.batchId).toBe(BATCH(7));
  });

  it("keeps a refreshed file resumable in the run store if the tab crashes after retry refreshes its metadata and before flush", async () => {
    const uploads = new ImportUploads();
    const initial = makePlanned("Halden Foods/PD.pdf", "stub", { lastModified: 1_000 });
    const freshBody = "full-downloaded-onedrive-content";
    const handle = makeFolder("Halden Foods", [makeFileEntry("PD.pdf", freshBody, 2_000)]);

    let failUpload = true;
    let stopMidRetry = false;
    const store = new MemoryRunStore();
    let storeSnapshotMidRetry: { run: SavedRun; files: SavedFile[] } | null = null;

    const { deps } = makeDeps({
      store,
      fetch: (async () => {
        if (stopMidRetry) {
          // Simulate tab closing mid-upload before flush() runs.
          storeSnapshotMidRetry = await store.load();
          throw new Error("Tab closed");
        }
        if (failUpload) return new Response(null, { status: 500 });
        return Response.json({ storageId: STORAGE(1) });
      }) as typeof fetch,
    });

    uploads.connect(deps);
    await uploads.add({ files: [initial], handle, folderName: "Halden Foods" });
    expect(uploads.failed).toHaveLength(1);

    failUpload = false;
    stopMidRetry = true;
    await uploads.retry();

    // At the moment upload was in flight, the store must still have 1 file left to do.
    expect(storeSnapshotMidRetry).not.toBeNull();
    expect(storeSnapshotMidRetry!.files.filter(stillToDo)).toHaveLength(1);
  });

  it("drops a late #loadSaved() that started before retry() finished and cleared the kept run", async () => {
    const uploads = new ImportUploads();
    const f1 = makePlanned("Halden Foods/PD.pdf", "body");
    const backing = new MemoryRunStore();
    let releaseSlowLoad: ((value: { run: SavedRun; files: SavedFile[] } | null) => void) | null = null;
    let holdNextLoad = false;

    const store: RunStore = {
      load: async () => {
        const snapshot = await backing.load();
        if (holdNextLoad) {
          holdNextLoad = false;
          return new Promise((resolve) => {
            releaseSlowLoad = () => resolve(snapshot);
          });
        }
        return snapshot;
      },
      begin: (run, files) => backing.begin(run, files),
      update: (run, files) => backing.update(run, files),
      clear: () => backing.clear(),
    };

    let failFirst = true;
    const { deps } = makeDeps({
      store,
      fetch: (async () => {
        if (failFirst) return new Response(null, { status: 500 });
        return Response.json({ storageId: STORAGE(1) });
      }) as typeof fetch,
    });

    uploads.connect(deps);
    await uploads.add({ files: [f1], folderName: "Halden Foods" });
    expect(uploads.failed).toHaveLength(1);

    // Admin navigates back to Import: connect() starts a slow #loadSaved() snapshot before retry().
    holdNextLoad = true;
    uploads.connect(deps);
    await vi.waitFor(() => expect(releaseSlowLoad).not.toBeNull());

    // Admin clicks Try again; retry succeeds and clears the store.
    failFirst = false;
    await uploads.retry();
    expect(uploads.failed).toHaveLength(0);
    expect(await backing.load()).toBeNull();

    // The slow #loadSaved() from before retry() now finishes with the stale snapshot.
    releaseSlowLoad!(null);
    await Promise.resolve();
    await Promise.resolve();

    expect(uploads.saved).toBeNull();
  });
});

// --- 5. originalUpload.ts abort handling ---

describe("originalUpload.ts: abort during retry waits and URL acquisition", () => {
  it("stops immediately when AbortSignal aborts during the retry sleep", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    let attempts = 0;

    const promise = uploadBytes({
      body: new Blob(["abc"]),
      nextUrl: async () => "https://upload.test/1",
      fetch: (async () => {
        attempts += 1;
        return new Response(null, { status: 503 });
      }) as typeof fetch,
      signal: controller.signal,
      random: () => 0,
    });

    // Wait for first failed fetch so uploadBytes enters the 1,000 ms retry sleep.
    await vi.waitFor(() => expect(attempts).toBe(1));
    controller.abort(new Error("User stopped"));

    await expect(promise).rejects.toThrow("User stopped");
    expect(attempts).toBe(1);
  });

  it("stops immediately when AbortSignal aborts while nextUrl is still pending", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    let urlRequested = false;

    const promise = uploadBytes({
      body: new Blob(["abc"]),
      nextUrl: () => {
        urlRequested = true;
        return new Promise<string>(() => {});
      },
      fetch: (async () => Response.json({ storageId: STORAGE(1) })) as typeof fetch,
      signal: controller.signal,
    });

    await vi.waitFor(() => expect(urlRequested).toBe(true));
    controller.abort(new Error("Canceled while waiting for URL"));

    // Race against a microtask tick: must reject immediately without advancing the 30 s timeout.
    const settled = await Promise.race([
      promise.then(
        () => "resolved",
        (err: unknown) => (err instanceof Error ? err.message : String(err))
      ),
      new Promise<string>((resolve) => queueMicrotask(() => queueMicrotask(() => resolve("still-pending")))),
    ]);
    expect(settled).toBe("Canceled while waiting for URL");
  });
});

// --- 6. Run store: fileKey, v2 upgrade, blocked and closed connections ---

function createFakeIdb(opts: {
  initialStores?: Record<string, Map<string, unknown>>;
  onOpen?: (req: Record<string, unknown>, db: Record<string, unknown>, call: number) => void;
} = {}) {
  const stores = new Map<string, Map<string, unknown>>();
  for (const [name, data] of Object.entries(opts.initialStores ?? {})) {
    stores.set(name, new Map(data));
  }
  let openCalls = 0;
  let closeCalls = 0;
  const openDbs: Array<Record<string, unknown>> = [];

  function fireReq<T>(req: Record<string, unknown>, value: T) {
    queueMicrotask(() => {
      req.result = value;
      (req.onsuccess as (() => void) | undefined)?.();
    });
  }

  function makeDb() {
    let closed = false;
    const db: Record<string, unknown> = {
      get objectStoreNames() {
        return {
          contains: (name: string) => stores.has(name),
        };
      },
      createObjectStore: (name: string) => {
        if (!stores.has(name)) stores.set(name, new Map());
        return {};
      },
      deleteObjectStore: (name: string) => {
        stores.delete(name);
      },
      close: () => {
        if (!closed) {
          closed = true;
          closeCalls += 1;
        }
      },
      transaction: (names: string[], _mode?: string) => {
        if (closed) throw new DOMException("Database is closing", "InvalidStateError");
        for (const name of names) {
          if (!stores.has(name)) throw new DOMException(`Missing store ${name}`, "NotFoundError");
        }
        const tx: Record<string, unknown> = {
          objectStore: (name: string) => {
            const map = stores.get(name)!;
            return {
              get: (key: string) => {
                const req: Record<string, unknown> = {};
                fireReq(req, map.get(key));
                return req;
              },
              getAll: () => {
                const req: Record<string, unknown> = {};
                fireReq(req, [...map.values()]);
                return req;
              },
              put: (value: unknown, key: string) => {
                map.set(key, value);
                return {};
              },
              clear: () => {
                map.clear();
                return {};
              },
            };
          },
          abort: () => {
            queueMicrotask(() => (tx.onabort as (() => void) | undefined)?.());
          },
        };
        queueMicrotask(() => (tx.oncomplete as (() => void) | undefined)?.());
        return tx;
      },
    };
    openDbs.push(db);
    return db;
  }

  const factory = {
    open: (_name: string, _version?: number) => {
      openCalls += 1;
      const call = openCalls;
      const req: Record<string, unknown> = {};
      const db = makeDb();
      if (opts.onOpen) {
        opts.onOpen(req, db, call);
      } else {
        queueMicrotask(() => {
          req.result = db;
          if (!stores.has("runFiles")) {
            req.transaction = {
              objectStore: (name: string) => ({
                clear: () => stores.get(name)?.clear(),
              }),
            };
            (req.onupgradeneeded as (() => void) | undefined)?.();
          }
          (req.onsuccess as (() => void) | undefined)?.();
        });
      }
      return req;
    },
  };

  return {
    factory,
    stores,
    get openCalls() {
      return openCalls;
    },
    get closeCalls() {
      return closeCalls;
    },
    openDbs,
  };
}

describe("run store: fileKey, version 2 upgrade, failed/blocked open and close", () => {
  it("keys MemoryRunStore by path, size and lastModified so two distinct files at one path never clobber each other", async () => {
    const store = new MemoryRunStore();
    const a = makeSaved("Halden Foods/PD.pdf", "pending", { size: 100, lastModified: 1_000 });
    const b = makeSaved("Halden Foods/PD.pdf", "pending", { size: 200, lastModified: 2_000 });
    await store.begin(makeRun(), [a, b]);
    await store.update({ updatedAt: 2 }, [{ ...a, state: "done" }]);

    const loaded = await store.load();
    expect(loaded!.files).toHaveLength(2);
    expect(loaded!.files.filter(stillToDo)).toEqual([b]);
    expect(doneKeys(loaded!.files).has(fileKey(a))).toBe(true);
    expect(doneKeys(loaded!.files).has(fileKey(b))).toBe(false);
  });

  it("upgrades a version 1 IndexedDB store by dropping legacy files, clearing runs, and creating runFiles", async () => {
    const fake = createFakeIdb({
      initialStores: {
        runs: new Map([["current", makeRun()]]),
        files: new Map([["Halden Foods/old.pdf", makeSaved("Halden Foods/old.pdf", "pending")]]),
      },
    });
    vi.stubGlobal("indexedDB", fake.factory);

    const store = new IndexedDbRunStore();
    expect(await store.load()).toBeNull();
    expect(fake.stores.has("files")).toBe(false);
    expect(fake.stores.has("runFiles")).toBe(true);
    expect(fake.stores.get("runs")!.size).toBe(0);
  });

  it("closes a leaked IDBDatabase connection if onsuccess fires after onblocked already rejected #open()", async () => {
    let fireLateSuccess: (() => void) | null = null;
    const fake = createFakeIdb({
      onOpen: (req, db, call) => {
        if (call === 1) {
          queueMicrotask(() => {
            (req.onblocked as (() => void) | undefined)?.();
          });
          fireLateSuccess = () => {
            req.result = db;
            (req.onsuccess as (() => void) | undefined)?.();
          };
        } else {
          queueMicrotask(() => {
            req.result = db;
            (req.onsuccess as (() => void) | undefined)?.();
          });
        }
      },
    });
    vi.stubGlobal("indexedDB", fake.factory);

    const store = new IndexedDbRunStore();
    expect(await store.load()).toBeNull();

    // The blocking tab later closes, so the browser completes the original IDBOpenDBRequest.
    fireLateSuccess!();
    await Promise.resolve();

    expect(fake.closeCalls).toBe(1);
  });

  it("reopens IndexedDbRunStore after the browser unexpectedly closes the database (db.onclose)", async () => {
    const fake = createFakeIdb();
    vi.stubGlobal("indexedDB", fake.factory);

    const store = new IndexedDbRunStore();
    await store.begin(makeRun(), [makeSaved("Halden Foods/PD.pdf", "pending")]);
    expect(fake.openCalls).toBe(1);

    // Simulate the browser closing the database connection unexpectedly (e.g. storage eviction).
    const firstDb = fake.openDbs[0]!;
    (firstDb.close as () => void)();
    (firstDb.onclose as (() => void) | undefined)?.();

    const loaded = await store.load();
    expect(fake.openCalls).toBe(2);
    expect(loaded).not.toBeNull();
    expect(loaded!.files).toHaveLength(1);
  });
});
