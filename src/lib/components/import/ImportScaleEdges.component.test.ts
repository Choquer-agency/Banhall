import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-svelte";
import { page, userEvent } from "vitest/browser";
import type { ConvexClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import ToastHarness from "$lib/test/ToastHarness.svelte";
import ImportPage from "./ImportPage.svelte";
import ImportFilePanel from "./ImportFilePanel.svelte";
import ImportPickDialog from "./ImportPickDialog.svelte";
import ImportSkipsDialog from "./ImportSkipsDialog.svelte";
import ImportStatusLine from "./ImportStatusLine.svelte";
import ImportHistory from "./ImportHistory.svelte";
import { ADD_AGAIN_DETAIL, importUploads } from "./importUploads.svelte";
import { MemoryRunStore } from "./importRunStore";
import { REFUSAL_TEXT, type SkipEntry } from "./importSkips";
import { UNREADABLE_REASON } from "$lib/uploads/originalUpload";
import type { ImportSkipReason, StageFile } from "./importContract";
import type { FileEntryHandle, FolderHandle, PickRoot, PlannedFile } from "./importPick";
import { ABANDONED_MS } from "./importIntake";
import { installQueryKeepAlive, shouldHoldQuery } from "$lib/convex/queryKeepAlive";
import { renderPdfPages } from "$lib/components/companies/files/previewRenderers";
import { textPdf } from "../../../../convex/ai/testFiles.fixture";
import {
  __activeQueryCount,
  __clientQueryCalls,
  __loadMoreCalls,
  __mutationCalls,
  __resetConvexStub,
  __setMutationError,
  __setMutationHandler,
  __setPaginatedRows,
  __setPaginatedRowsForArgs,
  __setQueryData,
  __setQueryDataForArgs,
  __setQueryError,
} from "$lib/test/convex-svelte-stub.svelte";
import { __resetAuthState } from "$lib/test/convex-auth-stub";
import { __resetPage, __setPageUrl } from "$lib/test/app-state-stub.svelte";
import { __resetNavigation } from "$lib/test/app-navigation-stub";
import { viewAs } from "$lib/shell/viewAs.svelte";

/**
 * Adversarial browser-mode edge cases for Import at scale (2026-12-10).
 * Covers the file panel (many files, fast switches, close mid-render, big/broken
 * PDFs, docx, query errors), the pick dialog (1/2/344 companies, select all/none,
 * search, keyboard-only, sub-company dialog), directory picker fallback and cancel,
 * skips dialog (empty, one row, paginated, every reason, Put back, errors),
 * status line (during run, abort, resume), 20,000-row responsiveness, and
 * screen-reader labels on every new control. Made-up names only.
 */
const one = (selector: string, root: ParentNode = document) => root.querySelector<HTMLElement>(selector);
const all = (selector: string, root: ParentNode = document) => [...root.querySelectorAll<HTMLElement>(selector)];
const text = (node: Element | null | undefined) => (node?.textContent ?? "").replace(/\s+/g, " ").trim();

const TOTALS_EMPTY = { files: 0, companies: 0, needsCheck: 0, ready: 0, beingRead: 0, newFiles: 0, complete: true };
const MAR_31_2025 = Date.UTC(2025, 2, 31);

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function sheetFileRow(id: string, extra: Record<string, unknown> = {}) {
  return {
    _id: id,
    name: `${id}.pdf`,
    category: "final_pd",
    status: "pending_review",
    sheetTab: "review",
    companyKey: "halden foods",
    clientName: "Halden Foods",
    path: `Halden Foods/2025 - Mar 31/Submitted/${id}.pdf`,
    docKind: "pd",
    pdNumber: "1",
    pdTitle: `Project ${id}`,
    versionCode: "T",
    versionNumber: 1,
    writerName: "Dana Whitlock",
    writerNameSource: "initials",
    writerInitials: "DW",
    scienceCode: "2.02.09",
    scienceCodeSource: "document",
    editedLabels: [],
    needsCheck: false,
    checkReasons: [],
    size: 4096,
    fiscalYearEnd: MAR_31_2025,
    addedAt: Date.UTC(2026, 10, 12),
    addedVia: "folder_upload",
    batchSource: "page",
    addedByName: "Jordan Ellis",
    lastModifiedAt: 1_700_000_000_000,
    hasText: true,
    hasOriginal: true,
    originalUrl: `https://files.test/${id}`,
    ...extra,
  };
}

async function buildTrackedDocx(): Promise<ArrayBuffer> {
  const { default: JSZip } = await import("jszip");
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/></Types>'
  );
  zip.file(
    "_rels/.rels",
    '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'
  );
  zip.file(
    "word/document.xml",
    '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
      '<w:p><w:r><w:t>Baseline paragraph. </w:t></w:r><w:ins w:id="1" w:author="Dana"><w:r><w:t>Inserted detail.</w:t></w:r></w:ins></w:p>' +
      '<w:p><w:moveFrom w:id="2" w:author="Dana"><w:r><w:t>Old location text</w:t></w:r></w:moveFrom></w:p>' +
      '<w:p><w:moveTo w:id="3" w:author="Dana"><w:r><w:t>Moved paragraph survives</w:t></w:r></w:moveTo></w:p>' +
      "</w:body></w:document>"
  );
  zip.file(
    "word/comments.xml",
    '<?xml version="1.0" encoding="UTF-8"?><w:comments xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      '<w:comment w:id="0" w:author="Sam"><w:p><w:r><w:t>Check trial date.</w:t></w:r></w:p></w:comment>' +
      "</w:comments>"
  );
  return await zip.generateAsync({ type: "arraybuffer" });
}

function answerSends() {
  let urls = 0;
  let stored = 0;
  __setMutationHandler("ingestion:generateImportUploadUrls", (args) =>
    Array.from({ length: (args as { count: number }).count }, () => `https://upload.test/${++urls}`)
  );
  __setMutationHandler("ingestion:startImportBatch", () => "batch-1");
  __setMutationHandler("ingestion:recordImportSkips", (args) => ({ recorded: (args as { skips: unknown[] }).skips.length }));
  __setMutationHandler("ingestion:stageImportFiles", (args) =>
    (args as { files: Array<{ path: string }> }).files.map((file) => ({ path: file.path, outcome: "staged" }))
  );
  __setMutationHandler("ingestion:finishImportBatch", () => null);
  __setMutationHandler("ingestion:reopenImportBatch", () => null);
  const realFetch = globalThis.fetch.bind(globalThis);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith("https://upload.test/")) return realFetch(input, init);
    return Response.json({ storageId: `storage-${++stored}` });
  });
}

function pickFolderViaInput(paths: string[]) {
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

function makeFolderHandle(name: string, entries: Array<FolderHandle | FileEntryHandle>, perm: PermissionState = "granted"): FolderHandle {
  return {
    kind: "directory",
    name,
    values: async function* () {
      for (const entry of entries) yield entry;
    },
    getDirectoryHandle: async (childName: string) => {
      const found = entries.find((entry) => entry.kind === "directory" && entry.name === childName);
      if (!found || found.kind !== "directory") throw new DOMException("Not found", "NotFoundError");
      return found;
    },
    getFileHandle: async (childName: string) => {
      const found = entries.find((entry) => entry.kind === "file" && entry.name === childName);
      if (!found || found.kind !== "file") throw new DOMException("Not found", "NotFoundError");
      return found;
    },
    queryPermission: async () => perm,
    requestPermission: async () => perm,
  } as FolderHandle;
}

function makeFileHandle(name: string, body = name, lastModified = 1_700_000_000_000): FileEntryHandle {
  const file = new File([body], name, { type: "application/pdf", lastModified });
  return { kind: "file", name, getFile: async () => file };
}

function containerRoot(rootName: string, companyNames: string[]): PickRoot {
  const files = companyNames.map((company) => {
    const path = `${rootName}/${company}/2025 - Mar 31/Submitted/PD.pdf`;
    return { path, file: new File([path], "PD.pdf", { type: "application/pdf" }) };
  });
  return { name: rootName, kind: "container", files, companies: [...companyNames].sort((a, b) => a.localeCompare(b)) };
}

function stagedFiles() {
  return __mutationCalls("ingestion:stageImportFiles").flatMap((call) => (call as { files: StageFile[] }).files);
}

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
  __setQueryData("users:getCurrentUser", { _id: "admin-1", role: "admin", firstName: "Jordan", lastName: "Ellis" });
  __setQueryData("ingestion:sheetTotals", TOTALS_EMPTY);
  __setPaginatedRows("ingestion:sheetCompanies", []);
  __setQueryData("ingestion:importActivity", []);
  __setQueryData("ingestion:importFilesHere", []);
  __setQueryData("ingestion:searchCanonicalClients", [
    { companyKey: "halden foods", displayName: "Halden Foods" },
    { companyKey: "cedarline systems", displayName: "Cedarline Systems" },
    { companyKey: "northgate labs", displayName: "Northgate Labs" },
  ]);
  await page.viewport(1440, 900);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// --- 1. File panel & preview renderers & queryKeepAlive ---

describe("file panel: opening many files, switching fast, closing mid-render", () => {
  it("opens 30 files one after another without accumulating live subscriptions or leaking queryKeepAlive entries", async () => {
    // Part A: queryKeepAlive never holds ingestion:sheetFile or ingestion:sheetFileText across 60 files.
    const subs = new Map<string, number>();
    const fakeClient = {
      disabled: false,
      closed: false,
      client: { localQueryResult: () => undefined },
      onUpdate(_q: unknown, args: { id: string }) {
        const key = args.id;
        subs.set(key, (subs.get(key) ?? 0) + 1);
        const unsub = Object.assign(
          () => {
            const left = (subs.get(key) ?? 1) - 1;
            if (left > 0) subs.set(key, left);
            else subs.delete(key);
          },
          { unsubscribe() { unsub(); }, getCurrentValue: () => undefined }
        );
        return unsub;
      },
    } as unknown as ConvexClient;
    const pool = installQueryKeepAlive(fakeClient, { ttlMs: 180_000, maxHeld: 50 });
    const sheetFileRef = makeFunctionReference<"query", { id: string }, unknown>("ingestion:sheetFile");
    const sheetFileTextRef = makeFunctionReference<"query", { id: string }, unknown>("ingestion:sheetFileText");
    expect(shouldHoldQuery(sheetFileRef, { id: "f1" })).toBe(false);
    expect(shouldHoldQuery(sheetFileTextRef, { id: "f1" })).toBe(false);
    for (let i = 0; i < 60; i++) {
      const release = fakeClient.onUpdate(sheetFileRef, { id: `f-${i}` }, () => {});
      release();
    }
    expect(subs.size).toBe(0);
    pool.clear();

    // Part B: stepping through 30 files in ImportFilePanel keeps exactly 1 active query, and 0 after close.
    const ids = Array.from({ length: 30 }, (_, i) => `file-${i + 1}` as never);
    for (const id of ids) {
      __setQueryDataForArgs("ingestion:sheetFile", { id }, sheetFileRow(id, { pdTitle: `Trial ${id}` }));
    }
    __setMutationHandler("ingestion:sheetFileText", (args) => {
      const target = (args as { id: string }).id;
      return { text: `Extracted text for ${target}.`, start: 0, end: 30, total: 30, source: "full", cutAtImport: false };
    });

    let current: string | null = ids[0];
    const view = await render(ImportFilePanel, {
      id: current as never,
      fileIds: ids,
      onSelectFile: (next) => {
        current = next as string;
        void view.rerender({ id: next, fileIds: ids, onSelectFile: () => {}, onClose: () => {} });
      },
      onClose: () => {
        current = null;
      },
    });
    for (let i = 0; i < ids.length; i++) {
      await view.rerender({ id: ids[i], fileIds: ids, onSelectFile: () => {}, onClose: () => {} });
      await expect.poll(() => text(one("[data-import-file-panel-title]"))).toContain(`Trial file-${i + 1}`);
      await expect.poll(() => text(one("[data-import-file-panel-text]"))).toContain(`Extracted text for file-${i + 1}.`);
      expect(__activeQueryCount("ingestion:sheetFile")).toBe(1);
    }
    await view.rerender({ id: null, fileIds: ids, onSelectFile: () => {}, onClose: () => {} });
    await expect.poll(() => one("[data-import-file-panel]")).toBeNull();
    expect(__activeQueryCount("ingestion:sheetFile")).toBe(0);
  });

  it("ignores stale AI text responses and stale errors when switching files fast", async () => {
    for (const id of ["f1", "f2", "f3"]) {
      __setQueryDataForArgs("ingestion:sheetFile", { id }, sheetFileRow(id, { pdTitle: `Doc ${id}` }));
    }
    const resolvers: Record<string, { resolve: (v: unknown) => void; reject: (e: unknown) => void }> = {};
    __setMutationHandler("ingestion:sheetFileText", (args) => {
      const target = (args as { id: string }).id;
      if (target === "f3") {
        return { text: "Fresh f3 body.", start: 0, end: 14, total: 14, source: "full", cutAtImport: false };
      }
      return new Promise((resolve, reject) => {
        resolvers[target] = { resolve, reject };
      });
    });

    const ids = ["f1", "f2", "f3"] as never[];
    const view = await render(ImportFilePanel, { id: "f1" as never, fileIds: ids, onSelectFile: () => {}, onClose: () => {} });
    await expect.poll(() => Boolean(resolvers.f1)).toBe(true);
    await view.rerender({ id: "f2" as never, fileIds: ids, onSelectFile: () => {}, onClose: () => {} });
    await expect.poll(() => Boolean(resolvers.f2)).toBe(true);
    await view.rerender({ id: "f3" as never, fileIds: ids, onSelectFile: () => {}, onClose: () => {} });
    await expect.poll(() => text(one("[data-import-file-panel-text]"))).toContain("Fresh f3 body.");

    // Late resolution for f1 and late rejection for f2 must not corrupt f3.
    resolvers.f1.resolve({ text: "Stale f1 body.", start: 0, end: 14, total: 14, source: "full", cutAtImport: false });
    resolvers.f2.reject(new Error("Stale f2 error"));
    await Promise.resolve();
    await Promise.resolve();
    expect(text(one("[data-import-file-panel-text]"))).toContain("Fresh f3 body.");
    expect(text(one("[data-import-file-panel-text]"))).not.toContain("Stale f1");
    expect(one('[data-import-file-panel] [role="alert"]')).toBeNull();
  });

  it("aborts in-flight original fetches and cleans up canvases when switching files fast in Original view", async () => {
    const pdf1 = toArrayBuffer(textPdf(["PDF one page 1."]));
    const pdf3 = toArrayBuffer(textPdf(["PDF three page 1.", "PDF three page 2."]));
    const docx2 = await buildTrackedDocx();

    __setQueryDataForArgs("ingestion:sheetFile", { id: "p1" }, sheetFileRow("p1", { name: "first.pdf", originalUrl: "https://files.test/p1.pdf" }));
    __setQueryDataForArgs("ingestion:sheetFile", { id: "d2" }, sheetFileRow("d2", { name: "second.docx", originalUrl: "https://files.test/d2.docx" }));
    __setQueryDataForArgs("ingestion:sheetFile", { id: "p3" }, sheetFileRow("p3", { name: "third.pdf", originalUrl: "https://files.test/p3.pdf" }));
    __setMutationHandler("ingestion:sheetFileText", () => ({ text: "Summary", start: 0, end: 7, total: 7, source: "full", cutAtImport: false }));

    const signals: Record<string, AbortSignal | undefined> = {};
    // Set inside the fetch stub, so TypeScript cannot see it change: typed through a holder.
    const held: { releaseP1: (() => void) | null } = { releaseP1: null };
    const realFetch = globalThis.fetch.bind(globalThis);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!url.startsWith("https://files.test/")) return realFetch(input, init);
      if (url.endsWith("p1.pdf")) {
        signals.p1 = init?.signal ?? undefined;
        await new Promise<void>((resolve) => {
          held.releaseP1 = resolve;
          init?.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        return new Response(pdf1, { status: 200 });
      }
      if (url.endsWith("d2.docx")) {
        signals.d2 = init?.signal ?? undefined;
        return new Response(docx2, { status: 200 });
      }
      signals.p3 = init?.signal ?? undefined;
      return new Response(pdf3, { status: 200 });
    });

    const ids = ["p1", "d2", "p3"] as never[];
    const view = await render(ImportFilePanel, { id: "p1" as never, fileIds: ids, onSelectFile: () => {}, onClose: () => {} });
    await userEvent.click(one('[data-import-file-panel-view="original"]')!);
    await expect.poll(() => Boolean(signals.p1)).toBe(true);

    // Switch fast to d2, then immediately to p3 before p1 finishes.
    await view.rerender({ id: "d2" as never, fileIds: ids, onSelectFile: () => {}, onClose: () => {} });
    await view.rerender({ id: "p3" as never, fileIds: ids, onSelectFile: () => {}, onClose: () => {} });
    expect(signals.p1?.aborted).toBe(true);
    held.releaseP1?.();

    await expect.poll(() => all('[data-import-file-panel-original-pdf] canvas[data-pdf-page]').length, { timeout: 5_000 }).toBe(2);
    expect(signals.p3?.aborted).toBe(false);
  });

  it("frees every PDF canvas and resets view mode when closing the panel mid-render", async () => {
    const pdfBytes = toArrayBuffer(textPdf(Array.from({ length: 12 }, (_, i) => `Page ${i + 1} line`)));
    __setQueryDataForArgs("ingestion:sheetFile", { id: "mid1" }, sheetFileRow("mid1", { name: "mid.pdf", originalUrl: "https://files.test/mid.pdf" }));
    __setMutationHandler("ingestion:sheetFileText", () => ({ text: "AI text", start: 0, end: 7, total: 7, source: "full", cutAtImport: false }));

    let capturedSignal: AbortSignal | undefined;
    const realFetch = globalThis.fetch.bind(globalThis);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url !== "https://files.test/mid.pdf") return realFetch(input, init);
      capturedSignal = init?.signal ?? undefined;
      return new Response(pdfBytes, { status: 200 });
    });

    const view = await render(ImportFilePanel, { id: "mid1" as never, fileIds: ["mid1" as never], onSelectFile: () => {}, onClose: () => {} });
    await userEvent.click(one('[data-import-file-panel-view="original"]')!);
    await expect.poll(() => all('[data-import-file-panel-original-pdf] canvas[data-pdf-page]').length, { timeout: 5_000 }).toBe(12);
    const mountedCanvases = all('[data-import-file-panel-original-pdf] canvas[data-pdf-page]') as HTMLCanvasElement[];

    // Close panel while lazy drawing is active.
    await view.rerender({ id: null, fileIds: ["mid1" as never], onSelectFile: () => {}, onClose: () => {} });
    await expect.poll(() => one("[data-import-file-panel]")).toBeNull();
    expect(capturedSignal?.aborted).toBe(true);
    expect(mountedCanvases.every((canvas) => canvas.width === 0 && canvas.height === 0 && !canvas.isConnected)).toBe(true);

    // Reopening starts back on What AI read (sticky viewMode resets on close).
    await view.rerender({ id: "mid1" as never, fileIds: ["mid1" as never], onSelectFile: () => {}, onClose: () => {} });
    await expect.poll(() => one('[data-import-file-panel-view="ai"]')?.getAttribute("aria-pressed")).toBe("true");
  });

  it("caps a big 35-page PDF at 30 placeholders, lazily skips off-screen pages, and refuses preview over 25 MB without fetching", async () => {
    const bigPdf = toArrayBuffer(textPdf(Array.from({ length: 35 }, (_, i) => `Big PDF page ${i + 1}`)));
    __setQueryDataForArgs("ingestion:sheetFile", { id: "big35" }, sheetFileRow("big35", { name: "annual.pdf", size: 2_000_000, originalUrl: "https://files.test/big35.pdf" }));
    __setQueryDataForArgs("ingestion:sheetFile", { id: "huge30mb" }, sheetFileRow("huge30mb", { name: "scan.pdf", size: 30 * 1024 * 1024, originalUrl: "https://files.test/huge30mb.pdf" }));
    __setMutationHandler("ingestion:sheetFileText", () => ({ text: "Big PDF text", start: 0, end: 12, total: 12, source: "full", cutAtImport: false }));

    const fetched: string[] = [];
    const realFetch = globalThis.fetch.bind(globalThis);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!url.startsWith("https://files.test/")) return realFetch(input, init);
      fetched.push(url);
      return new Response(bigPdf, { status: 200 });
    });

    const view = await render(ImportFilePanel, { id: "big35" as never, fileIds: ["big35" as never, "huge30mb" as never], onSelectFile: () => {}, onClose: () => {} });
    await userEvent.click(one('[data-import-file-panel-view="original"]')!);
    await expect.poll(() => all('[data-import-file-panel-original-pdf] canvas[data-pdf-page]').length, { timeout: 5_000 }).toBe(30);
    const canvases = all('[data-import-file-panel-original-pdf] canvas[data-pdf-page]') as HTMLCanvasElement[];
    // Page 1 near viewport draws at rendered resolution; page 30 far below stays undrawn (never marked drawn).
    await expect.poll(() => canvases[0]!.hasAttribute("data-pdf-drawn"), { timeout: 5_000 }).toBe(true);
    expect(canvases[0]!.width).toBeGreaterThan(300);
    expect(canvases[29]!.hasAttribute("data-pdf-drawn")).toBe(false);
    expect(canvases[29]!.width).toBe(300);
    await expect.element(page.getByText("Showing the first 30 of 35 pages. Download to see the rest.")).toBeVisible();

    // A 30 MB PDF (allowed up to 50 MB on upload) shows the too-large notice without fetching bytes.
    await view.rerender({ id: "huge30mb" as never, fileIds: ["big35" as never, "huge30mb" as never], onSelectFile: () => {}, onClose: () => {} });
    await expect.element(page.getByText(/too large to preview here/i)).toBeVisible();
    expect(fetched).not.toContain("https://files.test/huge30mb.pdf");
  });

  it("shows an inline alert and download fallback for a broken PDF without crashing", async () => {
    __setQueryDataForArgs("ingestion:sheetFile", { id: "badpdf" }, sheetFileRow("badpdf", { name: "corrupt.pdf", originalUrl: "https://files.test/corrupt.pdf" }));
    __setMutationHandler("ingestion:sheetFileText", () => ({ text: "", start: 0, end: 0, total: 0, source: "none", cutAtImport: false }));
    const realFetch = globalThis.fetch.bind(globalThis);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url !== "https://files.test/corrupt.pdf") return realFetch(input, init);
      return new Response("this is not valid pdf bytes", { status: 200 });
    });

    await render(ImportFilePanel, { id: "badpdf" as never, fileIds: ["badpdf" as never], onSelectFile: () => {}, onClose: () => {} });
    await userEvent.click(one('[data-import-file-panel-view="original"]')!);
    await expect.poll(() => text(one('[data-import-file-panel] [role="alert"]')), { timeout: 5_000 }).not.toBe("");
    await expect.element(page.getByRole("link", { name: "Download original" })).toBeVisible();

    // Direct renderPdfPages on corrupt bytes also rejects cleanly without leaving stray canvases.
    const host = document.createElement("div");
    document.body.append(host);
    const controller = new AbortController();
    await expect(renderPdfPages(toArrayBuffer(new TextEncoder().encode("corrupt")), host, () => true, controller.signal)).rejects.toThrow();
    expect(host.querySelectorAll("canvas")).toHaveLength(0);
    host.remove();
  });

  it("renders a real docx with tracked changes and comments from one zip read, and alerts on a broken docx", async () => {
    const docxBytes = await buildTrackedDocx();
    __setQueryDataForArgs("ingestion:sheetFile", { id: "docx1" }, sheetFileRow("docx1", { name: "pd.docx", originalUrl: "https://files.test/pd.docx" }));
    __setQueryDataForArgs("ingestion:sheetFile", { id: "docxBad" }, sheetFileRow("docxBad", { name: "broken.docx", originalUrl: "https://files.test/broken.docx" }));
    __setMutationHandler("ingestion:sheetFileText", () => ({ text: "AI text", start: 0, end: 7, total: 7, source: "full", cutAtImport: false }));

    const realFetch = globalThis.fetch.bind(globalThis);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://files.test/pd.docx") return new Response(docxBytes, { status: 200 });
      if (url === "https://files.test/broken.docx") return new Response("not a zip", { status: 200 });
      return realFetch(input, init);
    });

    const view = await render(ImportFilePanel, { id: "docx1" as never, fileIds: ["docx1" as never, "docxBad" as never], onSelectFile: () => {}, onClose: () => {} });
    await userEvent.click(one('[data-import-file-panel-view="original"]')!);
    await expect.poll(() => text(one("[data-import-file-panel-original-docx]"))).toContain("Moved paragraph survives");
    expect(text(one("[data-import-file-panel-original-docx]"))).not.toContain("Old location text");
    expect(text(one("[data-import-file-panel-revisions]"))).toContain("tracked changes and 1 comment");

    await view.rerender({ id: "docxBad" as never, fileIds: ["docx1" as never, "docxBad" as never], onSelectFile: () => {}, onClose: () => {} });
    await expect.poll(() => text(one('[data-import-file-panel] [role="alert"]'))).not.toBe("");
  });

  it("shows inline alert when sheetFile query or sheetFileText action errors and recovers on paging to a healthy file", async () => {
    __setQueryError("ingestion:sheetFile", new Error("Server error"));
    __setMutationError("ingestion:sheetFileText", new Error("Text load failed"));
    const ids = ["broken-q", "healthy-q"] as never[];
    const view = await render(ImportFilePanel, {
      id: "broken-q" as never,
      fileIds: ids,
      onSelectFile: (next) => {
        __setQueryData("ingestion:sheetFile", sheetFileRow(next as string, { pdTitle: "Recovered file" }));
        __setMutationHandler("ingestion:sheetFileText", () => ({ text: "Recovered text.", start: 0, end: 15, total: 15, source: "full", cutAtImport: false }));
        void view.rerender({ id: next, fileIds: ids, onSelectFile: () => {}, onClose: () => {} });
      },
      onClose: () => {},
    });
    await expect.poll(() => text(one("[data-import-file-panel-error]"))).toBe("This file could not be loaded. Close it and open it again.");
    expect(one("[data-import-file-panel-error]")?.getAttribute("role")).toBe("alert");

    // Next file still works and recovers cleanly.
    await userEvent.click(one("[data-import-file-panel-next]")!);
    await expect.poll(() => text(one("[data-import-file-panel-title]"))).toContain("Recovered file");
    await expect.poll(() => text(one("[data-import-file-panel-text]"))).toContain("Recovered text.");

    // Action error on a loaded file shows inline alert in the AI pane.
    __setMutationHandler("ingestion:sheetFileText", () => {
      throw new Error("Action timed out");
    });
    __setQueryData("ingestion:sheetFile", sheetFileRow("broken-q", { pdTitle: "Action fail file" }));
    await view.rerender({ id: "broken-q" as never, fileIds: ids, onSelectFile: () => {}, onClose: () => {} });
    await expect.poll(() => text(one('[data-import-file-panel] article [role="alert"]'))).toBe("Action timed out");
  });
});

// --- 2. Pick dialog: company folder checklist (1, 2, 344) ---

describe("pick dialog: company folder checklist at 1, 2 and 344 companies", () => {
  it("handles 1 company folder, including when the lone folder starts unticked", async () => {
    const done = vi.fn();
    const view = await render(ImportPickDialog, { open: true, roots: [containerRoot("Applications", ["Halden Foods"])], onDone: done });
    await expect.element(page.getByText("1 of 1 company folder ticked.")).toBeVisible();
    expect(one("[data-import-pick-done]")?.hasAttribute("disabled")).toBe(false);

    await userEvent.click(page.getByRole("button", { name: "Clear" }));
    await expect.element(page.getByText("0 of 1 company folder ticked.")).toBeVisible();
    expect(one("[data-import-pick-done]")?.hasAttribute("disabled")).toBe(true);

    // Lone folder that starts unticked ("Client template") starts with Add disabled.
    await view.rerender({ open: true, roots: [containerRoot("Applications", ["Client template"])], onDone: done });
    await expect.element(page.getByText("0 of 1 company folder ticked.")).toBeVisible();
    expect(one("[data-import-pick-done]")?.hasAttribute("disabled")).toBe(true);
    await userEvent.click(one('[data-import-pick-company-folder="Client template"]')!);
    await expect.element(page.getByText("1 of 1 company folder ticked.")).toBeVisible();
    expect(one("[data-import-pick-done]")?.hasAttribute("disabled")).toBe(false);
  });

  it("handles 2 company folders with Tick all, Clear, and partial submission", async () => {
    const done = vi.fn();
    await render(ImportPickDialog, { open: true, roots: [containerRoot("Applications", ["Halden Foods", "Client template"])], onDone: done });
    await expect.element(page.getByText("1 of 2 company folders ticked.")).toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "Tick all" }));
    await expect.element(page.getByText("2 of 2 company folders ticked.")).toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "Clear" }));
    await expect.element(page.getByText("0 of 2 company folders ticked.")).toBeVisible();
    expect(one("[data-import-pick-done]")?.hasAttribute("disabled")).toBe(true);

    await userEvent.click(one('[data-import-pick-company-folder="Client template"]')!);
    await userEvent.click(one("[data-import-pick-done]")!);
    expect(done).toHaveBeenCalledTimes(1);
    expect([...done.mock.calls[0]![0].checklist.get("Applications")]).toEqual(["Client template"]);
  });

  it("handles 344 company folders with defaults, Tick all, Clear, and submits only ticked folders", async () => {
    const names = [
      ...Array.from({ length: 340 }, (_, i) => `Company ${String(i + 1).padStart(3, "0")} Inc`),
      "Client template",
      "Potential clients",
      "Archive",
      "2024 - Jun 30",
    ];
    expect(names).toHaveLength(344);
    const done = vi.fn();
    await render(ImportPickDialog, { open: true, roots: [containerRoot("Applications", names)], onDone: done });
    await expect.element(page.getByText("340 of 344 company folders ticked.")).toBeVisible();
    expect(all("[data-import-pick-company-folder]")).toHaveLength(344);
    expect(all("[data-import-pick-folder-note]").map((el) => text(el))).toEqual(["Looks like a fiscal year folder, not a company"]);

    await userEvent.click(page.getByRole("button", { name: "Tick all" }));
    await expect.element(page.getByText("344 of 344 company folders ticked.")).toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "Clear" }));
    await expect.element(page.getByText("0 of 344 company folders ticked.")).toBeVisible();
    expect(one("[data-import-pick-done]")?.hasAttribute("disabled")).toBe(true);

    await userEvent.click(one('[data-import-pick-company-folder="Company 001 Inc"]')!);
    await userEvent.click(one('[data-import-pick-company-folder="Company 340 Inc"]')!);
    await expect.element(page.getByText("2 of 344 company folders ticked.")).toBeVisible();
    await userEvent.click(one("[data-import-pick-done]")!);
    expect([...done.mock.calls[0]![0].checklist.get("Applications")].sort()).toEqual(["Company 001 Inc", "Company 340 Inc"]);
  });

  it("operates the company checklist using keyboard only (Space toggle, Enter on Clear/Tick all, Escape to cancel)", async () => {
    const done = vi.fn();
    await render(ImportPickDialog, { open: true, roots: [containerRoot("Applications", ["Halden Foods", "Cedarline Systems"])], onDone: done });
    await expect.element(page.getByText("2 of 2 company folders ticked.")).toBeVisible();

    const firstBox = one('[data-import-pick-company-folder="Cedarline Systems"]')!;
    firstBox.focus();
    await userEvent.keyboard(" ");
    await expect.element(page.getByText("1 of 2 company folders ticked.")).toBeVisible();
    await userEvent.keyboard(" ");
    await expect.element(page.getByText("2 of 2 company folders ticked.")).toBeVisible();

    const clearBtn = [...all('[data-testid="import-pick-dialog"] button')].find((b) => text(b) === "Clear")!;
    clearBtn.focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText("0 of 2 company folders ticked.")).toBeVisible();

    const tickAllBtn = [...all('[data-testid="import-pick-dialog"] button')].find((b) => text(b) === "Tick all")!;
    tickAllBtn.focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText("2 of 2 company folders ticked.")).toBeVisible();

    await userEvent.keyboard("{Escape}");
    await expect.poll(() => one('[data-testid="import-pick-dialog"]')).toBeNull();
    expect(done).not.toHaveBeenCalled();
  });

  it("filters 344 existing companies by search in the company combobox and selects with keyboard only", async () => {
    __setQueryData(
      "ingestion:searchCanonicalClients",
      Array.from({ length: 344 }, (_, i) => ({
        companyKey: `company ${String(i + 1).padStart(3, "0")} inc`,
        displayName: `Company ${String(i + 1).padStart(3, "0")} Inc`,
      }))
    );
    const done = vi.fn();
    const yearRoot: PickRoot = {
      name: "2026 - Jul 31",
      kind: "year",
      files: [{ path: "2026 - Jul 31/WIP/Invoice.pdf", file: new File(["x"], "Invoice.pdf", { type: "application/pdf" }) }],
    };
    await render(ImportPickDialog, { open: true, roots: [yearRoot], onDone: done });
    const input = one('[data-testid="import-pick-dialog"] input[aria-label="Company"]') as HTMLInputElement;
    input.focus();
    await userEvent.type(input, "Company 287");
    await expect.element(page.getByRole("option", { name: "Company 287 Inc" })).toBeVisible();
    // The first match is highlighted; ArrowDown now reaches the "+ Add" option after it (B-P13), ArrowUp comes back.
    await userEvent.keyboard("{ArrowDown}{ArrowUp}{Enter}");
    await expect.poll(() => input.value).toBe("Company 287 Inc");
    await userEvent.click(one("[data-import-pick-done]")!);
    expect(done).toHaveBeenCalledWith({
      checklist: null,
      answer: { companyName: "Company 287 Inc", fiscalYearLabel: null, category: null },
    });
  });
});

// --- 3. Pick dialog: "Which company is this folder from?" ---

describe("pick dialog: Which company is this folder from?", () => {
  const yearRoot = (): PickRoot => ({
    name: "2026 - Jul 31",
    kind: "year",
    files: [{ path: "2026 - Jul 31/WIP/Invoice.pdf", file: new File(["inv"], "Invoice.pdf", { type: "application/pdf" }) }],
  });

  it("picks an existing company from the list and submits it", async () => {
    const done = vi.fn();
    await render(ImportPickDialog, { open: true, roots: [yearRoot()], onDone: done });
    await expect.element(page.getByRole("heading", { name: "Which company is this folder from?" })).toBeVisible();
    const input = one('[data-testid="import-pick-dialog"] input[aria-label="Company"]') as HTMLInputElement;
    await userEvent.click(input);
    await userEvent.type(input, "Cedar");
    await userEvent.click(page.getByRole("option", { name: "Cedarline Systems" }));
    await userEvent.click(one("[data-import-pick-done]")!);
    expect(done).toHaveBeenCalledWith({
      checklist: null,
      answer: { companyName: "Cedarline Systems", fiscalYearLabel: null, category: null },
    });
  });

  it("accepts a brand new company name via the Add button and trims surrounding spaces", async () => {
    const done = vi.fn();
    await render(ImportPickDialog, { open: true, roots: [yearRoot()], onDone: done });
    const input = one('[data-testid="import-pick-dialog"] input[aria-label="Company"]') as HTMLInputElement;
    await userEvent.click(input);
    await userEvent.type(input, "  Briarwood Foundry  ");
    // "+ Add" is an option of the list (B-P13), so the arrow keys reach it too.
    await userEvent.click(page.getByRole("option", { name: /Add .*Briarwood Foundry/ }));
    await expect.poll(() => input.value).toBe("Briarwood Foundry");
    await userEvent.click(one("[data-import-pick-done]")!);
    expect(done).toHaveBeenCalledWith({
      checklist: null,
      answer: { companyName: "Briarwood Foundry", fiscalYearLabel: null, category: null },
    });
  });

  it("lets a keyboard-only user create a new company name in Which company is this folder from?", async () => {
    const done = vi.fn();
    await render(ImportPickDialog, { open: true, roots: [yearRoot()], onDone: done });
    const input = one('[data-testid="import-pick-dialog"] input[aria-label="Company"]') as HTMLInputElement;
    input.focus();
    await userEvent.type(input, "Briarwood Foundry");
    const addButton = [...document.querySelectorAll<HTMLButtonElement>("button")].find((btn) =>
      text(btn).includes("Briarwood Foundry")
    );
    expect(addButton).toBeDefined();
    // Keyboard activation of a <button> dispatches click (Enter/Space), never mousedown.
    addButton!.click();
    await userEvent.click(one("[data-import-pick-done]")!);
    expect(done).toHaveBeenCalledWith({
      checklist: null,
      answer: { companyName: "Briarwood Foundry", fiscalYearLabel: null, category: null },
    });
  });

  it("rejects a company name with only spaces and keeps the dialog open with an alert", async () => {
    const done = vi.fn();
    await render(ImportPickDialog, { open: true, roots: [yearRoot()], onDone: done });
    const input = one('[data-testid="import-pick-dialog"] input[aria-label="Company"]') as HTMLInputElement;
    await userEvent.click(input);
    await userEvent.type(input, "    ");
    const addBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find((btn) => text(btn).startsWith("+ Add"));
    expect(addBtn).toBeUndefined();
    // Close the combobox popup (Escape closes the popup, keeping the dialog open), then submit.
    await userEvent.keyboard("{Escape}");
    await userEvent.click(one("[data-import-pick-done]")!);
    await expect.element(page.getByRole("alert")).toHaveTextContent("Pick a company, or type a new company's name.");
    expect(done).not.toHaveBeenCalled();
    expect(one('[data-testid="import-pick-dialog"]')).not.toBeNull();
  });

  it("closes without sending when Cancel is clicked on Which company is this folder from?", async () => {
    answerSends();
    await render(ImportPage);
    await expect.poll(() => one("[data-import-page]")).not.toBeNull();
    pickFolderViaInput(["2026 - Jul 31/WIP/Invoice.pdf"]);
    await expect.element(page.getByRole("heading", { name: "Which company is this folder from?" })).toBeVisible();
    await userEvent.click(one("[data-import-pick-cancel]")!);
    await expect.poll(() => one('[data-testid="import-pick-dialog"]')).toBeNull();
    expect(__mutationCalls("ingestion:startImportBatch")).toHaveLength(0);
    expect(__mutationCalls("ingestion:stageImportFiles")).toHaveLength(0);
  });

  it("requires a valid fiscal year for a stage folder, and allows optional category or Sort them later for loose files", async () => {
    const done = vi.fn();
    const stageRoot: PickRoot = {
      name: "Submitted",
      kind: "stage",
      files: [{ path: "Submitted/Invoice.pdf", file: new File(["x"], "Invoice.pdf", { type: "application/pdf" }) }],
    };
    const view = await render(ImportPickDialog, { open: true, roots: [stageRoot], onDone: done });
    const companyInput = one('[data-testid="import-pick-dialog"] input[aria-label="Company"]') as HTMLInputElement;
    await userEvent.click(companyInput);
    await userEvent.click(page.getByRole("option", { name: "Halden Foods" }));
    // Missing year rejected.
    await userEvent.click(one("[data-import-pick-done]")!);
    await expect.element(page.getByRole("alert")).toHaveTextContent("Give the fiscal year, for example 2026 - Jul 31.");
    // Invalid year text rejected.
    const yearInput = one("[data-import-pick-year]") as HTMLInputElement;
    await userEvent.type(yearInput, "Q3 only");
    await userEvent.click(one("[data-import-pick-done]")!);
    await expect.element(page.getByRole("alert")).toHaveTextContent("Write the fiscal year with its year, for example 2026 - Jul 31.");
    // Valid year submits.
    await userEvent.clear(yearInput);
    await userEvent.type(yearInput, "2025 - Dec 31");
    await userEvent.click(one("[data-import-pick-done]")!);
    expect(done).toHaveBeenLastCalledWith({
      checklist: null,
      answer: { companyName: "Halden Foods", fiscalYearLabel: "2025 - Dec 31", category: null },
    });

    // Loose files: optional category and "Sort them later".
    const looseRoot: PickRoot = {
      name: "",
      kind: "loose",
      files: [{ path: "notes.pdf", file: new File(["n"], "notes.pdf", { type: "application/pdf" }) }],
    };
    await view.rerender({ open: true, roots: [looseRoot], onDone: done });
    await expect.element(page.getByRole("heading", { name: "Which company are these files from?" })).toBeVisible();
    await userEvent.click(one("[data-import-pick-later]")!);
    expect(done).toHaveBeenLastCalledWith({ checklist: null, answer: null });
  });
});

// --- 4. Folder picker fallback (Firefox/Safari) & cancellation ---

describe("folder picker fallback and cancellation", () => {
  it("falls back to the webkitdirectory input when showDirectoryPicker is missing (Firefox, Safari)", async () => {
    answerSends();
    vi.stubGlobal("showDirectoryPicker", undefined);
    const clicked: string[] = [];
    vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(function (this: HTMLInputElement) {
      clicked.push(this.hasAttribute("data-import-folder-input") ? "folder" : "other");
    });

    await render(ImportPage);
    await expect.poll(() => one("[data-import-page]")).not.toBeNull();
    await userEvent.click(page.getByRole("button", { name: "Add files" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Folders" }));
    await expect.poll(() => clicked).toEqual(["folder"]);
    expect(one("[data-import-folder-input]")?.hasAttribute("webkitdirectory")).toBe(true);

    pickFolderViaInput(["Halden Foods/2025 - Mar 31/Submitted/PD.pdf"]);
    await expect.poll(() => __mutationCalls("ingestion:finishImportBatch")).toHaveLength(1);
    expect(stagedFiles().map((f) => f.path)).toEqual(["Halden Foods/2025 - Mar 31/Submitted/PD.pdf"]);
  });

  it("uses showDirectoryPicker when available, skips hidden folders, and does not click the fallback input", async () => {
    answerSends();
    const folderInputClicks = vi.fn();
    vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(function (this: HTMLInputElement) {
      if (this.hasAttribute("data-import-folder-input")) folderInputClicks();
    });
    const rootHandle = makeFolderHandle("Halden Foods", [
      makeFolderHandle(".git", [makeFileHandle("config.pdf")]),
      makeFolderHandle("2025 - Mar 31", [makeFolderHandle("Submitted", [makeFileHandle("PD.pdf", "halden pd")])]),
    ]);
    const picker = vi.fn(async () => rootHandle);
    vi.stubGlobal("showDirectoryPicker", picker);

    await render(ImportPage);
    await expect.poll(() => one("[data-import-page]")).not.toBeNull();
    await userEvent.click(page.getByRole("button", { name: "Add files" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Folders" }));
    await expect.poll(() => __mutationCalls("ingestion:finishImportBatch")).toHaveLength(1);
    expect(picker).toHaveBeenCalledWith({ mode: "read", id: "banhall-import" });
    expect(folderInputClicks).not.toHaveBeenCalled();
    expect(stagedFiles().map((f) => f.path)).toEqual(["Halden Foods/2025 - Mar 31/Submitted/PD.pdf"]);
  });

  it("does nothing and does not fall back to the file input when the user cancels showDirectoryPicker", async () => {
    answerSends();
    const folderInputClicks = vi.fn();
    vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(function (this: HTMLInputElement) {
      if (this.hasAttribute("data-import-folder-input")) folderInputClicks();
    });
    vi.stubGlobal("showDirectoryPicker", vi.fn(async () => {
      throw new DOMException("The user aborted a request.", "AbortError");
    }));

    await render(ToastHarness);
    await render(ImportPage);
    await expect.poll(() => one("[data-import-page]")).not.toBeNull();
    await userEvent.click(page.getByRole("button", { name: "Add files" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Folders" }));
    await expect.poll(() => one("[data-import-add-menu]")).toBeNull();
    expect(folderInputClicks).not.toHaveBeenCalled();
    expect(one('[data-testid="import-pick-dialog"]')).toBeNull();
    expect(__mutationCalls("ingestion:startImportBatch")).toHaveLength(0);
  });

  it("sends nothing when the user cancels the fallback folder or files input picker", async () => {
    answerSends();
    vi.stubGlobal("showDirectoryPicker", undefined);
    vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => {});

    await render(ImportPage);
    await expect.poll(() => one("[data-import-page]")).not.toBeNull();
    await userEvent.click(page.getByRole("button", { name: "Add files" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Folders" }));
    one("[data-import-folder-input]")!.dispatchEvent(new Event("cancel"));

    await userEvent.click(page.getByRole("button", { name: "Add files" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Files" }));
    one("[data-import-files-input]")!.dispatchEvent(new Event("cancel"));

    expect(one('[data-testid="import-pick-dialog"]')).toBeNull();
    expect(__mutationCalls("ingestion:startImportBatch")).toHaveLength(0);
  });
});

// --- 5. Skips dialog ---

describe("skips dialog: empty, one row, many pages, every reason, Put back, error", () => {
  it("shows empty state and disables CSV download when there are no skipped files", async () => {
    await render(ImportSkipsDialog, { open: true, entries: [] });
    await expect.element(page.getByText("Every file was taken in.")).toBeVisible();
    expect(one("[data-import-skips-csv]")?.hasAttribute("disabled")).toBe(true);
    await userEvent.click(page.getByRole("button", { name: "Done" }));
    await expect.poll(() => one('[data-testid="import-skips-dialog"]')).toBeNull();
  });

  it("renders one loose row with size and reason and downloads a valid UTF-8 CSV", async () => {
    const blobs: Blob[] = [];
    vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
      blobs.push(blob as Blob);
      return "blob:skips-test";
    });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    await render(ImportSkipsDialog, {
      open: true,
      entries: [{ path: "Budget.zip", size: 2048, reason: "file_type" }],
    });
    await expect.element(page.getByText("1 file, each with the reason.")).toBeVisible();
    expect(all("[data-import-skip]")).toHaveLength(1);
    expect(text(one("[data-import-skip-reason]"))).toBe("Not a type Banhall reads");
    expect(text(one("[data-import-skip]"))).toContain("Budget.zip");
    expect(text(one("[data-import-skip]"))).toContain("2 KB");

    await userEvent.click(one("[data-import-skips-csv]")!);
    expect(blobs).toHaveLength(1);
    const csv = await blobs[0]!.text();
    expect(csv).toContain("Path,File,Size (bytes),Reason");
    expect(csv).toContain("Budget.zip,Budget.zip,2048,Not a type Banhall reads");
  });

  it("paginates many server skip pages from History via Show 50 more", async () => {
    const page1 = Array.from({ length: 50 }, (_, i) => ({
      _id: `skip-${i}`,
      path: `Halden Foods/2025 - Mar 31/photo-${i}.png`,
      name: `photo-${i}.png`,
      extension: "png",
      size: 1024 * (i + 1),
      reason: "file_type" as const,
      batchId: "batch-hist-1" as never,
      createdAt: Date.now() - i * 1000,
    }));
    const page2 = [
      ...page1,
      ...Array.from({ length: 25 }, (_, i) => ({
        _id: `skip-${50 + i}`,
        path: `Halden Foods/2025 - Mar 31/extra-${i}.png`,
        name: `extra-${i}.png`,
        extension: "png",
        size: 512,
        reason: "empty" as const,
        batchId: "batch-hist-1" as never,
        createdAt: Date.now() - (50 + i) * 1000,
      })),
    ];
    __setPaginatedRows("ingestion:importHistory", [
      { key: "batch-hist-1", startedAt: Date.now() - 60_000, source: "page", who: "Jordan Ellis", added: 10, alreadyHere: 0, couldNotRead: 0, notSent: 0, skipped: 75 },
    ]);
    __setPaginatedRowsForArgs("ingestion:importSkips", { batchId: "batch-hist-1" }, page1, { more: true });

    await render(ImportHistory);
    await userEvent.click(one("[data-import-history-skips]")!);
    await expect.element(page.getByText("50 files so far, each with the reason.")).toBeVisible();
    expect(all("[data-import-skip]")).toHaveLength(50);

    await userEvent.click(page.getByRole("button", { name: "Show 50 more" }));
    expect(__loadMoreCalls("ingestion:importSkips")).toEqual([{ args: { batchId: "batch-hist-1" }, numItems: 50 }]);

    __setPaginatedRowsForArgs("ingestion:importSkips", { batchId: "batch-hist-1" }, page2, { more: false });
    await expect.poll(() => all("[data-import-skip]").length).toBe(75);
    await expect.element(page.getByText("75 files, each with the reason.")).toBeVisible();
    expect(one('button')).not.toBeNull();
    expect([...all('[data-testid="import-skips-dialog"] button')].find((b) => text(b) === "Show 50 more")).toBeUndefined();
  });

  it("displays plain-language reasons for every ImportSkipReason and every server refusal code", async () => {
    const allReasons: SkipEntry[] = [
      { path: "Halden Foods/a.png", size: 500, reason: "file_type" },
      { path: "Halden Foods/b.pdf", size: 60 * 1024 * 1024, reason: "too_large" },
      { path: "Halden Foods/c.pdf", size: 0, reason: "empty" },
      { path: "Halden Foods/.DS_Store", size: 12, reason: "junk" },
      { path: "Halden Foods/d.pdf", size: 1024, reason: "unreadable" },
      { path: "Halden Foods/e.pdf", size: 1024, reason: "read_failed", detail: ADD_AGAIN_DETAIL },
      { path: "Halden Foods/f.pdf", size: 2048, reason: "upload_failed", detail: "The connection dropped while sending the file." },
      { path: "Halden Foods/g.pdf", size: 2048, reason: "refused", detail: "hash" },
      { path: "Halden Foods/h.pdf", size: 2048, reason: "in_deleted", itemId: "item-del-1" as never },
      { path: "Applications/Archive/i.pdf", size: 2048, reason: "excluded_folder" },
    ];
    const refusalCodes = ["missing", "not_this_batch", "in_use", "path", "junk", "type", "hash", "empty", "size", "path_taken", "bytes_missing"];
    const refusalRows: SkipEntry[] = refusalCodes.map((code) => ({
      path: `Cedarline Systems/${code}.pdf`,
      size: 100,
      reason: "refused",
      detail: code,
    }));

    const reasons: ImportSkipReason[] = allReasons.map((r) => r.reason);
    expect(new Set(reasons).size).toBe(10);

    await render(ImportSkipsDialog, { open: true, entries: [...allReasons, ...refusalRows] });
    expect(all("[data-import-skip]")).toHaveLength(10 + refusalCodes.length);

    const renderedReasons = all("[data-import-skip-reason]").map((el) => text(el));
    expect(renderedReasons[0]).toBe("Not a type Banhall reads");
    expect(renderedReasons[1]).toBe("Too large");
    expect(renderedReasons[2]).toBe("Empty file");
    expect(renderedReasons[3]).toBe("System or hidden file");
    expect(renderedReasons[4]).toBe(UNREADABLE_REASON);
    expect(renderedReasons[5]).toBe(ADD_AGAIN_DETAIL);
    expect(renderedReasons[6]).toBe("Could not be sent. The connection dropped while sending the file.");
    expect(renderedReasons[7]).toBe(`Refused by Banhall. ${REFUSAL_TEXT.hash}`);
    expect(renderedReasons[8]).toBe("In Deleted");
    expect(renderedReasons[9]).toBe("Its company folder was not ticked");
    for (let i = 0; i < refusalCodes.length; i++) {
      const code = refusalCodes[i]!;
      expect(renderedReasons[10 + i]).toBe(`Refused by Banhall. ${REFUSAL_TEXT[code]}`);
    }
  });

  it("restores an in_deleted file via Put back when restoreItems reports changedIds", async () => {
    __setMutationHandler("ingestion:restoreItems", () => ({ changedIds: ["item-del-ok"], skipped: [] }));
    await render(ImportSkipsDialog, {
      open: true,
      entries: [{ path: "Halden Foods/old.pdf", size: 1024, reason: "in_deleted", itemId: "item-del-ok" as never }],
    });
    await userEvent.click(one("[data-import-skip-put-back]")!);
    expect(__mutationCalls("ingestion:restoreItems")).toEqual([{ ids: ["item-del-ok"] }]);
    await expect.poll(() => one("[data-import-skip-put-back]")).toBeNull();
    expect(text(one('[data-import-skip="in_deleted"]'))).toContain("Put back");
  });

  it("does not mark an in_deleted row as Put back when restoreItems returns it in skipped", async () => {
    __setMutationHandler("ingestion:restoreItems", () => ({
      changedIds: [],
      skipped: [{ id: "item-del-gone", reason: "missing" }],
    }));
    await render(ToastHarness);
    await render(ImportSkipsDialog, {
      open: true,
      entries: [{ path: "Halden Foods/gone.pdf", size: 1024, reason: "in_deleted", itemId: "item-del-gone" as never }],
    });
    await userEvent.click(one("[data-import-skip-put-back]")!);
    await expect.poll(() => __mutationCalls("ingestion:restoreItems")).toHaveLength(1);
    // Because changedIds did not include item-del-gone, the row must NOT claim "Put back" succeeded.
    expect(one("[data-import-skip-put-back]")).not.toBeNull();
  });

  it("does not show a misleading 0 files description when loading server skips errors", async () => {
    __setQueryError("ingestion:importSkips", new Error("Server error"));
    await render(ImportSkipsDialog, { open: true, entries: null, batchId: "batch-err" as never });
    await expect.element(page.getByRole("alert")).toHaveTextContent("The list could not be loaded.");
    expect(text(one('[data-testid="import-skips-dialog"] header'))).not.toContain("0 files");
  });
});

// --- 6. Status line: during run, after abort, after resume ---

describe("status line: during a run, after abort, after resume", () => {
  it("shows reading, sending, another admin, and desktop uploader states during runs", async () => {
    await render(ImportStatusLine, { onRetry: () => {}, onSeeSkips: () => {}, onResume: () => {} });

    // Walking a folder.
    importUploads.reading(120);
    await expect.poll(() => text(one("[data-import-status-text]"))).toBe("Reading the folder. 120 files found so far.");
    importUploads.reading(null);

    // Another admin uploading.
    const now = Date.now();
    __setQueryData("ingestion:importActivity", [
      { _id: "b-other", source: "page", mine: false, addedByName: "Sam Okafor", startedAt: now - 5_000, lastFileAt: now, toSend: 412, sendingDone: false, added: 180, alreadyHere: 0, failed: 0, read: 0, couldNotRead: 0 },
    ]);
    await expect.poll(() => text(one("[data-import-status-text]"))).toBe("Sam Okafor is uploading 412 files. 180 here so far.");

    // Desktop uploader sending.
    __setQueryData("ingestion:importActivity", [
      { _id: "b-up", source: "uploader", mine: false, addedByName: null, startedAt: now - 5_000, lastFileAt: now, toSend: null, sendingDone: false, added: 95, alreadyHere: 0, failed: 0, read: 0, couldNotRead: 0 },
    ]);
    await expect.poll(() => text(one("[data-import-status-text]"))).toBe("The uploader is sending files. 95 here so far.");
  });

  it("shows the Resume bar after an abort, ages an abandoned batch past ABANDONED_MS, and clears on Forget it", async () => {
    vi.useFakeTimers();
    const start = Date.UTC(2026, 11, 10, 12, 0, 0);
    vi.setSystemTime(start);

    importUploads.saved = {
      left: 14,
      folderName: "Applications",
      handle: null,
      plan: { roots: [{ name: "Applications", kind: "container" }] },
    };
    __setQueryData("ingestion:importActivity", [
      { _id: "b-abort", source: "page", mine: true, addedByName: "Jordan Ellis", startedAt: start - 5_000, lastFileAt: start, toSend: 20, sendingDone: false, added: 6, alreadyHere: 0, failed: 0, read: 4, couldNotRead: 0 },
    ]);

    await render(ImportStatusLine, { onRetry: () => {}, onSeeSkips: () => {}, onResume: () => {} });
    expect(text(one("[data-import-status-resume]"))).toContain("The last run stopped before it finished (Applications).");
    expect(text(one("[data-import-status-resume-run]"))).toBe("Resume the run (14 files left)");
    expect(text(one("[data-import-status-text]"))).toBe("Sending 20 files. 6 sent so far.");

    // Advance past ABANDONED_MS (10 min): server batch switches from "Sending..." to what actually arrived.
    await vi.advanceTimersByTimeAsync(ABANDONED_MS + 20_000);
    expect(text(one("[data-import-status-text]"))).toBe("6 files added. 4 read so far.");

    // Forget it removes the resume bar.
    one("[data-import-status-resume-forget]")!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(one("[data-import-status-resume]")).toBeNull();
  });

  it("resumes a stopped run from its kept folder handle, skips finished files, and clears the Resume bar", async () => {
    answerSends();
    const store = new MemoryRunStore();
    const handle = makeFolderHandle("Halden Foods", [
      makeFolderHandle("2025 - Mar 31", [
        makeFileHandle("a.pdf", "file-a"),
        makeFileHandle("b.pdf", "file-b"),
        makeFileHandle("c.pdf", "file-c"),
      ]),
    ]);
    await store.begin(
      { id: "run-1", batchId: "batch-res", startedAt: Date.now() - 60_000, updatedAt: Date.now() - 60_000, folderName: "Halden Foods", plan: { roots: [{ name: "Halden Foods", kind: "company" }] }, handle },
      [
        { path: "Halden Foods/2025 - Mar 31/a.pdf", size: 6, lastModified: 1_700_000_000_000, state: "done" },
        { path: "Halden Foods/2025 - Mar 31/b.pdf", size: 6, lastModified: 1_700_000_000_000, state: "done" },
        { path: "Halden Foods/2025 - Mar 31/c.pdf", size: 6, lastModified: 1_700_000_000_000, state: "pending" },
      ]
    );

    await render(ImportPage);
    await expect.poll(() => one("[data-import-page]")).not.toBeNull();
    // Point the tab's sender at our seeded store and reload its saved offer.
    importUploads.connect({
      filesHere: async (files) => files.map((f) => ({ path: f.path, state: "new" })),
      startBatch: async () => "batch-new" as never,
      uploadUrls: async (count) => Array.from({ length: count }, (_, i) => `https://upload.test/r-${i}`),
      stage: async ({ batchId, files }) => {
        __setQueryData("ingestion:importActivity", [
          { _id: batchId, source: "page", mine: true, addedByName: "Jordan Ellis", startedAt: Date.now() - 60_000, lastFileAt: Date.now(), toSend: 3, sendingDone: true, added: 3, alreadyHere: 0, failed: 0, read: 3, couldNotRead: 0, lastReadAt: Date.now() },
        ]);
        return files.map((f) => ({ path: f.path, outcome: "staged" }));
      },
      recordSkips: async () => ({ recorded: 0 }),
      finish: async () => null,
      reopen: async () => null,
      fetch: (input, init) => globalThis.fetch(input, init),
      store,
      sleep: async () => {},
    });

    await expect.element(page.getByRole("button", { name: "Resume the run (1 file left)" })).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Resume the run (1 file left)" }));
    await expect.poll(() => one("[data-import-status-resume]")).toBeNull();
    await expect.poll(() => text(one("[data-import-status-text]"))).toBe("3 files added. All read.");
    expect(await store.load()).toBeNull();
  });

  it("keeps the Resume button available if reopenImportBatch fails transiently during Resume", async () => {
    const store = new MemoryRunStore();
    const handle = makeFolderHandle("Halden Foods", [makeFileHandle("c.pdf", "file-c")]);
    await store.begin(
      { id: "run-err", batchId: "batch-err", startedAt: Date.now(), updatedAt: Date.now(), folderName: "Halden Foods", plan: { roots: [{ name: "Halden Foods", kind: "company" }] }, handle },
      [{ path: "Halden Foods/c.pdf", size: 6, lastModified: 1_700_000_000_000, state: "pending" }]
    );

    await render(ToastHarness);
    await render(ImportPage);
    await expect.poll(() => one("[data-import-page]")).not.toBeNull();
    importUploads.connect({
      filesHere: async () => [],
      startBatch: async () => "batch-new" as never,
      uploadUrls: async () => [],
      stage: async () => [],
      recordSkips: async () => ({ recorded: 0 }),
      finish: async () => null,
      reopen: async () => {
        throw new Error("Temporary network error");
      },
      fetch: (input, init) => globalThis.fetch(input, init),
      store,
      sleep: async () => {},
    });

    await expect.element(page.getByRole("button", { name: "Resume the run (1 file left)" })).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Resume the run (1 file left)" }));
    await expect.element(page.getByText("Temporary network error")).toBeVisible();
    // The kept run is still in IndexedDB and never ran; Resume must still be offered.
    expect(one("[data-import-status-resume-run]")).not.toBeNull();
  });

  it("resumes a container run using its saved checklist without re-asking the pick dialog or sending unticked companies", async () => {
    answerSends();
    const store = new MemoryRunStore();
    const handle = makeFolderHandle("Applications", [
      makeFolderHandle("Halden Foods", [makeFolderHandle("2025 - Mar 31", [makeFileHandle("a.pdf", "done-a"), makeFileHandle("b.pdf", "left-b")])]),
      makeFolderHandle("Northgate Labs", [makeFolderHandle("2025 - Mar 31", [makeFileHandle("excluded.pdf", "skip-me")])]),
    ]);
    await store.begin(
      {
        id: "run-container",
        batchId: "batch-c1",
        startedAt: Date.now() - 30_000,
        updatedAt: Date.now() - 30_000,
        folderName: "Applications",
        plan: { roots: [{ name: "Applications", kind: "container" }], checklist: { Applications: ["Halden Foods"] } },
        handle,
      },
      [
        { path: "Halden Foods/2025 - Mar 31/a.pdf", size: 6, lastModified: 1_700_000_000_000, state: "done" },
        { path: "Halden Foods/2025 - Mar 31/b.pdf", size: 6, lastModified: 1_700_000_000_000, state: "pending" },
      ]
    );

    const staged: StageFile[] = [];
    await render(ImportPage);
    await expect.poll(() => one("[data-import-page]")).not.toBeNull();
    importUploads.connect({
      filesHere: async (files) => files.map((f) => ({ path: f.path, state: "new" })),
      startBatch: async () => "batch-unexpected" as never,
      uploadUrls: async (count) => Array.from({ length: count }, (_, i) => `https://upload.test/c-${i}`),
      stage: async ({ files }) => {
        staged.push(...files);
        return files.map((f) => ({ path: f.path, outcome: "staged" }));
      },
      recordSkips: async () => ({ recorded: 0 }),
      finish: async () => null,
      reopen: async () => null,
      fetch: (input, init) => globalThis.fetch(input, init),
      store,
      sleep: async () => {},
    });

    await expect.element(page.getByRole("button", { name: "Resume the run (1 file left)" })).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Resume the run (1 file left)" }));
    await expect.poll(() => staged.length).toBe(1);
    expect(one('[data-testid="import-pick-dialog"]')).toBeNull();
    expect(staged.map((f) => f.path)).toEqual(["Halden Foods/2025 - Mar 31/b.pdf"]);
  });
});

// --- 7. Scale: 20,000 queued rows staying responsive ---

describe("scale: 20,000 queued rows staying responsive", () => {
  it("queues 20,000 files without reading more than one group up front and keeps page interactions responsive", async () => {
    const TWENTY_K = 20_000;
    const companies = Array.from({ length: 25 }, (_, i) => ({
      companyKey: `company ${i + 1}`,
      displayName: `Company ${i + 1}`,
      total: 800,
      needsCheck: 0,
      ready: 0,
      beingRead: 800,
      newFiles: 800,
      categories: { unknown: { total: 800, needsCheck: 0, fiscalYears: { "2025": 800 }, newFiles: 800 } },
      company: null,
      isNew: true,
    }));
    __setQueryData("ingestion:sheetTotals", {
      files: TWENTY_K,
      companies: 344,
      needsCheck: 0,
      ready: 0,
      beingRead: TWENTY_K,
      newFiles: TWENTY_K,
      complete: true,
    });
    __setPaginatedRows("ingestion:sheetCompanies", companies, { more: true });
    __setPaginatedRows("ingestion:importHistory", []);

    await render(ImportPage);
    await expect.poll(() => one("[data-import-page]")).not.toBeNull();
    expect(text(one("[data-import-new-filter]"))).toBe("New 20,000");

    // Queue 20,000 planned files into importUploads, pausing on the first group of 25.
    const files: PlannedFile[] = Array.from({ length: TWENTY_K }, (_, i) => {
      const company = `Company ${(i % 344) + 1}`;
      const path = `${company}/2025 - Mar 31/file-${i}.pdf`;
      return { path, file: new File(["x"], `file-${i}.pdf`, { type: "application/pdf", lastModified: 1_700_000_000_000 }) };
    });

    let hashed = 0;
    let releaseGroup0: (() => void) | null = null;
    const store = new MemoryRunStore();
    // Stop cleanly after group 0 flushes so the test does not loop through all 800 groups.
    const stopSentinel = new Error("test-stop-after-group-0");
    store.update = async () => {
      throw stopSentinel;
    };

    importUploads.connect({
      filesHere: async (batch) => {
        await new Promise<void>((resolve) => {
          releaseGroup0 = resolve;
        });
        return batch.map((f) => ({ path: f.path, state: "here" }));
      },
      startBatch: async () => "batch-20k" as never,
      uploadUrls: async () => [],
      stage: async () => [],
      recordSkips: async () => ({ recorded: 0 }),
      finish: async () => null,
      reopen: async () => null,
      fetch: (input, init) => globalThis.fetch(input, init),
      hash: async () => {
        hashed += 1;
        return "a".repeat(64);
      },
      store,
      sleep: async () => {},
    });

    const addPromise = importUploads.add({ files });
    await expect.poll(() => Boolean(releaseGroup0)).toBe(true);
    // Only the first group (25) + prefetched second group (at most 50 total) were read, never 20,000.
    expect(hashed).toBeLessThanOrEqual(50);
    await expect.poll(() => text(one("[data-import-status-text]"))).toBe("Sending 20,000 files. 0 sent so far.");

    // Page stays responsive while 20,000 files are queued: animation frame ticks and controls respond quickly.
    const t0 = performance.now();
    await new Promise((resolve) => requestAnimationFrame(resolve));
    await userEvent.click(page.getByRole("tab", { name: "History" }));
    await expect.poll(() => one("[data-import-history]")).not.toBeNull();
    await userEvent.click(page.getByRole("tab", { name: /^To review/ }));
    await expect.poll(() => one("[data-import-toolbar]")).not.toBeNull();
    const searchInput = one('[data-import-toolbar] input[type="search"]') as HTMLInputElement;
    await userEvent.type(searchInput, "Company 1");
    expect(searchInput.value).toBe("Company 1");
    expect(performance.now() - t0).toBeLessThan(3_000);

    releaseGroup0!();
    await addPromise;
  });
});

// --- 8. Accessibility: screen reader labels on every new control ---

describe("accessibility: screen reader labels on every new control", () => {
  it("provides accessible names and roles on all new controls across Header, StatusLine, PickDialog, SkipsDialog, History, and FilePanel", async () => {
    // 1. Header actions & StatusLine.
    const now = Date.now();
    __setQueryData("ingestion:importActivity", [
      { _id: "b-a11y", source: "page", mine: true, addedByName: "Jordan Ellis", startedAt: now, lastFileAt: now, toSend: 2, sendingDone: true, added: 1, alreadyHere: 0, failed: 1, read: 1, couldNotRead: 0, lastReadAt: now },
    ]);
    await render(ImportPage);
    await expect.poll(() => one("[data-import-page]")).not.toBeNull();
    // Set saved offer after ImportPage's onMount connect() finishes reading the empty MemoryRunStore.
    await Promise.resolve();
    importUploads.saved = {
      left: 3,
      folderName: "Applications",
      handle: null,
      plan: { roots: [{ name: "Applications", kind: "container" }] },
    };

    await userEvent.click(page.getByRole("button", { name: "Add files" }));
    await expect.element(page.getByRole("menuitem", { name: "Files" })).toBeVisible();
    await expect.element(page.getByRole("menuitem", { name: "Folders" })).toBeVisible();
    // Icons inside menu items are decorative and hidden from screen readers.
    for (const svg of all("[data-import-add-menu] svg")) {
      expect(svg.getAttribute("aria-hidden")).toBe("true");
    }
    await userEvent.keyboard("{Escape}");

    // StatusLine live region + buttons + hidden duplicate text.
    const spoken = one("[data-import-status-spoken]")!;
    expect(spoken.getAttribute("role")).toBe("status");
    expect(spoken.getAttribute("aria-live")).toBe("polite");
    expect(one("[data-import-status-text]")?.getAttribute("aria-hidden")).toBe("true");
    await expect.element(page.getByRole("button", { name: "Resume the run (3 files left)" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Forget it" })).toBeVisible();

    // 2. PickDialog controls (company, year, category, checklist checkboxes, Tick all, Clear).
    const mixedRoots: PickRoot[] = [
      containerRoot("Applications", ["Halden Foods", "2024 - Jun 30"]),
      { name: "", kind: "loose", files: [{ path: "notes.pdf", file: new File(["n"], "notes.pdf", { type: "application/pdf" }) }] },
    ];
    const pickView = await render(ImportPickDialog, { open: true, roots: mixedRoots, onDone: () => {} });
    await expect.element(page.getByRole("dialog", { name: "Which company are these files from?" })).toBeVisible();
    expect(one('[data-testid="import-pick-dialog"] input[aria-label="Company"]')).not.toBeNull();
    expect(one('[data-testid="import-pick-dialog"] input[aria-label="Category"]')).not.toBeNull();
    expect(one('[data-testid="import-pick-dialog"] label[for="import-pick-year"]')).not.toBeNull();
    await expect.element(page.getByRole("checkbox", { name: "Halden Foods" })).toBeVisible();
    await expect.element(page.getByRole("checkbox", { name: /2024 - Jun 30.*Looks like a fiscal year folder/ })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Tick all" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Clear" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Cancel" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Sort them later" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Add the files" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Close" })).toBeVisible();
    pickView.unmount();

    // 3. SkipsDialog controls.
    const skipsView = await render(ImportSkipsDialog, {
      open: true,
      entries: [
        { path: "Halden Foods/a.pdf", size: 100, reason: "upload_failed" },
        { path: "Halden Foods/b.pdf", size: 200, reason: "in_deleted", itemId: "item-1" as never },
      ],
      canTryAgain: true,
      onTryAgain: () => {},
    });
    await expect.element(page.getByRole("dialog", { name: "Files not taken in" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Download as CSV" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Try again" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Put back" })).toBeVisible();
    skipsView.unmount();

    // 4. History "Not taken in" column and skips button label (plural count).
    __setPaginatedRows("ingestion:importHistory", [
      { key: "b-many", startedAt: now, source: "page", who: "Jordan Ellis", added: 5, alreadyHere: 0, couldNotRead: 0, notSent: 0, skipped: 5 },
    ]);
    const histView = await render(ImportHistory);
    await expect.element(page.getByRole("columnheader", { name: "Not taken in" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "See the 5 files not taken in" })).toBeVisible();
    histView.unmount();
  });

  it("uses singular grammar in the History skips button screen-reader label when 1 file was not taken in", async () => {
    __setPaginatedRows("ingestion:importHistory", [
      { key: "b-one", startedAt: Date.now(), source: "page", who: "Jordan Ellis", added: 5, alreadyHere: 0, couldNotRead: 0, notSent: 0, skipped: 1 },
    ]);
    await render(ImportHistory);
    await expect.poll(() => one("[data-import-history-skips]")?.getAttribute("aria-label")).toBe("See the 1 file not taken in");
  });
});

// --- Fix round 2: folders Banhall cannot place (F1), folders the walk cannot open (F5) ---

describe("fix round 2: a folder Banhall cannot place, and a folder it cannot open", () => {
  const CLIENTS = [
    { companyKey: "halden foods", displayName: "Halden Foods" },
    { companyKey: "cedarline systems", displayName: "Cedarline Systems" },
  ];

  it("asks which company a picked folder with no fiscal year folders is from, and puts it inside the chosen one (F1)", async () => {
    answerSends();
    vi.stubGlobal("showDirectoryPicker", undefined);
    vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => {});
    __setQueryData("ingestion:searchCanonicalClients", CLIENTS);

    await render(ImportPage);
    await expect.poll(() => one("[data-import-page]")).not.toBeNull();
    pickFolderViaInput(["Financial Info/Invoices/March.pdf"]);

    await expect.element(page.getByRole("heading", { name: "Which company is this folder from?" })).toBeVisible();
    expect(text(one('[data-testid="import-pick-dialog"] header'))).toContain('Banhall cannot tell which company "Financial Info" belongs to.');
    const input = one('[data-testid="import-pick-dialog"] input[aria-label="Company"]') as HTMLInputElement;
    // Its own name is offered, never picked: one click must not make "Financial Info" a company.
    await expect.poll(() => input.value).toBe("");
    await userEvent.click(one("[data-import-pick-done]")!);
    expect(__mutationCalls("ingestion:startImportBatch")).toHaveLength(0);
    await userEvent.click(input);
    await userEvent.type(input, "Halden");
    await userEvent.click(page.getByRole("option", { name: "Halden Foods" }));
    await userEvent.click(one("[data-import-pick-done]")!);

    await expect.poll(() => __mutationCalls("ingestion:finishImportBatch")).toHaveLength(1);
    expect(stagedFiles().map((f) => [f.path, f.context])).toEqual([
      ["Halden Foods/Financial Info/Invoices/March.pdf", { companyName: "Halden Foods" }],
    ]);
  });

  it("sends a new company's own folder once its offered name is picked (F1)", async () => {
    answerSends();
    vi.stubGlobal("showDirectoryPicker", undefined);
    vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => {});
    __setQueryData("ingestion:searchCanonicalClients", CLIENTS);

    await render(ImportPage);
    await expect.poll(() => one("[data-import-page]")).not.toBeNull();
    pickFolderViaInput(["Northgate Labs/Submitted/PD.pdf"]);

    await expect.element(page.getByRole("heading", { name: "Which company is this folder from?" })).toBeVisible();
    const input = one('[data-testid="import-pick-dialog"] input[aria-label="Company"]') as HTMLInputElement;
    await expect.poll(() => input.value).toBe("");
    await userEvent.click(input);
    await userEvent.click(page.getByRole("option", { name: "Northgate Labs" }));
    await expect.poll(() => input.value).toBe("Northgate Labs");
    await userEvent.click(one("[data-import-pick-done]")!);

    await expect.poll(() => __mutationCalls("ingestion:finishImportBatch")).toHaveLength(1);
    expect(stagedFiles().map((f) => [f.path, f.context])).toEqual([["Northgate Labs/Submitted/PD.pdf", { companyName: "Northgate Labs" }]]);
  });

  it("asks nothing for a folder with a known company's name, even with no fiscal year folders (F1)", async () => {
    answerSends();
    vi.stubGlobal("showDirectoryPicker", undefined);
    vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => {});
    __setQueryData("ingestion:searchCanonicalClients", CLIENTS);

    await render(ImportPage);
    await expect.poll(() => one("[data-import-page]")).not.toBeNull();
    pickFolderViaInput(["Cedarline Systems/Submitted/PD.pdf"]);

    await expect.poll(() => __mutationCalls("ingestion:finishImportBatch")).toHaveLength(1);
    expect(one('[data-testid="import-pick-dialog"]')).toBeNull();
    expect(stagedFiles().map((f) => [f.path, f.context ?? null])).toEqual([["Cedarline Systems/Submitted/PD.pdf", null]]);
  });

  it("looks each picked folder up by its own name and picks nothing when several unplaced folders are asked about (review P2-3)", async () => {
    answerSends();
    vi.stubGlobal("showDirectoryPicker", undefined);
    vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => {});
    __setQueryData("ingestion:searchCanonicalClients", CLIENTS);

    await render(ImportPage);
    await expect.poll(() => one("[data-import-page]")).not.toBeNull();
    pickFolderViaInput([
      "Financial Info/02 HaldenFoods 2026-07-31 T1.SO Proofing.pdf",
      "Project 01/Notes.pdf",
    ]);

    await expect.element(page.getByRole("heading", { name: "Which company are these folders from?" })).toBeVisible();
    // Each top folder is looked up by name (the company list itself stops at 20 names).
    const lookups = __clientQueryCalls("ingestion:searchCanonicalClients").map((args) => (args as { text: string }).text);
    expect(lookups).toEqual(expect.arrayContaining(["Financial Info", "Project 01"]));
    // The PD name gives a guess, but two folders may be two companies: nothing is picked for them.
    const input = one('[data-testid="import-pick-dialog"] input[aria-label="Company"]') as HTMLInputElement;
    await userEvent.click(input);
    await expect.element(page.getByRole("option", { name: "Halden Foods" })).toBeVisible();
    expect(input.value).toBe("");
    await userEvent.click(one("[data-import-pick-done]")!);
    expect(__mutationCalls("ingestion:startImportBatch")).toHaveLength(0);
  });

  it("lists a folder the walk cannot open under Not taken in and records it with the run's skips (F5)", async () => {
    answerSends();
    vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => {});
    __setQueryData("ingestion:searchCanonicalClients", CLIENTS);
    const locked: FolderHandle = {
      kind: "directory",
      name: "Audio",
      values() {
        return {
          [Symbol.asyncIterator]() {
            return { next: () => Promise.reject(new DOMException("Not allowed", "NotAllowedError")) };
          },
        };
      },
    };
    const rootHandle = makeFolderHandle("Halden Foods", [
      makeFolderHandle("2025 - Mar 31", [makeFolderHandle("Submitted", [makeFileHandle("PD.pdf", "halden pd")]), locked]),
    ]);
    vi.stubGlobal("showDirectoryPicker", vi.fn(async () => rootHandle));

    await render(ImportPage);
    await expect.poll(() => one("[data-import-page]")).not.toBeNull();
    await userEvent.click(page.getByRole("button", { name: "Add files" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Folders" }));

    await expect.poll(() => __mutationCalls("ingestion:finishImportBatch")).toHaveLength(1);
    expect(stagedFiles().map((f) => f.path)).toEqual(["Halden Foods/2025 - Mar 31/Submitted/PD.pdf"]);
    const recorded = __mutationCalls("ingestion:recordImportSkips").flatMap((call) => (call as { skips: Array<{ path: string; reason: string; detail?: string }> }).skips);
    expect(recorded).toEqual([
      { path: "Halden Foods/2025 - Mar 31/Audio", reason: "unreadable", detail: expect.stringContaining("Could not open this folder") },
    ]);
    const now = Date.now();
    __setQueryData("ingestion:importActivity", [
      { _id: "batch-1", source: "page", mine: true, addedByName: "Jordan Ellis", startedAt: now - 60_000, lastFileAt: now, toSend: 1, sendingDone: true, added: 1, alreadyHere: 0, failed: 0, read: 1, couldNotRead: 0, lastReadAt: now },
    ]);
    await expect.poll(() => text(one("[data-import-status-text]"))).toBe("1 file added. All read. 1 file not taken in.");
  });
});
