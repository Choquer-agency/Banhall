/**
 * Sending dropped or picked files from this browser tab into Import
 * (2026-11-12, Paper Files 1 and 2). One per tab (`importUploads`), so a
 * send carries on while the person moves around the app.
 *
 * Import at scale (2026-12-10). A client's Applications folder is about
 * 344 companies and 10,000 to 20,000 files, many of them OneDrive "online
 * only", on a laptop whose disk is smaller than the folder. So:
 * - Nothing is read up front. Files go through a small pipeline, a group at
 *   a time (up to 25 files and 64 MB): each file is read ONCE into memory,
 *   hashed from those bytes, and the server is asked which of the group are
 *   here already (ingestion.importFilesHere, by path, hash and size). While
 *   one group is sent the next is read, so at most two groups' bytes are
 *   held at once.
 * - "here" is skipped. "in_deleted" is listed as In Deleted, with Put back.
 *   "bytes_known" is staged with no upload (the server reuses the stored
 *   copy). "new" goes up through upload URLs asked for a group at a time
 *   (ingestion.generateImportUploadUrls), five at a time, each a Blob of the
 *   bytes already read, never the live File (originalUpload.ts uploadBytes:
 *   three more tries after 1 s, 3 s and 9 s).
 * - Two files of a group with the same bytes go up once: the first is
 *   uploaded and staged, the others are staged with no upload after it (the
 *   server reuses the stored copy, as for "bytes_known").
 * - What went up is staged up to 25 files a call (ingestion.stageImportFiles),
 *   with what the admin chose about the pick (`context`). A staging call
 *   that fails is tried again one file a call, so one bad file never keeps
 *   the good ones of its group out.
 * - A file staged with no upload whose stored copy went away in between
 *   (refused "bytes_missing") is read, uploaded and staged again, once, by
 *   itself.
 * - Every file not taken in (left out, unreadable, not sent, refused, in
 *   Deleted, its company folder unticked) is kept with its reason and
 *   recorded on the batch (ingestion.recordImportSkips), never console.error
 *   or the app-wide error toast. "Try again" sends the ones that can be
 *   helped (unreadable, not sent, refused) back into their own batch. A File
 *   the browser handed out cannot be read once OneDrive has changed the
 *   file, so Try again takes each one fresh from the picked folder; with no
 *   folder kept, a file that still cannot be read asks to be added again.
 * - The batch is told how many files were already here when sending ends.
 * - The run is kept in this browser (importRunStore.ts): each file's path,
 *   size, last change and where it got to. After a crash or a closed tab
 *   the status line offers "Resume the run"; files already done are known
 *   by path, size and last change and are not read again.
 * A second drop waits for the first to finish. The sender warns before the
 * tab is closed while it sends, wherever the person is in the app.
 */
import type { Id } from "../../../../convex/_generated/dataModel";
import { userErrorCode } from "$lib/errors";
import { readFileOnce, UnreadableFileError, uploadBytes } from "$lib/uploads/originalUpload";
import type { LocalSending } from "./importIntake";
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
import { freshFile, mayReadFolder, type FolderHandle, type PlannedFile } from "./importPick";
import { defaultRunStore, doneKeys, fileKey, MemoryRunStore, stillToDo, type RunStore, type SavedFile, type SavedPlan, type SavedRun } from "./importRunStore";
import { canRetry, type SkipEntry } from "./importSkips";

/** Files sent at once. */
export const UPLOAD_CONCURRENCY = 5;
/** Files one staging call takes (the server takes up to 50). */
export const STAGE_GROUP = 25;
/** Files read and checked together. */
export const CHECK_GROUP = Math.min(25, FILES_HERE_MAX, UPLOAD_URLS_MAX);
/** Bytes a group holds at most (one bigger file is a group of its own). */
export const CHECK_GROUP_BYTES = 64 * 1024 * 1024;

export type UploadDeps = {
  filesHere: (files: Array<{ path: string; hash: string; size: number }>) => Promise<FilesHereRow[] | null | undefined>;
  startBatch: (args: { toSend: number; alreadyHere: number }) => Promise<Id<"importBatches">>;
  uploadUrls: (count: number) => Promise<string[]>;
  stage: (args: { batchId: Id<"importBatches">; files: StageFile[] }) => Promise<StageRow[]>;
  recordSkips: (args: { batchId: Id<"importBatches">; skips: SkipRecord[] }) => Promise<unknown>;
  finish: (args: { batchId: Id<"importBatches">; failed: number; alreadyHere?: number }) => Promise<unknown>;
  reopen: (args: { batchId: Id<"importBatches"> }) => Promise<unknown>;
  fetch: typeof fetch;
  /** SHA-256 hex of bytes; the browser's own by default. */
  hash?: (bytes: ArrayBuffer) => Promise<string>;
  /** Where the run is kept; this browser's IndexedDB by default. */
  store?: RunStore;
  /** Waits between upload tries (tests make them instant). */
  sleep?: (ms: number) => Promise<void>;
};

export type AddCallbacks = {
  /** Some files were left out (junk aside): the words to show. */
  onLeftOut?: (text: string) => void;
  /** The first file of this drop is in Import (the page turns New on). */
  onFirstAdded?: () => void;
  /** Something went wrong that stopped the whole drop. */
  onError?: (error: unknown) => void;
  /** Try again could not read these files and no folder was kept: they must be added again. */
  onAddAgain?: (count: number) => void;
};

/** A file Try again could not read, with no picked folder to take it from afresh. */
export const ADD_AGAIN_DETAIL = "Could not read the file again. Add it again (drop it or pick it) to send it.";

/** Files of one batch that Try again can send, and the folder they were picked from, if it was kept. */
export type FailedBatch = { batchId: Id<"importBatches">; files: PlannedFile[]; handle?: FolderHandle | null };

/** A run to send: the planned files, and what was left out before sending. */
export type RunInput = {
  files: readonly PlannedFile[];
  /** Left out before sending (wrong type, too large, empty, company folder not ticked). */
  skips?: readonly SkipEntry[];
  /** How the pick was read, kept so a resume gives the same paths. */
  plan?: SavedPlan;
  folderName?: string | null;
  handle?: FolderHandle | null;
  /** Carry on the kept run: files it already finished are not read again. */
  resume?: boolean;
};

/** A run kept from before, with files still to send. */
export type SavedOffer = { left: number; folderName: string | null; handle: FolderHandle | null; plan: SavedPlan };

/** The SHA-256 hex of bytes. */
export async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The SHA-256 hex of a file's bytes. */
export async function sha256OfFile(file: File): Promise<string> {
  return sha256Hex(await file.arrayBuffer());
}

/** Splits files into groups of up to `count` files and `bytes` bytes, in order. */
export function checkGroups<T extends { file: { size: number } }>(files: readonly T[], count = CHECK_GROUP, bytes = CHECK_GROUP_BYTES): T[][] {
  const groups: T[][] = [];
  let current: T[] = [];
  let held = 0;
  for (const entry of files) {
    if (current.length > 0 && (current.length >= count || held + entry.file.size > bytes)) {
      groups.push(current);
      current = [];
      held = 0;
    }
    current.push(entry);
    held += entry.file.size;
  }
  if (current.length > 0) groups.push(current);
  return groups;
}

type Read = { entry: PlannedFile; bytes: ArrayBuffer | null; hash: string; unreadable: boolean };
/** `uploaded`: its bytes went up in this pass, so a "bytes_missing" refusal is never sent again. */
type Ready = { entry: PlannedFile; hash: string; storageId?: Id<"_storage">; uploaded?: boolean };

type SendOptions = {
  /** The folder the files were picked from, kept for Try again. */
  handle?: FolderHandle | null;
  /** Files Try again could not take fresh: if they cannot be read, they must be added again. */
  stale?: ReadonlySet<PlannedFile>;
};

function stageFileOf({ entry, hash, storageId }: Ready): StageFile {
  const name = entry.path.split("/").pop() ?? entry.path;
  return {
    path: entry.path,
    name,
    size: entry.file.size,
    lastModifiedAt: entry.file.lastModified,
    hash,
    ...(storageId ? { storageId } : {}),
    ...(entry.context ? { context: entry.context } : {}),
  };
}

function savedOf(entry: PlannedFile, state: SavedFile["state"], hash?: string, reason?: ImportSkipReason, detail?: string): SavedFile {
  return {
    path: entry.path,
    size: entry.file.size,
    lastModified: entry.file.lastModified,
    state,
    ...(hash ? { hash } : {}),
    ...(reason ? { reason } : {}),
    ...(detail ? { detail } : {}),
  };
}

/** A kept file's entry, finished with: picked again under a new size or last change, it is sent under its new key. */
function retired(file: SavedFile): SavedFile {
  return { path: file.path, size: file.size, lastModified: file.lastModified, state: "done", ...(file.hash ? { hash: file.hash } : {}) };
}

function newRunId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `run-${Date.now()}-${Math.random()}`;
}

/**
 * Opens a batch again for more files. False when the server refuses it as
 * not this admin's own (another admin kept the run) or gone: the files then
 * go in a new batch, uploaded again, since uploads made for the old batch
 * are not taken for a new one. Any other failure (offline) is thrown.
 */
async function reopened(deps: UploadDeps, batchId: Id<"importBatches">): Promise<boolean> {
  try {
    await deps.reopen({ batchId });
    return true;
  } catch (error) {
    if (userErrorCode(error) === "INVALID_INPUT") return false;
    throw error;
  }
}

export class ImportUploads {
  #phase = $state<"idle" | "checking" | "sending" | "done">("idle");
  /** The batch of the latest drop (the status line's own). */
  batchId = $state<Id<"importBatches"> | null>(null);
  checking = $state(0);
  checked = $state(0);
  toSend = $state(0);
  sent = $state(0);
  alreadyHere = $state(0);
  /** This run's files not taken in, with their reasons (the "See which" list). */
  skips = $state.raw<SkipEntry[]>([]);
  /** Files this tab could send again, each batch's kept apart for "Try again". */
  failedBatches = $state.raw<FailedBatch[]>([]);
  /** A run kept from before that can carry on. */
  saved = $state.raw<SavedOffer | null>(null);
  /** While the page walks a picked or dropped folder: files found so far. */
  found = $state<number | null>(null);

  #deps: UploadDeps | null = null;
  #store: RunStore | null = null;
  /** The batch of the run kept in the store: only its files are written there. */
  #storeBatch: Id<"importBatches"> | null = null;
  /** That run's id: another Import tab may replace the kept run, and then this tab holds none. */
  #storeRunId: string | null = null;
  #queue: Promise<void> = Promise.resolve();
  /** Bumped whenever the kept run changes hands, so a slow look-up of it that started before is dropped. */
  #loadGeneration = 0;
  #warning = false;
  #warn = (event: BeforeUnloadEvent) => {
    event.preventDefault();
    event.returnValue = "";
  };

  /** The page hands in its Convex calls (they keep working after it unmounts), then the kept run is looked up. */
  connect(deps: UploadDeps) {
    this.#deps = deps;
    this.#store = deps.store ?? this.#store ?? defaultRunStore();
    if (!this.busy) void this.#loadSaved();
  }

  get phase(): "idle" | "checking" | "sending" | "done" {
    return this.#phase;
  }

  /** Checking or sending: the tab should not be closed. */
  get busy(): boolean {
    return this.#phase === "checking" || this.#phase === "sending";
  }

  /** Every file this tab could send again, whichever batch it belongs to. */
  get failed(): readonly PlannedFile[] {
    return this.failedBatches.flatMap((entry) => entry.files);
  }

  /** The page is walking a folder (count), or has finished (null). */
  reading(count: number | null) {
    this.found = count;
  }

  /** What the status line needs from this tab. */
  get local(): LocalSending | null {
    if (this.found !== null && !this.busy) {
      return { batchId: this.batchId, phase: "checking", checking: 0, checked: 0, toSend: 0, sent: 0, failed: this.failed.length, found: this.found };
    }
    if (this.#phase === "idle") return null;
    return {
      batchId: this.batchId,
      phase: this.#phase,
      checking: this.checking,
      checked: this.checked,
      toSend: this.toSend,
      sent: this.sent,
      // All this tab holds: "Try again" sends every one of them.
      failed: this.failed.length,
      alreadyHere: this.alreadyHere,
      notTakenIn: this.skips.length,
    };
  }

  /**
   * Closing the tab while files are sent would stop them (the kept run can
   * carry on later), so the tab warns then, wherever the person is in the
   * app. The warning goes as soon as nothing is being sent.
   */
  #setPhase(next: "idle" | "checking" | "sending" | "done") {
    this.#phase = next;
    const busy = this.busy;
    if (busy === this.#warning || typeof window === "undefined") return;
    this.#warning = busy;
    if (busy) window.addEventListener("beforeunload", this.#warn);
    else window.removeEventListener("beforeunload", this.#warn);
  }

  /** The files of one batch that can be sent again, in its place (oldest first); none drops the batch. */
  #keepFailed(batchId: Id<"importBatches">, files: PlannedFile[], handle: FolderHandle | null = null) {
    const known = this.failedBatches.some((entry) => entry.batchId === batchId);
    const next = known
      ? this.failedBatches.map((entry) => (entry.batchId === batchId ? { batchId, files, handle: handle ?? entry.handle ?? null } : entry))
      : [...this.failedBatches, { batchId, files, handle }];
    this.failedBatches = next.filter((entry) => entry.files.length > 0);
  }

  async #loadSaved() {
    const generation = ++this.#loadGeneration;
    const kept = await this.#store?.load();
    // Forgotten, replaced or taken up (a new run, Resume) while it was looked up: not offered.
    if (generation !== this.#loadGeneration) return;
    if (!kept) {
      this.saved = null;
      return;
    }
    // This tab holds that run itself (its Try again): nothing to resume.
    if (this.#storeBatch !== null && kept.run.id === this.#storeRunId) {
      this.saved = null;
      return;
    }
    // Another Import tab replaced the run this tab held: this tab no longer writes into the kept one.
    this.#storeBatch = null;
    this.#storeRunId = null;
    const left = kept.files.filter(stillToDo).length;
    if (left === 0) {
      void this.#store?.clear();
      this.saved = null;
      return;
    }
    this.saved = { left, folderName: kept.run.folderName, handle: kept.run.handle ?? null, plan: kept.run.plan };
  }

  /** A kept run with nothing left to try again is finished: nothing to resume, here or in the store. */
  async #clearIfDone(batchId: Id<"importBatches">) {
    if (this.#storeBatch !== batchId) return;
    if (this.failedBatches.some((entry) => entry.batchId === batchId)) return;
    // Files of the kept run never sent (a Resume that could not open them, OneDrive
    // paused): the run stays kept and Resume is offered again, so they are not lost
    // and the whole folder need not be read again.
    const kept = await this.#store?.load();
    // Another Import tab replaced the kept run with its own: that run is left to it, untouched.
    if (kept && kept.run.id !== this.#storeRunId) {
      this.#storeBatch = null;
      this.#storeRunId = null;
      return;
    }
    if (kept?.files.some((file) => file.state === "pending")) {
      this.#storeBatch = null;
      this.#storeRunId = null;
      await this.#loadSaved();
      return;
    }
    // A look-up of the kept run started before must not bring its offer back.
    this.#loadGeneration += 1;
    this.#storeBatch = null;
    this.#storeRunId = null;
    this.saved = null;
    await this.#store?.clear();
  }

  /** Forgets the kept run ("Not now" on the resume line keeps it; this is for a new run or a finished one). */
  async forgetSaved() {
    this.#loadGeneration += 1;
    this.saved = null;
    this.#storeBatch = null;
    this.#storeRunId = null;
    // The store clears only the run it last loaded (the one offered here), never a run another tab began since.
    await this.#store?.clear();
  }

  /** Back to nothing, with the run kept in memory only (tests, and nothing else). */
  reset() {
    this.#setPhase("idle");
    this.batchId = null;
    this.checking = 0;
    this.checked = 0;
    this.toSend = 0;
    this.sent = 0;
    this.alreadyHere = 0;
    this.skips = [];
    this.failedBatches = [];
    this.saved = null;
    this.found = null;
    this.#deps = null;
    this.#store = new MemoryRunStore();
    this.#storeBatch = null;
    this.#storeRunId = null;
    this.#queue = Promise.resolve();
    this.#loadGeneration += 1;
  }

  /** Adds a run of planned files; a drop while another runs waits its turn. */
  add(input: RunInput, callbacks: AddCallbacks = {}): Promise<void> {
    const run = this.#queue.then(() => this.#add(input, callbacks));
    this.#queue = run.catch(() => {});
    return run;
  }

  /**
   * "Try again": sends the files that can be helped by it (unreadable, not
   * sent, refused) each into its own batch, the older batches first. A drop
   * made since never takes them away. Each file is taken fresh from the
   * picked folder where it was kept (the File handed out before may no
   * longer be readable); one that cannot be, and still cannot be read, is
   * listed as needing to be added again.
   */
  retry(callbacks: AddCallbacks = {}): Promise<void> {
    const run = this.#queue.then(async () => {
      const deps = this.#deps;
      if (!deps) return;
      for (const entry of [...this.failedBatches]) {
        try {
          // A batch another admin started, or one gone since: its files go in a new batch.
          let batchId = entry.batchId;
          if (!(await reopened(deps, batchId))) {
            batchId = await deps.startBatch({ toSend: entry.files.length, alreadyHere: 0 });
            if (this.#storeBatch === entry.batchId) {
              // The kept run changes hands: a look-up of it started before is stale.
              this.#loadGeneration += 1;
              this.#storeBatch = batchId;
              await this.#store?.update({ batchId, updatedAt: Date.now() }, []);
            }
          }
          // Another batch's line: its own count of files already here starts again.
          if (this.batchId !== batchId) this.alreadyHere = 0;
          this.batchId = batchId;
          const retried = new Set(entry.files.map((file) => file.path));
          this.skips = this.skips.filter((skip) => !(retried.has(skip.path) && canRetry(skip.reason)));
          this.#keepFailed(entry.batchId, []);
          const { files, stale, replaced } = await this.#refresh(entry);
          // A file taken fresh may have a new size or last change, so a new key in the kept
          // run: its old entry is finished with (or Resume would offer it for ever), and in
          // the same write the new one is still to send (or a crash now would lose it).
          if (replaced.length > 0 && this.#store && this.#storeBatch === batchId) {
            await this.#store.update(
              { updatedAt: Date.now() },
              replaced.flatMap(({ before, after }) => [savedOf(before, "done"), savedOf(after, "pending")])
            );
          }
          const before = this.skips.length;
          await this.#send(deps, batchId, files, callbacks, { handle: entry.handle ?? null, stale });
          const addAgain = this.skips.slice(before).filter((skip) => skip.detail === ADD_AGAIN_DETAIL).length;
          if (addAgain > 0) callbacks.onAddAgain?.(addAgain);
          await this.#clearIfDone(batchId);
        } catch (error) {
          this.#setPhase("done");
          callbacks.onError?.(error);
          return;
        }
      }
    });
    this.#queue = run.catch(() => {});
    return run;
  }

  /**
   * A failed batch's files, each taken fresh from the kept folder by the
   * path it had in the pick. `stale`: the ones that could not be (no folder
   * kept, no permission, or no longer there), sent with the File held.
   */
  async #refresh(
    entry: FailedBatch
  ): Promise<{ files: PlannedFile[]; stale: Set<PlannedFile>; replaced: Array<{ before: PlannedFile; after: PlannedFile }> }> {
    const stale = new Set<PlannedFile>();
    const handle = entry.handle ?? null;
    const readable = handle ? await mayReadFolder(handle) : false;
    const files: PlannedFile[] = [];
    /** The files as they were held and as taken fresh, where the fresh one differs in size or last change. */
    const replaced: Array<{ before: PlannedFile; after: PlannedFile }> = [];
    for (const file of entry.files) {
      const fresh = readable && handle ? await freshFile(handle, file.from ?? file.path) : null;
      const next = fresh ? { ...file, file: fresh } : file;
      if (!fresh) stale.add(next);
      else if (fresh.size !== file.file.size || fresh.lastModified !== file.file.lastModified) replaced.push({ before: file, after: next });
      files.push(next);
    }
    return { files, stale, replaced };
  }

  async #add(input: RunInput, callbacks: AddCallbacks) {
    const deps = this.#deps;
    if (!deps) return;
    const store = this.#store ?? defaultRunStore();
    this.#store = store;
    // Files an earlier drop could not send stay with that batch ("Try again").
    const earlier = this.batchId;
    // A look-up of the kept run still under way must not bring its offer back over this run.
    this.#loadGeneration += 1;
    /** The run's batch began (and the kept run is this one): from here its own Try again and store hold it. */
    let began = false;
    try {
      let files = [...input.files];
      let skips = [...(input.skips ?? [])];
      let batchId: Id<"importBatches"> | null = null;
      /** Kept entries finished with (their file changed on disk since), and the changed files to send in their place. */
      let replaced: SavedFile[] = [];
      const kept = input.resume ? await store.load() : null;
      if (kept) {
        const done = doneKeys(kept.files);
        const keyOf = (entry: PlannedFile) => fileKey({ path: entry.path, size: entry.file.size, lastModified: entry.file.lastModified });
        files = files.filter((entry) => !done.has(keyOf(entry)));
        // A kept file still to send that changed on disk since (an edit OneDrive synced) is
        // picked again under a new size or last change: its old entry is finished with (or
        // Resume would offer it for ever), and in the same write the file under its new key
        // is still to send (or a crash now would lose it), as Try again does.
        // Only a picked file the kept run never had (a new size or last change) finishes
        // an old entry, one for one at the same path: two different files that share a
        // path, of which only one is picked again, leave the other still to send.
        const sending = new Set(files.map(keyOf));
        const keptKeys = new Set(kept.files.map(fileKey));
        const unmatched = new Map<string, SavedFile[]>();
        for (const file of kept.files) {
          if (!stillToDo(file) || sending.has(fileKey(file))) continue;
          const list = unmatched.get(file.path);
          if (list) list.push(file);
          else unmatched.set(file.path, [file]);
        }
        const old: SavedFile[] = [];
        const fresh: PlannedFile[] = [];
        for (const entry of files) {
          if (keptKeys.has(keyOf(entry))) continue;
          const stale = unmatched.get(entry.path)?.shift();
          if (!stale) continue;
          old.push(stale);
          fresh.push(entry);
        }
        if (old.length > 0) replaced = [...old.map(retired), ...fresh.map((entry) => savedOf(entry, "pending"))];
        // A file this run finished that cannot be opened now (open in Word) is in already: not listed as not taken in.
        const toDo = new Set(kept.files.filter(stillToDo).map((file) => file.path));
        const finished = new Set(kept.files.filter((file) => !stillToDo(file) && !toDo.has(file.path)).map((file) => file.path));
        skips = skips.filter((skip) => !finished.has(skip.path));
        batchId = (kept.run.batchId as Id<"importBatches"> | null) ?? null;
      }
      this.saved = null;
      this.batchId = null;
      this.alreadyHere = 0;
      this.skips = skips;
      if (files.length === 0 && this.skips.length === 0) {
        if (kept) await store.clear();
        this.batchId = earlier;
        return;
      }
      // A kept run another admin started, or whose batch is gone, carries on in a new batch.
      if (batchId && !(await reopened(deps, batchId))) batchId = null;
      if (!batchId) batchId = await deps.startBatch({ toSend: files.length, alreadyHere: 0 });
      this.batchId = batchId;
      this.#storeBatch = batchId;
      began = true;
      if (kept) {
        this.#storeRunId = kept.run.id;
        await store.update({ batchId, updatedAt: Date.now() }, replaced);
      } else {
        const now = Date.now();
        const run: SavedRun = {
          id: newRunId(),
          batchId,
          startedAt: now,
          updatedAt: now,
          folderName: input.folderName ?? null,
          plan: input.plan ?? { roots: [] },
          handle: input.handle ?? null,
        };
        this.#storeRunId = run.id;
        await store.begin(run, files.map((entry) => savedOf(entry, "pending")));
      }
      await this.#recordSkips(deps, batchId, this.skips);
      await this.#send(deps, batchId, files, callbacks, { handle: input.handle ?? null });
      await this.#clearIfDone(batchId);
    } catch (error) {
      // Stopped before its batch began: the line goes back to the earlier one.
      if (!this.batchId) this.batchId = earlier;
      this.#setPhase(this.batchId ? "done" : "idle");
      // Nothing was written to the kept run yet (a failed reopen or start): it can still carry on.
      if (!began) void this.#loadSaved();
      callbacks.onError?.(error);
    }
  }

  async #recordSkips(deps: UploadDeps, batchId: Id<"importBatches">, skips: readonly SkipEntry[]) {
    for (let start = 0; start < skips.length; start += SKIPS_MAX) {
      const group = skips.slice(start, start + SKIPS_MAX).map(({ path, size, reason, detail }) => ({
        path,
        ...(size !== undefined ? { size } : {}),
        reason,
        ...(detail ? { detail } : {}),
      }));
      try {
        await deps.recordSkips({ batchId, skips: group });
      } catch {
        // The tab still lists them; History misses them. Never an app error.
      }
    }
  }

  /** Reads one file once and hashes those bytes. */
  async #read(deps: UploadDeps, entry: PlannedFile): Promise<Read> {
    try {
      const bytes = await readFileOnce(entry.file);
      const hash = await (deps.hash ?? sha256Hex)(bytes);
      return { entry, bytes, hash, unreadable: false };
    } catch (error) {
      if (!(error instanceof UnreadableFileError)) throw error;
      return { entry, bytes: null, hash: "", unreadable: true };
    }
  }

  /** Reads a group, one file at a time (OneDrive fetches each as it is read). */
  async #readGroup(deps: UploadDeps, group: readonly PlannedFile[]): Promise<Read[]> {
    const out: Read[] = [];
    for (const entry of group) {
      out.push(await this.#read(deps, entry));
      this.checked += 1;
    }
    return out;
  }

  /** Sends `files` a group at a time, then tells the batch how many could not be sent and how many were here already. */
  async #send(deps: UploadDeps, batchId: Id<"importBatches">, files: readonly PlannedFile[], callbacks: AddCallbacks, options: SendOptions = {}) {
    const store = this.#store;
    this.#setPhase("sending");
    this.toSend = files.length;
    this.checking = files.length;
    this.checked = 0;
    this.sent = 0;
    let firstAdded = false;
    /** Files found already here in this pass, told to the batch at the end. */
    let here = 0;
    /** Staged with no upload but their stored copy went away: uploaded and staged once more. */
    const resend: PlannedFile[] = [];
    const again: PlannedFile[] = [];
    const newSkips: SkipEntry[] = [];
    /** Skips not yet on this.skips: added a group at a time, not a file at a time (20,000 skips would copy the list 20,000 times). */
    const unlisted: SkipEntry[] = [];
    const changed: SavedFile[] = [];
    const listSkips = () => {
      if (unlisted.length > 0) this.skips = this.skips.concat(unlisted.splice(0));
    };

    const skip = (entry: PlannedFile, reason: ImportSkipReason, hash?: string, detail?: string, itemId?: Id<"ingestionItems">) => {
      const item: SkipEntry = { path: entry.path, size: entry.file.size, reason, ...(detail ? { detail } : {}), ...(itemId ? { itemId } : {}) };
      newSkips.push(item);
      unlisted.push(item);
      // Added again, not tried again: the File held can no longer be read.
      if (canRetry(reason) && detail !== ADD_AGAIN_DETAIL) again.push(entry);
      changed.push(savedOf(entry, "skipped", hash, reason, detail));
    };
    const done = (entry: PlannedFile, hash: string) => changed.push(savedOf(entry, "done", hash));
    const flush = async () => {
      listSkips();
      const skipsNow = newSkips.splice(0);
      const savedNow = changed.splice(0);
      await this.#recordSkips(deps, batchId, skipsNow);
      if (store && savedNow.length > 0 && this.#storeBatch === batchId) await store.update({ updatedAt: Date.now() }, savedNow);
    };

    // What went up (or needs no upload), waiting to be staged; one staging call at a time.
    const waiting: Ready[] = [];
    /**
     * Stages one group. A call that fails is tried again one file a call, so
     * one file the server cannot take never keeps the rest of its group out
     * (now or on Try again); only a file whose own call fails is not sent.
     */
    const stageGroup = async (group: Ready[]) => {
      let rows: StageRow[] = [];
      try {
        rows = await deps.stage({ batchId, files: group.map(stageFileOf) });
      } catch (error) {
        if (group.length > 1) {
          for (const ready of group) await stageGroup([ready]);
          return;
        }
        const detail = error instanceof Error && !/^\[CONVEX/.test(error.message) ? error.message : undefined;
        for (const ready of group) skip(ready.entry, "upload_failed", ready.hash, detail);
        return;
      }
      const byPath = new Map<string, StageRow[]>();
      for (const row of rows) byPath.set(row.path, [...(byPath.get(row.path) ?? []), row]);
      group.forEach((ready, index) => {
        // Rows answer in order; by path when the server answers fewer.
        const row = rows.length === group.length ? rows[index] : byPath.get(ready.entry.path)?.shift();
        const outcome = row?.outcome;
        if (outcome === "staged") {
          this.sent += 1;
          done(ready.entry, ready.hash);
          if (!firstAdded) {
            firstAdded = true;
            callbacks.onFirstAdded?.();
          }
        } else if (outcome === "already_here") {
          // The server already counts a staging "already here" on the
          // batch, so only the tab's own count moves (not `here`, which
          // finishImportBatch adds to the batch).
          this.alreadyHere += 1;
          done(ready.entry, ready.hash);
        } else if (outcome === "in_deleted") {
          skip(ready.entry, "in_deleted", ready.hash, undefined, row?.itemId);
        } else if (row?.reason === "bytes_missing" && !ready.uploaded) {
          resend.push(ready.entry);
        } else {
          skip(ready.entry, "refused", ready.hash, row?.reason);
        }
      });
    };
    const stageWaiting = async () => {
      while (waiting.length > 0) await stageGroup(waiting.splice(0, Math.min(STAGE_GROUP, STAGE_FILES_MAX)));
    };
    let staging: Promise<void> | null = null;
    const stageSoon = () => {
      staging ??= stageWaiting().finally(() => {
        staging = null;
        if (waiting.length > 0) stageSoon();
      });
    };

    /** Checks a read group with the server and sends what is new; `upload`: send every one, no check. */
    const sendGroup = async (group: Read[], upload: boolean) => {
      const readable = group.filter((read) => !read.unreadable);
      for (const read of group) {
        if (!read.unreadable) continue;
        if (options.stale?.has(read.entry)) skip(read.entry, "unreadable", undefined, ADD_AGAIN_DETAIL);
        else skip(read.entry, "unreadable");
      }
      // One answer per file, in order; by path when the server answers otherwise.
      let answers: Array<FilesHereRow | undefined> = [];
      if (readable.length > 0 && !upload) {
        try {
          const rows = (await deps.filesHere(readable.map((read) => ({ path: read.entry.path, hash: read.hash, size: read.entry.file.size })))) ?? [];
          const byPath = new Map<string, FilesHereRow[]>();
          for (const row of rows) byPath.set(row.path, [...(byPath.get(row.path) ?? []), row]);
          const inOrder = rows.length === readable.length && rows.every((row, index) => row.path === readable[index]!.entry.path);
          answers = readable.map((read, index) => (inOrder ? rows[index] : byPath.get(read.entry.path)?.shift()));
        } catch {
          // Not known: send them all; staging still finds a file already here.
          answers = [];
        }
      }
      const toUpload: Read[] = [];
      /** Files of this group with the same bytes as one going up: staged after it, with no upload of their own. */
      const sameBytes = new Map<Read, Read[]>();
      const firstWith = new Map<string, Read>();
      readable.forEach((read, index) => {
        const row = answers[index];
        const state = row?.state ?? "new";
        if (state === "here") {
          this.alreadyHere += 1;
          here += 1;
          done(read.entry, read.hash);
          read.bytes = null;
        } else if (state === "in_deleted") {
          skip(read.entry, "in_deleted", read.hash, undefined, row?.itemId);
          read.bytes = null;
        } else if (state === "bytes_known") {
          waiting.push({ entry: read.entry, hash: read.hash });
          read.bytes = null;
          stageSoon();
        } else {
          // Not on the second pass: every file there is uploaded by itself, so a "bytes_missing" is final.
          const first = upload ? undefined : firstWith.get(`${read.hash}:${read.entry.file.size}`);
          if (first) {
            sameBytes.set(first, [...(sameBytes.get(first) ?? []), read]);
            read.bytes = null;
          } else {
            firstWith.set(`${read.hash}:${read.entry.file.size}`, read);
            toUpload.push(read);
          }
        }
      });

      // Upload URLs for the group, asked for at once; a retry asks for its own.
      let urls: string[] = [];
      if (toUpload.length > 0) {
        try {
          urls = await deps.uploadUrls(Math.min(toUpload.length, UPLOAD_URLS_MAX));
        } catch {
          urls = [];
        }
      }
      let nextUpload = 0;
      const worker = async () => {
        while (nextUpload < toUpload.length) {
          const index = nextUpload++;
          const read = toUpload[index]!;
          const body = new Blob([read.bytes!], { type: read.entry.file.type || "application/octet-stream" });
          read.bytes = null;
          const result = await uploadBytes({
            body,
            nextUrl: async (attempt) => {
              const url = attempt === 0 ? urls[index] : undefined;
              if (url) return url;
              const [fresh] = await deps.uploadUrls(1);
              if (!fresh) throw new Error("No upload URL");
              return fresh;
            },
            fetch: deps.fetch,
            ...(deps.sleep ? { sleep: deps.sleep } : {}),
          });
          const copies = sameBytes.get(read) ?? [];
          if (result.ok) {
            waiting.push({ entry: read.entry, hash: read.hash, storageId: result.storageId, uploaded: true });
            // Staged after the first, they find its stored copy; if it is gone ("bytes_missing") each is sent once by itself.
            for (const copy of copies) waiting.push({ entry: copy.entry, hash: copy.hash });
            stageSoon();
          } else {
            skip(read.entry, "upload_failed", read.hash, result.reason);
            for (const copy of copies) skip(copy.entry, "upload_failed", copy.hash, result.reason);
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(UPLOAD_CONCURRENCY, toUpload.length) }, worker));
    };

    // The pipeline: the next group is read while this one is sent.
    const pipeline = async (list: readonly PlannedFile[], upload: boolean) => {
      const groups = checkGroups(list);
      let reading: Promise<Read[]> | null = groups.length > 0 ? this.#readGroup(deps, groups[0]!) : null;
      for (let index = 0; index < groups.length; index++) {
        const group = await reading!;
        reading = index + 1 < groups.length ? this.#readGroup(deps, groups[index + 1]!) : null;
        await sendGroup(group, upload);
        await flush();
      }
      while (staging) await staging;
      await flush();
    };
    try {
      await pipeline(files, false);
      // Their stored copy went away between the check and staging: read, upload and stage them once more.
      const missing = resend.splice(0);
      if (missing.length > 0) {
        this.checking += missing.length;
        // Uploaded this time, so a second "bytes_missing" is listed, never sent again.
        await pipeline(missing, true);
      }
    } finally {
      // Whatever stopped the run, every skip found so far is listed.
      listSkips();
    }

    const failed = this.failedBatches.find((entry) => entry.batchId === batchId)?.files ?? [];
    this.#keepFailed(batchId, [...failed, ...again], options.handle ?? null);
    this.#setPhase("done");
    await deps.finish({ batchId, failed: again.length + failed.length, alreadyHere: here });
  }
}

/** This tab's sender. */
export const importUploads = new ImportUploads();
