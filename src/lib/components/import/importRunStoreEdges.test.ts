import { afterEach, describe, expect, it, vi } from "vitest";
import type { ImportSkipReason } from "./importContract";
import {
  defaultRunStore,
  doneKeys,
  fileKey,
  IndexedDbRunStore,
  MemoryRunStore,
  stillToDo,
  type SavedFile,
  type SavedRun,
} from "./importRunStore";
import { ADD_AGAIN_DETAIL } from "./importUploads.svelte";

// Note: importUploads.svelte uses Svelte 5 $state runes at module evaluation.
vi.hoisted(() => {
  const g = globalThis as Record<string, unknown>;
  if (typeof g.$state !== "function") {
    const state = <T>(v: T) => v;
    g.$state = Object.assign(state, { raw: <T>(v: T) => v });
  }
});

function makeRun(overrides: Partial<SavedRun> = {}): SavedRun {
  return {
    id: "run-1",
    batchId: "batch-1",
    startedAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    folderName: "Halden Foods",
    plan: { roots: [{ name: "Halden Foods", kind: "company" }] },
    ...overrides,
  };
}

function makeSaved(
  path: string,
  state: SavedFile["state"],
  overrides: Partial<SavedFile> = {}
): SavedFile {
  return {
    path,
    size: 128,
    lastModified: 1_700_000_000_000,
    state,
    ...overrides,
  };
}

type FakeIdbBehavior = {
  openSyncError?: unknown;
  openAsyncError?: unknown;
  openFailOnce?: unknown;
  txError?: unknown;
  txAbortError?: unknown;
  readError?: unknown;
  /** An older tab holds the store open: the open is blocked and never succeeds. */
  blocked?: boolean;
};

/**
 * Minimal in-memory IDBFactory stub for exercising IndexedDbRunStore without
 * a browser or external dependency.
 */
function createFakeIndexedDb(behavior: FakeIdbBehavior = {}) {
  const stores = new Map<string, Map<string, unknown>>();
  const keyPaths = new Map<string, string | undefined>();
  let openCalls = 0;

  function fireReq<T>(req: Record<string, unknown>, value: T, error?: unknown) {
    queueMicrotask(() => {
      if (error !== undefined) {
        req.error = error;
        (req.onerror as (() => void) | undefined)?.();
      } else {
        req.result = value;
        (req.onsuccess as (() => void) | undefined)?.();
      }
    });
  }

  function makeDb() {
    const objectStoreNames = {
      contains: (name: string) => stores.has(name),
    };
    const db = {
      objectStoreNames,
      createObjectStore: (name: string, opts?: { keyPath?: string }) => {
        stores.set(name, new Map());
        keyPaths.set(name, opts?.keyPath);
        return {};
      },
      transaction: (_names: string[], mode: string) => {
        if (behavior.txError !== undefined) throw behavior.txError;
        let aborted = false;
        let scheduled = false;
        let pending = 0;
        const tx: Record<string, unknown> = {
          error: null as unknown,
          oncomplete: undefined as (() => void) | undefined,
          onerror: undefined as (() => void) | undefined,
          onabort: undefined as (() => void) | undefined,
          abort: () => {
            aborted = true;
            queueMicrotask(() => {
              (tx.onabort as (() => void) | undefined)?.();
            });
          },
          objectStore: (name: string) => {
            const map = stores.get(name)!;
            const kp = keyPaths.get(name);
            const scheduleComplete = () => {
              if (scheduled) return;
              scheduled = true;
              queueMicrotask(() => {
                // Wait for any in-flight requests to settle first.
                queueMicrotask(() => {
                  if (aborted) return;
                  if (behavior.txAbortError !== undefined && mode === "readwrite") {
                    tx.error = behavior.txAbortError;
                    (tx.onabort as (() => void) | undefined)?.();
                    return;
                  }
                  if (pending === 0) (tx.oncomplete as (() => void) | undefined)?.();
                });
              });
            };
            return {
              get: (key: string) => {
                const req: Record<string, unknown> = {};
                pending += 1;
                fireReq(req, map.get(key), behavior.readError);
                queueMicrotask(() => {
                  pending -= 1;
                  scheduleComplete();
                });
                return req;
              },
              getAll: () => {
                const req: Record<string, unknown> = {};
                pending += 1;
                fireReq(req, [...map.values()], behavior.readError);
                queueMicrotask(() => {
                  pending -= 1;
                  scheduleComplete();
                });
                return req;
              },
              put: (value: Record<string, unknown>, key?: string) => {
                const k = kp ? String(value[kp]) : String(key);
                if (behavior.txAbortError === undefined) map.set(k, structuredClone(value));
                scheduleComplete();
                return {};
              },
              clear: () => {
                if (behavior.txAbortError === undefined) map.clear();
                scheduleComplete();
                return {};
              },
            };
          },
        };
        return tx;
      },
    };
    return db;
  }

  const factory = {
    open: (_name: string, _version: number) => {
      openCalls += 1;
      if (behavior.openSyncError !== undefined) throw behavior.openSyncError;
      const req: Record<string, unknown> = {};
      queueMicrotask(() => {
        if (behavior.openFailOnce !== undefined && openCalls === 1) {
          req.error = behavior.openFailOnce;
          (req.onerror as (() => void) | undefined)?.();
          return;
        }
        if (behavior.openAsyncError !== undefined) {
          req.error = behavior.openAsyncError;
          (req.onerror as (() => void) | undefined)?.();
          return;
        }
        if (behavior.blocked) {
          (req.onblocked as (() => void) | undefined)?.();
          return;
        }
        const db = makeDb();
        req.result = db;
        (req.onupgradeneeded as (() => void) | undefined)?.();
        (req.onsuccess as (() => void) | undefined)?.();
      });
      return req;
    },
  };

  return { factory, getOpenCalls: () => openCalls };
}

describe("fileKey, stillToDo, and doneKeys", () => {
  it("distinguishes files by path, size, and lastModified including 0-byte files", () => {
    const base = fileKey({ path: "Halden Foods/2026 - Jul 31/PD.pdf", size: 0, lastModified: 100 });
    const diffSize = fileKey({ path: "Halden Foods/2026 - Jul 31/PD.pdf", size: 1, lastModified: 100 });
    const diffTime = fileKey({ path: "Halden Foods/2026 - Jul 31/PD.pdf", size: 0, lastModified: 101 });
    const diffPath = fileKey({ path: "Cedarline Systems/2026 - Jul 31/PD.pdf", size: 0, lastModified: 100 });
    expect(new Set([base, diffSize, diffTime, diffPath]).size).toBe(4);
  });

  it("classifies every SavedFile state and every ImportSkipReason for resume", () => {
    expect(stillToDo(makeSaved("Halden Foods/a.pdf", "pending"))).toBe(true);
    expect(stillToDo(makeSaved("Halden Foods/b.pdf", "done"))).toBe(false);
    expect(stillToDo(makeSaved("Halden Foods/c.pdf", "skipped"))).toBe(false);

    const retryable: ImportSkipReason[] = ["unreadable", "read_failed", "upload_failed", "refused"];
    for (const reason of retryable) {
      expect(stillToDo(makeSaved("Halden Foods/r.pdf", "skipped", { reason })), reason).toBe(true);
    }
    expect(
      stillToDo(makeSaved("Halden Foods/r.pdf", "skipped", { reason: "unreadable", detail: ADD_AGAIN_DETAIL }))
    ).toBe(true);

    const terminal: ImportSkipReason[] = ["file_type", "too_large", "empty", "junk", "in_deleted", "excluded_folder"];
    for (const reason of terminal) {
      expect(stillToDo(makeSaved("Halden Foods/t.pdf", "skipped", { reason })), reason).toBe(false);
    }
  });

  it("puts done and non-retryable skipped files in doneKeys, excluding pending and retryable ones", () => {
    const files: SavedFile[] = [
      makeSaved("Northgate Labs/done.pdf", "done"),
      makeSaved("Northgate Labs/deleted.pdf", "skipped", { reason: "in_deleted" }),
      makeSaved("Northgate Labs/wrong.png", "skipped", { reason: "file_type" }),
      makeSaved("Northgate Labs/pending.pdf", "pending"),
      makeSaved("Northgate Labs/failed.pdf", "skipped", { reason: "upload_failed" }),
      makeSaved("Northgate Labs/refused.pdf", "skipped", { reason: "refused", detail: "hash" }),
      makeSaved("Northgate Labs/unreadable.pdf", "skipped", { reason: "unreadable" }),
    ];
    const keys = doneKeys(files);
    expect(keys.has(fileKey(files[0]!))).toBe(true);
    expect(keys.has(fileKey(files[1]!))).toBe(true);
    expect(keys.has(fileKey(files[2]!))).toBe(true);
    expect(keys.has(fileKey(files[3]!))).toBe(false);
    expect(keys.has(fileKey(files[4]!))).toBe(false);
    expect(keys.has(fileKey(files[5]!))).toBe(false);
    expect(keys.has(fileKey(files[6]!))).toBe(false);
  });
});

describe("MemoryRunStore lifecycle and isolation", () => {
  it("returns defensive copies on load and ignores update before begin or after clear", async () => {
    const store = new MemoryRunStore();
    await store.update({ batchId: "batch-ghost" }, [makeSaved("Halden Foods/a.pdf", "done")]);
    expect(await store.load()).toBeNull();

    const run = makeRun({ batchId: null });
    await store.begin(run, [makeSaved("Halden Foods/a.pdf", "pending")]);
    const first = await store.load();
    expect(first?.run.batchId).toBeNull();
    first!.run.folderName = "Mutated";
    first!.files[0]!.state = "done";

    const second = await store.load();
    expect(second?.run.folderName).toBe("Halden Foods");
    expect(second?.files[0]?.state).toBe("pending");

    await store.clear();
    await store.update({ updatedAt: 999 }, [makeSaved("Halden Foods/a.pdf", "done")]);
    expect(await store.load()).toBeNull();
  });

  it("keeps distinct files that share a path when one fails and the other finishes", async () => {
    const store = new MemoryRunStore();
    const older = makeSaved("Halden Foods/2025 - Jun 30/PD.pdf", "pending", { size: 100, lastModified: 1000 });
    const newer = makeSaved("Halden Foods/2025 - Jun 30/PD.pdf", "pending", { size: 250, lastModified: 2000 });
    await store.begin(makeRun(), [older, newer]);
    await store.update({ updatedAt: 2 }, [
      { ...older, state: "skipped", reason: "upload_failed" },
      { ...newer, state: "done", hash: "a".repeat(64) },
    ]);
    const kept = await store.load();
    expect(kept?.files).toHaveLength(2);
    expect(kept?.files.filter(stillToDo)).toHaveLength(1);
    expect(doneKeys(kept?.files ?? []).has(fileKey(newer))).toBe(true);
    expect(doneKeys(kept?.files ?? []).has(fileKey(older))).toBe(false);
  });
});

describe("IndexedDbRunStore normal and private-window failure paths", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("defaultRunStore picks MemoryRunStore when indexedDB is missing and IndexedDbRunStore when present", () => {
    vi.stubGlobal("indexedDB", undefined);
    expect(defaultRunStore()).toBeInstanceOf(MemoryRunStore);

    const { factory } = createFakeIndexedDb();
    vi.stubGlobal("indexedDB", factory);
    expect(defaultRunStore()).toBeInstanceOf(IndexedDbRunStore);
  });

  it("round-trips begin, load, update, clear, and aborts update on empty store", async () => {
    const { factory } = createFakeIndexedDb();
    vi.stubGlobal("indexedDB", factory);
    const store = new IndexedDbRunStore();

    expect(await store.load()).toBeNull();
    // update before begin aborts cleanly without inserting
    await store.update({ updatedAt: 50 }, [makeSaved("Cedarline Systems/a.pdf", "done")]);
    expect(await store.load()).toBeNull();

    await store.begin(makeRun({ id: "r-idb", batchId: "batch-idb" }), [
      makeSaved("Cedarline Systems/a.pdf", "pending"),
      makeSaved("Cedarline Systems/b.pdf", "pending"),
    ]);
    await store.update({ updatedAt: 99 }, [makeSaved("Cedarline Systems/a.pdf", "done", { hash: "b".repeat(64) })]);

    const loaded = await store.load();
    expect(loaded?.run).toMatchObject({ id: "r-idb", batchId: "batch-idb", updatedAt: 99 });
    expect(loaded?.files.find((f) => f.path === "Cedarline Systems/a.pdf")?.state).toBe("done");
    expect(loaded?.files.find((f) => f.path === "Cedarline Systems/b.pdf")?.state).toBe("pending");

    await store.clear();
    expect(await store.load()).toBeNull();
  });

  it("fails quietly when indexedDB is undefined even if IndexedDbRunStore is constructed directly", async () => {
    vi.stubGlobal("indexedDB", undefined);
    const store = new IndexedDbRunStore();
    await expect(store.begin(makeRun(), [makeSaved("Halden Foods/a.pdf", "pending")])).resolves.toBeUndefined();
    await expect(store.load()).resolves.toBeNull();
    await expect(store.update({ updatedAt: 2 }, [])).resolves.toBeUndefined();
    await expect(store.clear()).resolves.toBeUndefined();
  });

  it("fails quietly in a private window where indexedDB.open throws SecurityError synchronously", async () => {
    const { factory } = createFakeIndexedDb({
      openSyncError: new DOMException("The operation is insecure.", "SecurityError"),
    });
    vi.stubGlobal("indexedDB", factory);
    const store = new IndexedDbRunStore();

    await expect(store.begin(makeRun(), [makeSaved("Halden Foods/a.pdf", "pending")])).resolves.toBeUndefined();
    await expect(store.load()).resolves.toBeNull();
    await expect(store.update({ updatedAt: 2 }, [makeSaved("Halden Foods/a.pdf", "done")])).resolves.toBeUndefined();
    await expect(store.clear()).resolves.toBeUndefined();
  });

  it("goes ahead unsaved instead of waiting when an older Import tab blocks the upgrade (review P2-1)", async () => {
    const { factory } = createFakeIndexedDb({ blocked: true });
    vi.stubGlobal("indexedDB", factory);
    const store = new IndexedDbRunStore();

    await expect(store.begin(makeRun(), [makeSaved("Halden Foods/a.pdf", "pending")])).resolves.toBeUndefined();
    await expect(store.load()).resolves.toBeNull();
    await expect(store.clear()).resolves.toBeUndefined();
  });

  it("fails quietly when indexedDB.open rejects asynchronously via onerror", async () => {
    const { factory } = createFakeIndexedDb({
      openAsyncError: new DOMException("Internal error opening backing store.", "InvalidStateError"),
    });
    vi.stubGlobal("indexedDB", factory);
    const store = new IndexedDbRunStore();

    await expect(store.load()).resolves.toBeNull();
    await expect(store.begin(makeRun(), [])).resolves.toBeUndefined();
    await expect(store.update({ updatedAt: 3 }, [])).resolves.toBeUndefined();
    await expect(store.clear()).resolves.toBeUndefined();
  });

  it("fails quietly on QuotaExceededError transaction abort and read errors", async () => {
    const { factory: quotaFactory } = createFakeIndexedDb({
      txAbortError: new DOMException("Quota exceeded", "QuotaExceededError"),
    });
    vi.stubGlobal("indexedDB", quotaFactory);
    const quotaStore = new IndexedDbRunStore();
    await expect(quotaStore.begin(makeRun(), [makeSaved("Northgate Labs/big.pdf", "pending")])).resolves.toBeUndefined();
    await expect(quotaStore.load()).resolves.toBeNull();

    const { factory: txThrowFactory } = createFakeIndexedDb({
      txError: new DOMException("Closing", "InvalidStateError"),
    });
    vi.stubGlobal("indexedDB", txThrowFactory);
    const txThrowStore = new IndexedDbRunStore();
    await expect(txThrowStore.load()).resolves.toBeNull();
    await expect(txThrowStore.clear()).resolves.toBeUndefined();

    const { factory: readErrFactory } = createFakeIndexedDb({
      readError: new DOMException("Read failed", "UnknownError"),
    });
    vi.stubGlobal("indexedDB", readErrFactory);
    const readErrStore = new IndexedDbRunStore();
    await expect(readErrStore.load()).resolves.toBeNull();
  });

  it("recovers on a later call after a transient indexedDB.open failure", async () => {
    const { factory, getOpenCalls } = createFakeIndexedDb({
      openFailOnce: new DOMException("Temporary lock", "UnknownError"),
    });
    vi.stubGlobal("indexedDB", factory);
    const store = new IndexedDbRunStore();

    // First call hits the transient error and returns null quietly.
    expect(await store.load()).toBeNull();
    // Second call should re-open and persist normally.
    await store.begin(makeRun({ id: "recovered" }), [makeSaved("Halden Foods/ok.pdf", "pending")]);
    const loaded = await store.load();
    expect(getOpenCalls()).toBeGreaterThanOrEqual(2);
    expect(loaded?.run.id).toBe("recovered");
    expect(loaded?.files).toHaveLength(1);
  });

  it("preserves two distinct files that share a path in IndexedDbRunStore", async () => {
    const { factory } = createFakeIndexedDb();
    vi.stubGlobal("indexedDB", factory);
    const store = new IndexedDbRunStore();

    const first = makeSaved("Northgate Labs/2025 - Dec 31/PD.pdf", "skipped", {
      size: 100,
      lastModified: 1000,
      reason: "upload_failed",
    });
    const second = makeSaved("Northgate Labs/2025 - Dec 31/PD.pdf", "done", {
      size: 200,
      lastModified: 2000,
    });
    await store.begin(makeRun(), [first, second]);
    const loaded = await store.load();
    expect(loaded?.files).toHaveLength(2);
    expect(loaded?.files.filter(stillToDo)).toHaveLength(1);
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

describe("two Import tabs over one kept run (GR-3)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function idbTabs(): [IndexedDbRunStore, IndexedDbRunStore] {
    const { factory } = createFakeIndexedDb();
    vi.stubGlobal("indexedDB", factory);
    return [new IndexedDbRunStore(), new IndexedDbRunStore()];
  }

  for (const [name, tabs] of [
    ["MemoryRunStore", memoryTabs],
    ["IndexedDbRunStore", idbTabs],
  ] as const) {
    it(`${name}: the first tab neither writes into nor clears the run a second tab began`, async () => {
      const [first, second] = tabs();
      await first.begin(makeRun({ id: "run-halden", batchId: "batch-halden" }), [makeSaved("Halden Foods/a.pdf", "pending")]);
      await second.begin(makeRun({ id: "run-cedarline", batchId: "batch-cedarline", folderName: "Cedarline Systems" }), [
        makeSaved("Cedarline Systems/b.pdf", "pending"),
      ]);

      // The first tab carries on with its own run: nothing of it lands in the second tab's.
      await first.update({ batchId: "batch-halden-2", updatedAt: 77 }, [makeSaved("Halden Foods/a.pdf", "done")]);
      await first.clear();
      const kept = await second.load();
      expect(kept?.run).toMatchObject({ id: "run-cedarline", batchId: "batch-cedarline", folderName: "Cedarline Systems" });
      expect(kept?.files.map((file) => [file.path, file.state])).toEqual([["Cedarline Systems/b.pdf", "pending"]]);

      // The tab that began it still writes into it.
      await second.update({ updatedAt: 88 }, [makeSaved("Cedarline Systems/b.pdf", "done")]);
      expect((await second.load())?.files.map((file) => file.state)).toEqual(["done"]);

      // A tab offered the kept run (it loaded it) can forget it: that is the run it was offered.
      expect((await first.load())?.run.id).toBe("run-cedarline");
      await first.clear();
      expect(await second.load()).toBeNull();
    });

    it(`${name}: a tab that was offered a run, then another tab began one, forgets only the run it was offered`, async () => {
      const [first, second] = tabs();
      await second.begin(makeRun({ id: "run-old" }), [makeSaved("Northgate Labs/a.pdf", "pending")]);
      expect((await first.load())?.run.id).toBe("run-old");
      // Before "Forget it" is clicked, the second tab starts a new run.
      await second.begin(makeRun({ id: "run-new", folderName: "Northgate Labs" }), [makeSaved("Northgate Labs/b.pdf", "pending")]);
      await first.clear();
      expect((await second.load())?.run.id).toBe("run-new");
      // An update never changes the id a run is known by.
      await second.update({ id: "run-other", updatedAt: 5 } as Partial<SavedRun>, []);
      expect((await second.load())?.run).toMatchObject({ id: "run-new", updatedAt: 5 });
    });
  }

  it("a store that never began or loaded a run does not clear the kept one", async () => {
    const [memoryFirst, memorySecond] = memoryTabs();
    await memorySecond.begin(makeRun({ id: "run-kept" }), [makeSaved("Halden Foods/a.pdf", "pending")]);
    await memoryFirst.clear();
    await memoryFirst.update({ updatedAt: 9 }, [makeSaved("Halden Foods/b.pdf", "done")]);
    expect((await memorySecond.load())?.files.map((file) => file.path)).toEqual(["Halden Foods/a.pdf"]);

    const [idbFirst, idbSecond] = idbTabs();
    await idbSecond.begin(makeRun({ id: "run-kept" }), [makeSaved("Halden Foods/a.pdf", "pending")]);
    await idbFirst.clear();
    await idbFirst.update({ updatedAt: 9 }, [makeSaved("Halden Foods/b.pdf", "done")]);
    expect((await idbSecond.load())?.files.map((file) => file.path)).toEqual(["Halden Foods/a.pdf"]);
  });
});

describe("RunStore at 20,000 files", () => {
  it("tracks 20,000 files through begin, 800 batched updates, doneKeys, and stillToDo quickly", async () => {
    const store = new MemoryRunStore();
    const total = 20_000;
    const initial: SavedFile[] = Array.from({ length: total }, (_, i) =>
      makeSaved(`Company ${Math.floor(i / 60)}/2026 - Jul 31/file-${i}.pdf`, "pending", {
        size: 1000 + (i % 500),
        lastModified: 1_700_000_000_000 + i,
      })
    );

    const start = performance.now();
    await store.begin(makeRun({ folderName: "Applications" }), initial);
    for (let i = 0; i < total; i += 25) {
      const slice = initial.slice(i, i + 25).map((f, j) => ({
        ...f,
        state: (i + j) % 10 === 0 ? ("skipped" as const) : ("done" as const),
        ...((i + j) % 10 === 0 ? { reason: "upload_failed" as const } : {}),
      }));
      await store.update({ updatedAt: i }, slice);
    }
    const kept = await store.load();
    const keys = doneKeys(kept!.files);
    const remaining = kept!.files.filter(stillToDo).length;
    const elapsedMs = performance.now() - start;

    expect(kept?.files).toHaveLength(total);
    expect(remaining).toBe(2_000);
    expect(keys.size).toBe(18_000);
    expect(elapsedMs).toBeLessThan(2_000);
  });
});
