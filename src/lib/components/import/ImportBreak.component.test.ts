import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-svelte";
import { page, userEvent } from "vitest/browser";
import ToastHarness from "$lib/test/ToastHarness.svelte";
import SelectInput from "$lib/components/ui/SelectInput.svelte";
import ImportPage from "./ImportPage.svelte";
import ImportPickDialog from "./ImportPickDialog.svelte";
import ImportSkipsDialog from "./ImportSkipsDialog.svelte";
import ImportHistory from "./ImportHistory.svelte";
import { importUploads } from "./importUploads.svelte";
import { MemoryRunStore } from "./importRunStore";
import { readPick, type FileEntryHandle, type FolderHandle, type PickRoot } from "./importPick";
import type { StageFile } from "./importContract";
import type { SkipEntry } from "./importSkips";
import {
  __clientQueryCalls,
  __mutationCalls,
  __resetConvexStub,
  __setMutationHandler,
  __setPaginatedRows,
  __setQueryData,
  __setQueryDataForArgs,
  __setQueryError,
} from "$lib/test/convex-svelte-stub.svelte";
import { __resetAuthState } from "$lib/test/convex-auth-stub";
import { __resetPage, __setPageUrl } from "$lib/test/app-state-stub.svelte";
import { __resetNavigation } from "$lib/test/app-navigation-stub";
import { viewAs } from "$lib/shell/viewAs.svelte";

const one = (selector: string, root: ParentNode = document) => root.querySelector<HTMLElement>(selector);
const all = (selector: string, root: ParentNode = document) => [...root.querySelectorAll<HTMLElement>(selector)];
const text = (node: Element | null | undefined) => (node?.textContent ?? "").replace(/\s+/g, " ").trim();

const TOTALS_EMPTY = { files: 0, companies: 0, needsCheck: 0, ready: 0, beingRead: 0, newFiles: 0, complete: true };

function makeInvalidInputError(message = "These files belong to another upload. Add them again."): Error {
  const err = new Error(message) as Error & { data?: { code: string; message: string } };
  err.data = { code: "INVALID_INPUT", message };
  return err;
}

function answerSends() {
  let batches = 0;
  let urls = 0;
  let stored = 0;
  __setMutationHandler("ingestion:generateImportUploadUrls", (args) =>
    Array.from({ length: (args as { count: number }).count }, () => `https://upload.test/${++urls}`)
  );
  __setMutationHandler("ingestion:startImportBatch", () => `batch-${++batches}`);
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
    const picked = new File([path], path.split("/").pop()!, { type: "application/pdf", lastModified: 1_700_000_000_000 });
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

function makeUnreadableFileHandle(name: string): FileEntryHandle {
  return {
    kind: "file",
    name,
    getFile: async () => {
      throw new DOMException("Locked in OneDrive", "NotReadableError");
    },
  };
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

// --- 1. ImportPage: per-name lookups, unknown folders, resume and walk skips ---

describe("ImportPage: per-name company lookups, unknown folder dialog, resume and walk skips", () => {
  it("looks up each picked top folder by name (recognizing a company past the top 20) and asks about an unknown folder without picking its own name", async () => {
    answerSends();
    // Empty-text list only holds A-C companies, while Zinnia Robotics is returned for its own name lookup.
    __setQueryDataForArgs("ingestion:searchCanonicalClients", { text: "" }, [
      { companyKey: "halden foods", displayName: "Halden Foods" },
    ]);
    __setQueryDataForArgs("ingestion:searchCanonicalClients", { text: "Zinnia Robotics" }, [
      { companyKey: "zinnia robotics", displayName: "Zinnia Robotics" },
    ]);
    __setQueryDataForArgs("ingestion:searchCanonicalClients", { text: "Financial Info" }, []);

    await render(ImportPage);

    // 1) Known company past the 20-name cap: sent straight through with no dialog.
    pickFolderViaInput(["Zinnia Robotics/notes.pdf"]);
    await vi.waitFor(() => expect(stagedFiles().map((f) => f.path)).toEqual(["Zinnia Robotics/notes.pdf"]));
    expect(__clientQueryCalls("ingestion:searchCanonicalClients")).toContainEqual({ text: "Zinnia Robotics" });
    expect(one("[data-testid='import-pick-dialog']")).toBeNull();

    // 2) Unknown folder: dialog asks and offers "Financial Info" without pre-selecting it.
    pickFolderViaInput(["Financial Info/budget.pdf"]);
    await vi.waitFor(() => expect(one("[data-testid='import-pick-dialog']")).not.toBeNull());
    const companyInput = one('input[aria-label="Company"]') as HTMLInputElement;
    expect(companyInput.value).toBe("");

    // Opening the dropdown lists "Financial Info" as an offered choice.
    await userEvent.click(companyInput);
    await vi.waitFor(() => {
      const options = all("[role='option']").map((el) => text(el));
      expect(options).toContain("Financial Info");
    });
  });

  it("picks nothing when two unknown folders are dropped together even if one contains a PD naming a company", async () => {
    answerSends();
    __setQueryDataForArgs("ingestion:searchCanonicalClients", { text: "Project Alpha" }, []);
    __setQueryDataForArgs("ingestion:searchCanonicalClients", { text: "Project Beta" }, []);

    await render(ImportPage);
    pickFolderViaInput([
      "Project Alpha/01 Halden Foods 2025-03-31 S1.DW SensorStudy.pdf",
      "Project Beta/notes.pdf",
    ]);

    await vi.waitFor(() => expect(one("[data-testid='import-pick-dialog']")).not.toBeNull());
    expect(text(one("[data-testid='import-pick-dialog']"))).toContain("Which company are these folders from?");
    const companyInput = one('input[aria-label="Company"]') as HTMLInputElement;
    // Wait a tick for the dialog's $effect to run after clientsQ.data is ready.
    await vi.waitFor(() => expect(one("[data-testid='import-pick-dialog']")).not.toBeNull());
    expect(companyInput.value).toBe("");
  });

  it("resumes an unknown-folder run started by another admin in a new batch, keeping the saved company answer even if the folder name is now a known company", async () => {
    answerSends();
    __setMutationHandler("ingestion:reopenImportBatch", () => {
      throw makeInvalidInputError();
    });
    // Now "Financial Info" is a known company in Banhall, yet withSavedKinds must keep it as "unknown" from the saved plan.
    __setQueryDataForArgs("ingestion:searchCanonicalClients", { text: "Financial Info" }, [
      { companyKey: "financial info", displayName: "Financial Info" },
    ]);

    const doneFile = makeFileHandle("done.pdf", "done-body", 1_700_000_000_000);
    const leftFile = makeFileHandle("left.pdf", "left-body", 1_700_000_000_000);
    const handle = makeFolderHandle("Financial Info", [doneFile, leftFile]);

    const store = new MemoryRunStore();
    await store.begin(
      {
        id: "run-admin-a",
        batchId: "batch-other-admin",
        startedAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
        folderName: "Financial Info",
        plan: {
          roots: [{ name: "Financial Info", kind: "unknown" }],
          answer: { companyName: "Halden Foods", fiscalYearLabel: "2025 - Mar 31", category: null },
        },
        handle,
      },
      [
        {
          path: "Halden Foods/2025 - Mar 31/Financial Info/done.pdf",
          size: "done-body".length,
          lastModified: 1_700_000_000_000,
          state: "done",
        },
        {
          path: "Halden Foods/2025 - Mar 31/Financial Info/left.pdf",
          size: "left-body".length,
          lastModified: 1_700_000_000_000,
          state: "pending",
        },
      ]
    );
    importUploads.connect({
      filesHere: async () => [],
      startBatch: async () => "batch-ignored" as never,
      uploadUrls: async () => [],
      stage: async () => [],
      recordSkips: async () => null,
      finish: async () => null,
      reopen: async () => null,
      fetch: globalThis.fetch,
      store,
    });

    await render(ImportPage);
    await vi.waitFor(() => expect(one("[data-import-status-resume-run]")).not.toBeNull());
    await userEvent.click(one("[data-import-status-resume-run]")!);

    await vi.waitFor(() =>
      expect(stagedFiles().map((f) => f.path)).toEqual(["Halden Foods/2025 - Mar 31/Financial Info/left.pdf"])
    );
    expect(stagedFiles()[0]!.context).toEqual({ companyName: "Halden Foods", fiscalYearLabel: "2025 - Mar 31" });
    expect(__mutationCalls("ingestion:reopenImportBatch")).toHaveLength(1);
    expect(__mutationCalls("ingestion:startImportBatch")).toHaveLength(1);
    expect(one("[data-testid='import-pick-dialog']")).toBeNull();
  });

  it("records unreadable walk skips on Resume instead of dropping them and clearing the saved run", async () => {
    answerSends();
    const doneBody = "already-uploaded";
    const handle = makeFolderHandle("Halden Foods", [
      makeFolderHandle("2025 - Mar 31", [
        makeFileHandle("Done.pdf", doneBody, 1_700_000_000_000),
        makeUnreadableFileHandle("Locked.pdf"),
      ]),
    ]);

    const store = new MemoryRunStore();
    await store.begin(
      {
        id: "run-resume-walk-skip",
        batchId: "batch-prev",
        startedAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
        folderName: "Halden Foods",
        plan: { roots: [{ name: "Halden Foods", kind: "company" }] },
        handle,
      },
      [
        {
          path: "Halden Foods/2025 - Mar 31/Done.pdf",
          size: doneBody.length,
          lastModified: 1_700_000_000_000,
          state: "done",
        },
        {
          path: "Halden Foods/2025 - Mar 31/Locked.pdf",
          size: 2048,
          lastModified: 1_700_000_000_000,
          state: "pending",
        },
      ]
    );
    importUploads.connect({
      filesHere: async () => [],
      startBatch: async () => "batch-ignored" as never,
      uploadUrls: async () => [],
      stage: async () => [],
      recordSkips: async () => null,
      finish: async () => null,
      reopen: async () => null,
      fetch: globalThis.fetch,
      store,
    });

    await render(ImportPage);
    await vi.waitFor(() => expect(one("[data-import-status-resume-run]")).not.toBeNull());
    await userEvent.click(one("[data-import-status-resume-run]")!);

    // Wait for walk + resume add to finish (store cleared or skips populated).
    await vi.waitFor(async () => {
      expect(importUploads.found).toBeNull();
      expect(importUploads.busy).toBe(false);
      expect((await store.load()) === null || importUploads.skips.length > 0).toBe(true);
    });

    expect(importUploads.skips.map((s) => [s.path, s.reason])).toContainEqual([
      "Halden Foods/2025 - Mar 31/Locked.pdf",
      "unreadable",
    ]);
    // The file that could not be opened is still to send: the run stays kept and
    // Resume is offered again (review round 3, P2-1), so the folder need not be read again.
    const kept = await store.load();
    expect(kept?.files.find((f) => f.path === "Halden Foods/2025 - Mar 31/Locked.pdf")?.state).toBe("pending");
    await vi.waitFor(() => expect(one("[data-import-status-resume-run]")).not.toBeNull());
  });

  it("reports walk skips when every file in the kept folder fails to open on Resume", async () => {
    answerSends();
    let walkFinished = false;
    const handle = makeFolderHandle("Halden Foods", [
      {
        kind: "file",
        name: "Only.pdf",
        getFile: async () => {
          walkFinished = true;
          throw new DOMException("Locked in OneDrive", "NotReadableError");
        },
      },
    ]);

    const store = new MemoryRunStore();
    await store.begin(
      {
        id: "run-all-unreadable",
        batchId: "batch-prev",
        startedAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
        folderName: "Halden Foods",
        plan: { roots: [{ name: "Halden Foods", kind: "company" }] },
        handle,
      },
      [
        {
          path: "Halden Foods/Only.pdf",
          size: 512,
          lastModified: 1_700_000_000_000,
          state: "pending",
        },
      ]
    );
    importUploads.connect({
      filesHere: async () => [],
      startBatch: async () => "batch-ignored" as never,
      uploadUrls: async () => [],
      stage: async () => [],
      recordSkips: async () => null,
      finish: async () => null,
      reopen: async () => null,
      fetch: globalThis.fetch,
      store,
    });

    await render(ImportPage);
    await vi.waitFor(() => expect(one("[data-import-status-resume-run]")).not.toBeNull());
    await userEvent.click(one("[data-import-status-resume-run]")!);

    await vi.waitFor(() => {
      expect(walkFinished).toBe(true);
      expect(importUploads.found).toBeNull();
      expect(importUploads.busy).toBe(false);
    });
    await Promise.resolve();

    expect(importUploads.skips.map((s) => [s.path, s.reason])).toContainEqual([
      "Halden Foods/Only.pdf",
      "unreadable",
    ]);
    // Nothing could be opened (OneDrive paused): the run stays kept, Resume comes back (review round 3, P2-1).
    await vi.waitFor(async () => expect((await store.load())?.files.map((f) => f.state)).toEqual(["pending"]));
    await vi.waitFor(() => expect(one("[data-import-status-resume-run]")).not.toBeNull());
  });
});

// --- 2. ImportPickDialog: unknown folder offering, multi-folder, errors ---

describe("ImportPickDialog: unknown folder offering, multiple folders, query error and invalid names", () => {
  it("matches PD company guesses only against existing companies, never auto-picking the unknown folder's own name", async () => {
    __setQueryData("ingestion:searchCanonicalClients", [
      { companyKey: "northgate labs inc.", displayName: "Northgate Labs Inc." },
    ]);
    const roots = readPick(
      [
        {
          path: "Lab/01 Northgate Labs 2025-03-31 S1.DW SensorStudy.pdf",
          file: new File(["x"], "01 Northgate Labs 2025-03-31 S1.DW SensorStudy.pdf"),
        },
      ],
      []
    );
    expect(roots[0]!.kind).toBe("unknown");

    await render(ImportPickDialog, { open: true, roots, onDone: vi.fn() });
    await vi.waitFor(() => {
      const input = one('input[aria-label="Company"]') as HTMLInputElement;
      expect(input.value).not.toBe("");
    });

    const input = one('input[aria-label="Company"]') as HTMLInputElement;
    expect(input.value).toBe("Northgate Labs Inc.");
  });

  it("offers the unknown folder's own name but never picks it, even when the PD names give that same company", async () => {
    // Zinnia Robotics is no company Banhall has (the list holds Halden, Cedarline and Northgate).
    const roots = readPick(
      [
        {
          path: "Zinnia Robotics/01 Zinnia Robotics 2025-03-31 S1.DW SensorStudy.pdf",
          file: new File(["z"], "01 Zinnia Robotics 2025-03-31 S1.DW SensorStudy.pdf"),
        },
      ],
      []
    );
    expect(roots[0]!.kind).toBe("unknown");

    const onDone = vi.fn();
    await render(ImportPickDialog, { open: true, roots, onDone });
    await vi.waitFor(() => expect(one('input[aria-label="Company"]')).not.toBeNull());
    // Let the dialog's effects run with the company list loaded.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((one('input[aria-label="Company"]') as HTMLInputElement).value).toBe("");

    // Nothing picked: Add the files asks for a company instead of filing it under its own folder's name.
    await userEvent.click(one("[data-import-pick-done]")!);
    expect(onDone).not.toHaveBeenCalled();
    expect(one("[role='alert']")).not.toBeNull();

    await userEvent.click(one('input[aria-label="Company"]')!);
    await vi.waitFor(() => expect(all("[role='option']").map((el) => text(el))).toContain("Zinnia Robotics"));
  });

  it("picks nothing when multiple unknown folders are dropped alongside a fiscal year folder", async () => {
    const roots = readPick(
      [
        { path: "2025 - Mar 31/summary.pdf", file: new File(["a"], "summary.pdf") },
        {
          path: "Project Alpha/01 Halden Foods 2025-03-31 S1.DW SensorStudy.pdf",
          file: new File(["b"], "01 Halden Foods 2025-03-31 S1.DW SensorStudy.pdf"),
        },
        { path: "Project Beta/notes.pdf", file: new File(["c"], "notes.pdf") },
      ],
      []
    );
    expect(roots.filter((r) => r.kind === "unknown")).toHaveLength(2);

    await render(ImportPickDialog, { open: true, roots, onDone: vi.fn() });
    await vi.waitFor(() => expect(one('input[aria-label="Company"]')).not.toBeNull());

    const input = one('input[aria-label="Company"]') as HTMLInputElement;
    expect(input.value).toBe("");
  });

  it("still offers the unknown folder's own name in the dropdown when searchCanonicalClients fails to load", async () => {
    __setQueryData("ingestion:searchCanonicalClients", undefined);
    __setQueryError("ingestion:searchCanonicalClients", new Error("Temporary query error"));

    const roots: PickRoot[] = readPick(
      [{ path: "Cedarline Systems/notes.pdf", file: new File(["x"], "notes.pdf") }],
      []
    );
    await render(ImportPickDialog, { open: true, roots, onDone: vi.fn() });

    const input = one('input[aria-label="Company"]') as HTMLInputElement;
    await userEvent.click(input);
    await vi.waitFor(() => {
      const options = all("[role='option']").map((el) => text(el));
      expect(options).toContain("Cedarline Systems");
    });
  });

  it("rejects dot-only company names like '..' instead of letting them submit and silently drop company context", async () => {
    const onDone = vi.fn();
    const roots = readPick([{ path: "2025 - Mar 31/PD.pdf", file: new File(["x"], "PD.pdf") }], []);

    await render(ImportPickDialog, { open: true, roots, onDone });
    const input = one('input[aria-label="Company"]') as HTMLInputElement;
    await userEvent.click(input);
    await userEvent.type(input, "..");
    await userEvent.keyboard("{Enter}");
    await userEvent.click(one("[data-import-pick-done]")!);

    expect(onDone).not.toHaveBeenCalled();
    expect(one("[role='alert']")).not.toBeNull();
  });
});

// --- 3. ImportSkipsDialog: Put back result, load error and reopen state ---

describe("ImportSkipsDialog: Put back result, load error and state across reopens", () => {
  it("keeps Put back button and shows error toast when restoreItems skips the id, marks Put back when changedIds includes it, and omits '0 files' on load error", async () => {
    let call = 0;
    __setMutationHandler("ingestion:restoreItems", () => {
      call += 1;
      if (call === 1) return { changedIds: [], skipped: [{ id: "item-1", reason: "removed_in_onedrive" }] };
      return { changedIds: ["item-1"], skipped: [] };
    });

    await render(ToastHarness);
    const entries: SkipEntry[] = [
      { path: "Halden Foods/2025 - Mar 31/PD.pdf", size: 1024, reason: "in_deleted", itemId: "item-1" as never },
    ];
    const first = await render(ImportSkipsDialog, { open: true, entries });

    // First click: server skipped it -> button stays and toast explains why.
    await userEvent.click(one("[data-import-skip-put-back]")!);
    await vi.waitFor(() => expect(text(document.body)).toContain("removed in OneDrive"));
    expect(one("[data-import-skip-put-back]")).not.toBeNull();

    // Second click: server restored it -> button replaced by "Put back" text.
    await userEvent.click(one("[data-import-skip-put-back]")!);
    await vi.waitFor(() => expect(one("[data-import-skip-put-back]")).toBeNull());
    expect(text(one("[data-import-skip='in_deleted']"))).toContain("Put back");
    first.unmount();

    // Server-backed dialog with a load error: no "0 files" in description.
    __setQueryError("ingestion:importSkips", new Error("Server unavailable"));
    await render(ImportSkipsDialog, { open: true, entries: null, batchId: "batch-err" as never });
    const dialogText = text(one("[data-testid='import-skips-dialog']"));
    expect(dialogText).toContain("The list could not be loaded.");
    expect(dialogText).not.toContain("0 files");
  });

  it("resets Put back state when the dialog closes and reopens for a new run with the same itemId back on Deleted", async () => {
    __setMutationHandler("ingestion:restoreItems", () => ({ changedIds: ["item-1"], skipped: [] }));
    const entries: SkipEntry[] = [
      { path: "Halden Foods/2025 - Mar 31/PD.pdf", size: 1024, reason: "in_deleted", itemId: "item-1" as never },
    ];

    const view = await render(ImportSkipsDialog, { open: true, entries });
    await userEvent.click(one("[data-import-skip-put-back]")!);
    await vi.waitFor(() => expect(one("[data-import-skip-put-back]")).toBeNull());

    // Close the dialog, then reopen for a later run where item-1 was deleted again and skipped as in_deleted.
    await view.rerender({ open: false, entries: [] });
    await view.rerender({ open: true, entries: [{ ...entries[0]! }] });

    expect(one("[data-import-skip-put-back]")).not.toBeNull();
  });
});

// --- 4. SelectInput: keyboard add ---

describe("SelectInput: keyboard add", () => {
  it("adds a non-matching typed option on Enter and fires onCreate once on a mouse click of Add", async () => {
    const onCreate = vi.fn();
    await render(SelectInput, {
      items: [{ value: "Halden Foods", label: "Halden Foods" }],
      value: "",
      ariaLabel: "Company",
      onCreate,
    });

    const input = one('input[aria-label="Company"]') as HTMLInputElement;
    await userEvent.click(input);
    await userEvent.type(input, "Zinnia Robotics");
    await userEvent.keyboard("{Enter}");
    expect(onCreate).toHaveBeenCalledTimes(1);
    expect(onCreate).toHaveBeenCalledWith("Zinnia Robotics");

    await userEvent.click(input);
    await userEvent.type(input, "Northgate Labs");
    const addBtn = all("button").find((b) => text(b).includes("Northgate Labs"));
    expect(addBtn).toBeDefined();
    await userEvent.click(addBtn!);
    expect(onCreate).toHaveBeenCalledTimes(2);
    expect(onCreate).toHaveBeenLastCalledWith("Northgate Labs");
  });

  it("lets a keyboard-only user navigate to and activate '+ Add' when the typed name is a prefix of an existing option", async () => {
    const onCreate = vi.fn();
    await render(SelectInput, {
      items: [{ value: "Halden Foods", label: "Halden Foods" }],
      value: "",
      ariaLabel: "Company",
      onCreate,
    });

    const input = one('input[aria-label="Company"]') as HTMLInputElement;
    input.focus();
    await userEvent.type(input, "Halden");
    // Wait for both the existing match and the "+ Add" choice to render.
    await vi.waitFor(() => expect(all("button, [role='option']").some((el) => text(el).includes("Add"))).toBe(true));

    // Move past "Halden Foods" to "+ Add 'Halden'" using ArrowDown and press Enter.
    await userEvent.keyboard("{ArrowDown}{ArrowDown}{Enter}");
    expect(onCreate).toHaveBeenCalledWith("Halden");
  });
});

// --- 5. ImportHistory: skips aria-label ---

describe("ImportHistory: skips aria-label singular and plural", () => {
  it("uses singular '1 file', plural '2 files' and formatted '1,250 files' in the History skips button aria-label, and no button for 0", async () => {
    const now = Date.now();
    __setPaginatedRows("ingestion:importHistory", [
      { key: "b-0", source: "page", startedAt: now - 1000, who: "Dana Whitlock", added: 5, notSent: 0, alreadyHere: 0, couldNotRead: 0, skipped: 0 },
      { key: "b-1", source: "page", startedAt: now - 2000, who: "Dana Whitlock", added: 5, notSent: 0, alreadyHere: 0, couldNotRead: 0, skipped: 1 },
      { key: "b-2", source: "page", startedAt: now - 3000, who: "Sam Okafor", added: 5, notSent: 0, alreadyHere: 0, couldNotRead: 0, skipped: 2 },
      { key: "b-3", source: "uploader", startedAt: now - 4000, who: null, added: 5, notSent: 0, alreadyHere: 0, couldNotRead: 0, skipped: 1250 },
    ]);

    await render(ImportHistory);
    const buttons = all("[data-import-history-skips]");
    expect(buttons).toHaveLength(3);
    expect(buttons.map((b) => b.getAttribute("aria-label"))).toEqual([
      "See the 1 file not taken in",
      "See the 2 files not taken in",
      "See the 1,250 files not taken in",
    ]);
  });
});
