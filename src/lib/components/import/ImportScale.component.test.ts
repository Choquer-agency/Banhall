import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-svelte";
import { page, userEvent } from "vitest/browser";
import ImportPage from "./ImportPage.svelte";
import { ImportUploads, importUploads, type UploadDeps } from "./importUploads.svelte";
import { fileKey, MemoryRunStore } from "./importRunStore";
import type { FilesHereRow, StageFile, StageRow } from "./importContract";
import type { PlannedFile } from "./importPick";
import {
  __clientQueryCalls,
  __mutationCalls,
  __resetConvexStub,
  __setMutationHandler,
  __setPaginatedRows,
  __setQueryData,
} from "$lib/test/convex-svelte-stub.svelte";
import { __resetAuthState } from "$lib/test/convex-auth-stub";
import { __resetPage, __setPageUrl } from "$lib/test/app-state-stub.svelte";
import { __resetNavigation } from "$lib/test/app-navigation-stub";
import { viewAs } from "$lib/shell/viewAs.svelte";

/**
 * Import at real scale (2026-12-10): the sender reads each file once just
 * before it is sent, follows the server's answer for each file (here, in
 * Deleted, bytes known, new), lists every file not taken in with its reason,
 * and carries on a kept run without reading what it already finished; the
 * page asks which company a folder below company level is from, and which
 * company folders of an Applications folder go in. Made-up names only.
 */
const one = (selector: string) => document.querySelector<HTMLElement>(selector);
const all = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)];

function planned(path: string, body = path, lastModified = 1_700_000_000_000): PlannedFile {
  return { path, file: new File([body], path.split("/").pop()!, { type: "application/pdf", lastModified }) };
}

/** A sender with every server call answered here. */
function sender(answer: { here?: (file: { path: string }) => FilesHereRow["state"]; stage?: (file: StageFile) => StageRow; failUpload?: (body: string) => boolean } = {}) {
  const calls = { filesHere: [] as Array<Array<{ path: string; hash: string; size: number }>>, stage: [] as StageFile[][], skips: [] as unknown[], uploads: [] as string[], finish: [] as unknown[], reads: [] as string[] };
  let urls = 0;
  let stored = 0;
  const store = new MemoryRunStore();
  const deps: UploadDeps = {
    filesHere: async (files) => {
      calls.filesHere.push(files);
      return files.map((file) => ({ path: file.path, state: answer.here?.(file) ?? "new", ...(answer.here?.(file) === "in_deleted" ? { itemId: "item-1" as never } : {}) }));
    },
    startBatch: async () => "batch-1" as never,
    uploadUrls: async (count) => Array.from({ length: count }, () => `https://upload.test/${++urls}`),
    stage: async ({ files }) => {
      calls.stage.push(files);
      return files.map((file) => answer.stage?.(file) ?? { path: file.path, outcome: "staged" });
    },
    recordSkips: async ({ skips }) => {
      calls.skips.push(...skips);
      return { recorded: skips.length };
    },
    finish: async (args) => {
      calls.finish.push(args);
      return null;
    },
    reopen: async () => null,
    fetch: (async (_url: string, init: RequestInit) => {
      const body = await (init.body as Blob).text();
      calls.uploads.push(body);
      if (answer.failUpload?.(body)) throw new TypeError("Failed to fetch");
      return Response.json({ storageId: `storage-${++stored}` });
    }) as unknown as typeof fetch,
    hash: async (bytes) => {
      const text = new TextDecoder().decode(bytes);
      calls.reads.push(text);
      return text.padEnd(64, "0").slice(0, 64);
    },
    store,
    sleep: async () => {},
  };
  const uploads = new ImportUploads();
  uploads.connect(deps);
  return { uploads, calls, store, deps };
}

describe("the sender at scale", () => {
  it("follows the server's answer per file: here skipped, in Deleted listed, bytes known staged without an upload, new sent", async () => {
    const states: Record<string, FilesHereRow["state"]> = {
      "Halden Foods/a.pdf": "here",
      "Halden Foods/b.pdf": "in_deleted",
      "Halden Foods/c.pdf": "bytes_known",
      "Halden Foods/d.pdf": "new",
    };
    const { uploads, calls } = sender({ here: (file) => states[file.path]! });
    await uploads.add({ files: Object.keys(states).map((path) => planned(path)) });
    expect(calls.uploads).toEqual(["Halden Foods/d.pdf"]);
    const staged = calls.stage.flat();
    expect(staged.map((file) => [file.path, file.storageId ?? null])).toEqual([
      ["Halden Foods/c.pdf", null],
      ["Halden Foods/d.pdf", "storage-1"],
    ]);
    expect(staged[0]).toMatchObject({ name: "c.pdf", size: 18, hash: expect.stringMatching(/^Halden Foods\/c\.pdf0+$/) });
    expect(uploads.alreadyHere).toBe(1);
    expect(uploads.skips).toEqual([{ path: "Halden Foods/b.pdf", size: 18, reason: "in_deleted", itemId: "item-1" }]);
    expect(calls.skips).toEqual([{ path: "Halden Foods/b.pdf", size: 18, reason: "in_deleted" }]);
    expect(calls.finish).toEqual([{ batchId: "batch-1", failed: 0 }]);
  });

  it("lists a refused file with the server's reason, and a file it could not send or read, for Try again", async () => {
    const { uploads, calls } = sender({
      stage: (file) => (file.path.endsWith("refused.pdf") ? { path: file.path, outcome: "refused", reason: "hash_mismatch" } : { path: file.path, outcome: "staged" }),
      failUpload: (body) => body.includes("offline"),
    });
    const unreadable = planned("Cedarline Systems/locked.pdf");
    Object.defineProperty(unreadable.file, "arrayBuffer", { value: () => Promise.reject(new DOMException("The file could not be read", "NotReadableError")) });
    const error = vi.spyOn(console, "error");
    await uploads.add({ files: [planned("Cedarline Systems/refused.pdf"), planned("Cedarline Systems/offline.pdf"), unreadable, planned("Cedarline Systems/fine.pdf")] });
    expect(uploads.skips.map((skip) => [skip.path, skip.reason, skip.detail ?? null]).sort((a, b) => String(a[0]).localeCompare(String(b[0])))).toEqual([
      ["Cedarline Systems/locked.pdf", "unreadable", null],
      ["Cedarline Systems/offline.pdf", "upload_failed", "The connection dropped while sending the file."],
      ["Cedarline Systems/refused.pdf", "refused", "hash_mismatch"],
    ]);
    // Four tries for the file whose upload failed, each with the bytes read once.
    expect(calls.uploads.filter((body) => body.includes("offline"))).toHaveLength(4);
    expect(calls.reads.filter((text) => text.includes("offline"))).toHaveLength(1);
    expect(uploads.failed.map((file) => file.path).sort()).toEqual(["Cedarline Systems/locked.pdf", "Cedarline Systems/offline.pdf", "Cedarline Systems/refused.pdf"]);
    expect(calls.finish).toEqual([{ batchId: "batch-1", failed: 3 }]);
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it("reads a file only just before its group is sent, never every file up front", async () => {
    const { uploads, calls } = sender();
    const files = Array.from({ length: 60 }, (_, index) => planned(`Northgate Labs/2025 - Jun 30/file ${index}.pdf`));
    let readsAtFirstQuestion = -1;
    const original = calls.filesHere.push.bind(calls.filesHere);
    calls.filesHere.push = (...items) => {
      if (readsAtFirstQuestion < 0) readsAtFirstQuestion = calls.reads.length;
      return original(...items);
    };
    await uploads.add({ files });
    // The first question came after one group of 25 was read, not after all 60.
    expect(readsAtFirstQuestion).toBe(25);
    expect(calls.filesHere.map((group) => group.length)).toEqual([25, 25, 10]);
    expect(calls.stage.every((group) => group.length <= 25)).toBe(true);
    expect(calls.stage.flat()).toHaveLength(60);
  });

  it("keeps the run, and carries it on without reading the files it finished", async () => {
    const { uploads, calls, store, deps } = sender({ failUpload: (body) => body.includes("b.pdf") });
    const files = [planned("Halden Foods/a.pdf"), planned("Halden Foods/b.pdf"), planned("Halden Foods/c.pdf")];
    await uploads.add({ files, folderName: "Halden Foods", plan: { roots: [{ name: "Halden Foods", kind: "company" }] } });
    const kept = await store.load();
    expect(kept?.run).toMatchObject({ batchId: "batch-1", folderName: "Halden Foods" });
    expect(kept?.files.map((file) => [file.path, file.state, file.reason ?? null])).toEqual([
      ["Halden Foods/a.pdf", "done", null],
      ["Halden Foods/b.pdf", "skipped", "upload_failed"],
      ["Halden Foods/c.pdf", "done", null],
    ]);
    // A new tab: the kept run is offered, with one file left.
    const later = new ImportUploads();
    const reads: string[] = [];
    const reopened: unknown[] = [];
    later.connect({
      ...deps,
      store,
      fetch: (async () => Response.json({ storageId: "storage-r" })) as unknown as typeof fetch,
      reopen: async (args) => void reopened.push(args),
      hash: async (bytes) => {
        const text = new TextDecoder().decode(bytes);
        reads.push(text);
        return text.padEnd(64, "0").slice(0, 64);
      },
    });
    await expect.poll(() => later.saved?.left).toBe(1);
    expect(later.saved?.folderName).toBe("Halden Foods");
    // The same folder again: only b.pdf is read and sent, into the same batch.
    await later.add({ files, resume: true });
    expect(reads).toEqual(["Halden Foods/b.pdf"]);
    expect(reopened).toEqual([{ batchId: "batch-1" }]);
    expect(calls.stage.flat().at(-1)).toMatchObject({ path: "Halden Foods/b.pdf", storageId: "storage-r" });
    // Finished: nothing left to carry on.
    expect(await store.load()).toBeNull();
    expect(fileKey({ path: "Halden Foods/b.pdf", size: 18, lastModified: 1_700_000_000_000 })).toContain("Halden Foods/b.pdf");
  });
});

// ─── The page: what a pick is ───────────────────────────────────────────────

const totals = { files: 0, companies: 0, needsCheck: 0, ready: 0, beingRead: 0, newFiles: 0, complete: true };

function answerSends() {
  let urls = 0;
  let stored = 0;
  __setMutationHandler("ingestion:generateImportUploadUrls", (args) => Array.from({ length: (args as { count: number }).count }, () => `https://upload.test/${++urls}`));
  __setMutationHandler("ingestion:startImportBatch", () => "batch-1");
  __setMutationHandler("ingestion:recordImportSkips", () => ({ recorded: 1 }));
  __setMutationHandler("ingestion:stageImportFiles", (args) => (args as { files: Array<{ path: string }> }).files.map((file) => ({ path: file.path, outcome: "staged" })));
  __setMutationHandler("ingestion:finishImportBatch", () => null);
  const realFetch = globalThis.fetch.bind(globalThis);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith("https://upload.test/")) return realFetch(input, init);
    return Response.json({ storageId: `storage-${++stored}` });
  });
}

function pickFolder(paths: string[]) {
  const input = one("[data-import-folder-input]") as HTMLInputElement;
  const transfer = new DataTransfer();
  for (const path of paths) {
    const picked = new File([path], path.split("/").pop()!, { type: "application/pdf" });
    Object.defineProperty(picked, "webkitRelativePath", { value: path });
    transfer.items.add(picked);
  }
  Object.defineProperty(input, "files", { value: transfer.files, configurable: true });
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

const staged = () => __mutationCalls("ingestion:stageImportFiles").flatMap((call) => (call as { files: StageFile[] }).files);

beforeEach(async () => {
  localStorage.clear();
  sessionStorage.clear();
  viewAs.clear();
  __resetPage();
  __resetNavigation();
  __resetConvexStub();
  __resetAuthState();
  importUploads.reset();
  __setPageUrl("/admin/import");
  __setQueryData("myWork:getViewConfig", { killSwitch: false, ready: true });
  __setQueryData("users:getCurrentUser", { _id: "a", role: "admin", firstName: "Jordan", lastName: "Ellis" });
  __setQueryData("ingestion:sheetTotals", totals);
  __setPaginatedRows("ingestion:sheetCompanies", []);
  __setQueryData("ingestion:importActivity", []);
  __setQueryData("ingestion:importFilesHere", []);
  __setQueryData("ingestion:searchCanonicalClients", [
    { companyKey: "halden foods", displayName: "Halden Foods" },
    { companyKey: "cedarline systems", displayName: "Cedarline Systems" },
  ]);
  await page.viewport(1440, 900);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("a pick below company level", () => {
  it("asks which company a fiscal year folder is from, guessing it from the PD names, and sends it as context", async () => {
    answerSends();
    await render(ImportPage);
    await expect.poll(() => one("[data-import-page]")).not.toBeNull();
    pickFolder([
      "2026 - Jul 31/Submitted/02 HaldenFoods 2026-07-31 T1.SO Proofing.pdf",
      "2026 - Jul 31/WIP/Invoice.pdf",
    ]);
    await expect.element(page.getByRole("heading", { name: "Which company is this folder from?" })).toBeVisible();
    // The guess matched the company that exists; no year is asked (the folder gives it).
    await expect.poll(() => (one('[data-testid="import-pick-dialog"] input[aria-label="Company"]') as HTMLInputElement | null)?.value).toBe("Halden Foods");
    expect(one("[data-import-pick-year]")).toBeNull();
    await userEvent.click(page.getByRole("button", { name: "Add the files" }));
    await expect.poll(() => __mutationCalls("ingestion:finishImportBatch")).toHaveLength(1);
    expect(staged().map((file) => [file.path, file.context])).toEqual([
      ["Halden Foods/2026 - Jul 31/Submitted/02 HaldenFoods 2026-07-31 T1.SO Proofing.pdf", { companyName: "Halden Foods", fiscalYearLabel: "2026 - Jul 31" }],
      ["Halden Foods/2026 - Jul 31/WIP/Invoice.pdf", { companyName: "Halden Foods", fiscalYearLabel: "2026 - Jul 31" }],
    ]);
    expect(__clientQueryCalls("ingestion:importFilesHere")).toHaveLength(1);
  });

  it("lets the admin tick which company folders of an Applications folder go in, and lists the rest as not taken in", async () => {
    answerSends();
    await render(ImportPage);
    await expect.poll(() => one("[data-import-page]")).not.toBeNull();
    pickFolder([
      "Applications/Halden Foods/2025 - Mar 31/Submitted/PD.pdf",
      "Applications/Northgate Labs/2025 - Jun 30/Submitted/PD.pdf",
      "Applications/Client template/2025 - Mar 31/Template.pdf",
    ]);
    await expect.element(page.getByRole("heading", { name: "Which company folders should go in?" })).toBeVisible();
    // The template starts unticked.
    const box = (name: string) => one(`[data-import-pick-company-folder="${name}"]`)!;
    expect(box("Client template").getAttribute("data-state")).toBe("unchecked");
    expect(box("Halden Foods").getAttribute("data-state")).toBe("checked");
    await userEvent.click(box("Northgate Labs"));
    await userEvent.click(page.getByRole("button", { name: "Add the files" }));
    await expect.poll(() => __mutationCalls("ingestion:finishImportBatch")).toHaveLength(1);
    expect(staged().map((file) => file.path)).toEqual(["Halden Foods/2025 - Mar 31/Submitted/PD.pdf"]);
    const skips = __mutationCalls("ingestion:recordImportSkips").flatMap((call) => (call as { skips: Array<{ path: string; reason: string }> }).skips);
    expect(skips.map((skip) => [skip.path, skip.reason]).sort()).toEqual([
      ["Applications/Client template/2025 - Mar 31/Template.pdf", "excluded_folder"],
      ["Applications/Northgate Labs/2025 - Jun 30/Submitted/PD.pdf", "excluded_folder"],
    ]);
    // The server's view of the batch, as the status line reads it.
    __setQueryData("ingestion:importActivity", [
      { _id: "batch-1", source: "page", mine: true, addedByName: "Jordan Ellis", startedAt: Date.now(), lastFileAt: Date.now(), toSend: 1, sendingDone: true, added: 1, alreadyHere: 0, failed: 0, read: 0, couldNotRead: 0 },
    ]);
    await expect.poll(() => one("[data-import-status-text]")?.textContent).toBe("1 file added. 0 read so far. 2 files not taken in.");
    await userEvent.click(page.getByRole("button", { name: "See which" }));
    await expect.poll(() => all("[data-import-skip]").length).toBe(2);
  });
});

describe("the file view", () => {
  it("says a file that could not be loaded in the panel", async () => {
    const { default: ImportFilePanel } = await import("./ImportFilePanel.svelte");
    const { __setQueryError } = await import("$lib/test/convex-svelte-stub.svelte");
    __setQueryError("ingestion:sheetFile", new Error("Server error"));
    await render(ImportFilePanel, { id: "f1" as never, fileIds: ["f1" as never], onSelectFile: () => {}, onRemoved: () => {}, onClose: () => {} });
    await expect.poll(() => one("[data-import-file-panel-error]")?.textContent?.trim()).toBe("This file could not be loaded. Close it and open it again.");
  });
});
