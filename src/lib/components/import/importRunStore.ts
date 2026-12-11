/**
 * Keeping a run of added files across a crash or a closed tab (2026-12-10,
 * import at scale). The run is kept in this browser (IndexedDB): each file's
 * path, size, last change, hash when known, where it got to and why it was
 * not taken in, plus how the pick was read (so the same folder gives the
 * same paths again) and, when the folder was picked with the browser's
 * folder access (Chrome and Edge), the folder's handle. On return the status
 * line offers to carry on; files already done are known by path, size and
 * last change and are never read again. One run is kept at a time.
 *
 * Files are kept by that same key (fileKey), not by path alone: two
 * different files can end up with one path (a pick's paths are planned), and
 * one finishing must never wipe out the other one's state.
 *
 * One run is kept for the whole browser, but each tab has its own store:
 * a store writes only into the run it began or last loaded (by its id). A
 * second Import tab that begins a run replaces the kept one, and from then
 * on the first tab's updates and clear do nothing, so it can neither write
 * its files into the other tab's run nor erase it.
 *
 * Storage sits behind RunStore so tests use the in-memory one.
 */
import type { ImportSkipReason } from "./importContract";
import type { CompanyAnswer, FolderHandle, RootKind } from "./importPick";
import { canRetry } from "./importSkips";

export type SavedFileState = "pending" | "done" | "skipped";

export type SavedFile = {
  path: string;
  size: number;
  lastModified: number;
  hash?: string;
  state: SavedFileState;
  reason?: ImportSkipReason;
  detail?: string;
};

/** How the pick was read: enough to give the same paths when the folder is walked again. */
export type SavedPlan = {
  roots: Array<{ name: string; kind: RootKind }>;
  /** Per folder of companies: the company folders ticked. */
  checklist?: Record<string, string[]>;
  answer?: CompanyAnswer | null;
};

export type SavedRun = {
  id: string;
  batchId: string | null;
  startedAt: number;
  updatedAt: number;
  /** The picked folder's name, to ask for the same one again. */
  folderName: string | null;
  plan: SavedPlan;
  /** The folder picked with showDirectoryPicker, when it was. */
  handle?: FolderHandle | null;
};

export interface RunStore {
  /** The kept run, if any; this store then writes into it (it remembers its id). */
  load(): Promise<{ run: SavedRun; files: SavedFile[] } | null>;
  /** Starts a run, replacing any kept one; this store then writes into it. */
  begin(run: SavedRun, files: readonly SavedFile[]): Promise<void>;
  /** Saves the run's details and these files (by fileKey). Nothing when the kept run is not the one this store began or loaded. */
  update(run: Partial<SavedRun>, files: readonly SavedFile[]): Promise<void>;
  /** Drops the kept run. Nothing when it is not the one this store began or loaded. */
  clear(): Promise<void>;
}

/** The key a file is known by without reading it: path, size and last change. */
export function fileKey(file: { path: string; size: number; lastModified: number }): string {
  return `${file.path}\u0000${file.size}\u0000${file.lastModified}`;
}

/** Whether a kept file still needs sending: not done, or not taken in for a reason Try again can help. */
export function stillToDo(file: SavedFile): boolean {
  if (file.state === "pending") return true;
  if (file.state === "skipped") return file.reason !== undefined && canRetry(file.reason);
  return false;
}

/** The keys of files a carry on skips without reading. */
export function doneKeys(files: readonly SavedFile[]): Set<string> {
  return new Set(files.filter((file) => !stillToDo(file)).map(fileKey));
}

// ─── In memory (tests) ──────────────────────────────────────────────────────

export class MemoryRunStore implements RunStore {
  run: SavedRun | null = null;
  files = new Map<string, SavedFile>();
  /** The run this store began or last loaded: the only one it writes into or clears. */
  #runId: string | null = null;

  async load() {
    if (!this.run) return null;
    this.#runId = this.run.id;
    return { run: { ...this.run }, files: [...this.files.values()].map((file) => ({ ...file })) };
  }

  async begin(run: SavedRun, files: readonly SavedFile[]) {
    this.run = { ...run };
    this.files = new Map(files.map((file) => [fileKey(file), { ...file }]));
    this.#runId = run.id;
  }

  async update(run: Partial<SavedRun>, files: readonly SavedFile[]) {
    if (!this.run || this.run.id !== this.#runId) return;
    // The run's id is what this store knows it by: never changed by an update.
    this.run = { ...this.run, ...run, id: this.run.id };
    for (const file of files) this.files.set(fileKey(file), { ...file });
  }

  async clear() {
    if (!this.run || this.run.id !== this.#runId) return;
    this.run = null;
    this.files.clear();
  }
}

// ─── IndexedDB ──────────────────────────────────────────────────────────────

const DB_NAME = "banhall-import-runs";
/** 2: files kept by fileKey in their own store (1 kept them by path in "files"). */
const DB_VERSION = 2;
const RUNS = "runs";
const FILES = "runFiles";
/** Version 1's files, kept by path: dropped on upgrade, with the run they belonged to. */
const LEGACY_FILES = "files";
const CURRENT = "current";

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

/** The run kept in this browser's IndexedDB. Every call fails quietly to "nothing kept". */
export class IndexedDbRunStore implements RunStore {
  #db: Promise<IDBDatabase> | null = null;
  /** The run this tab began or last loaded: the only one it writes into or clears (another tab may have replaced it). */
  #runId: string | null = null;

  /** The open database. A failed open is not kept: the next call tries again (a passing lock, a busy disk). */
  #open(): Promise<IDBDatabase> {
    if (this.#db) return this.#db;
    const opening = new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open(DB_NAME, DB_VERSION);
      /** Given up on (blocked): a connection that opens later is closed at once, never left open. */
      let gaveUp = false;
      const forget = () => {
        if (this.#db === opening) this.#db = null;
      };
      open.onupgradeneeded = () => {
        const db = open.result;
        if (db.objectStoreNames.contains(LEGACY_FILES)) {
          db.deleteObjectStore(LEGACY_FILES);
          open.transaction?.objectStore(RUNS).clear();
        }
        if (!db.objectStoreNames.contains(RUNS)) db.createObjectStore(RUNS);
        if (!db.objectStoreNames.contains(FILES)) db.createObjectStore(FILES);
      };
      open.onsuccess = () => {
        const db = open.result;
        if (gaveUp) {
          db.close();
          return;
        }
        // A newer page in another tab upgrades the store: let it, and open again next time.
        db.onversionchange = () => {
          db.close();
          forget();
        };
        // The browser closed it (site data cleared, a disk error): open again next time.
        db.onclose = forget;
        resolve(db);
      };
      open.onerror = () => reject(open.error);
      // An older Import tab holds the store open and will not let it upgrade:
      // the run goes ahead unsaved instead of waiting for that tab to close.
      open.onblocked = () => {
        gaveUp = true;
        reject(new Error("The saved run is held by another Import tab."));
      };
    });
    this.#db = opening;
    opening.catch(() => {
      if (this.#db === opening) this.#db = null;
    });
    return opening;
  }

  async load() {
    try {
      const db = await this.#open();
      const tx = db.transaction([RUNS, FILES], "readonly");
      const run = (await request(tx.objectStore(RUNS).get(CURRENT))) as SavedRun | undefined;
      if (!run) return null;
      const files = (await request(tx.objectStore(FILES).getAll())) as SavedFile[];
      this.#runId = run.id;
      return { run, files };
    } catch {
      return null;
    }
  }

  async begin(run: SavedRun, files: readonly SavedFile[]) {
    // Even when the write fails: this tab's later updates are for this run, never the one it replaces.
    this.#runId = run.id;
    try {
      const db = await this.#open();
      const tx = db.transaction([RUNS, FILES], "readwrite");
      tx.objectStore(FILES).clear();
      tx.objectStore(RUNS).put(run, CURRENT);
      const store = tx.objectStore(FILES);
      for (const file of files) store.put(file, fileKey(file));
      await done(tx);
    } catch {
      // Kept nowhere: the run still goes ahead, it just cannot carry on later.
    }
  }

  async update(run: Partial<SavedRun>, files: readonly SavedFile[]) {
    try {
      const db = await this.#open();
      const tx = db.transaction([RUNS, FILES], "readwrite");
      const runs = tx.objectStore(RUNS);
      const before = (await request(runs.get(CURRENT))) as SavedRun | undefined;
      // None kept, or another tab's run replaced this one: not written into.
      if (!before || before.id !== this.#runId) {
        tx.abort();
        return;
      }
      runs.put({ ...before, ...run, id: before.id }, CURRENT);
      const store = tx.objectStore(FILES);
      for (const file of files) store.put(file, fileKey(file));
      await done(tx);
    } catch {
      // As begin.
    }
  }

  async clear() {
    try {
      const db = await this.#open();
      const tx = db.transaction([RUNS, FILES], "readwrite");
      const runs = tx.objectStore(RUNS);
      const before = (await request(runs.get(CURRENT))) as SavedRun | undefined;
      // Another tab's run (it replaced this one): left as it is.
      if (!before || before.id !== this.#runId) {
        tx.abort();
        return;
      }
      runs.clear();
      tx.objectStore(FILES).clear();
      await done(tx);
    } catch {
      // Nothing to clear.
    }
  }
}

/** The browser's store, or the in-memory one where IndexedDB is missing. */
export function defaultRunStore(): RunStore {
  return typeof indexedDB === "undefined" ? new MemoryRunStore() : new IndexedDbRunStore();
}
