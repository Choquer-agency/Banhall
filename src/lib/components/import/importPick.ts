/**
 * What a pick or a drop is, before anything is read (2026-12-10, import at
 * scale). Pure: no Svelte, no Convex client.
 *
 * Paths read "Company/Fiscal year/Stage/file". A pick may start anywhere:
 * - a folder of companies (the Applications folder): its own name is taken
 *   off, and the admin ticks which company folders go in;
 * - one company's folder: the paths stay as they are;
 * - a fiscal year folder ("2026 - Jul 31"), a stage folder ("Submitted",
 *   "Audio") or loose files: the page asks which company they are for (and
 *   the fiscal year when no name gives it), then puts the company (and year)
 *   in front of each path, so the folders below the pick still say the
 *   category, and sends the choice as `context` on every file.
 */
import { fiscalYearOfLabel, isFiscalYearFolderName } from "../../../../convex/lib/ingestionClassify";
import { dashboardCompanyKey } from "../../../../shared/dashboardProjection";
import { parsePdFilename } from "../../../../shared/pdFilename";
import type { ImportCategory, ImportContext } from "./importContract";
import type { IntakeFile } from "./importIntake";

/** What one dropped or picked top folder (or the loose files) is. */
export type RootKind = "container" | "company" | "year" | "stage" | "loose";

export type PickRoot = {
  /** The top folder's name; "" for loose files. */
  name: string;
  kind: RootKind;
  files: IntakeFile[];
  /** A folder of companies: its company folders, in name order. */
  companies?: string[];
};

/** Lower case, punctuation as spaces, numbering ("2. ") taken off. */
function folderWords(name: string): string {
  return name
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/^\d+\s+/, "");
}

const STAGE_NAMES = new Set([
  "submitted",
  "to be submitted",
  "not submitted",
  "unsubmitted",
  "submission",
  "submissions",
  "draft",
  "drafts",
  "in review",
  "review",
  "reviews",
  "review copies",
  "wip",
  "work in progress",
  "audio",
  "transcripts",
  "supporting documents",
  "supporting document",
  "supporting docs",
  "supporting",
]);

/** A stage folder: Submitted, To be submitted, Drafts, In Review, WIP, Audio, Supporting documents. */
export function isStageFolder(name: string): boolean {
  return STAGE_NAMES.has(folderWords(name));
}

/**
 * A fiscal year folder: its name is a year and nothing else ("2026 - Jul
 * 31", "FY2025"), by the server's own test. A company whose name holds a
 * year ("1020195 Ontario Inc", "Studio 2020 Inc") is not one.
 */
export function isYearFolder(name: string): boolean {
  return isFiscalYearFolderName(name);
}

/**
 * Reads each top folder of a pick on its own, by where its fiscal year
 * folders sit (as companyFolderPaths did): its own name a year or a stage,
 * year folders one level below (a company), or two levels below (a folder of
 * companies; more of them at that level than one level below). Files in no
 * folder are "loose". A folder with neither stays a company, its paths as
 * they are.
 */
export function readPick(files: readonly IntakeFile[]): PickRoot[] {
  const byTop = new Map<string, IntakeFile[]>();
  for (const entry of files) {
    const slash = entry.path.indexOf("/");
    const top = slash === -1 ? "" : entry.path.slice(0, slash);
    const list = byTop.get(top) ?? [];
    list.push(entry);
    byTop.set(top, list);
  }
  const roots: PickRoot[] = [];
  for (const [name, list] of byTop) {
    if (name === "") {
      roots.push({ name, kind: "loose", files: list });
      continue;
    }
    if (isYearFolder(name)) {
      roots.push({ name, kind: "year", files: list });
      continue;
    }
    if (isStageFolder(name)) {
      roots.push({ name, kind: "stage", files: list });
      continue;
    }
    const years = new Set<string>();
    const companies = new Set<string>();
    const children = new Set<string>();
    for (const { path } of list) {
      const [, first, second] = path.split("/").slice(0, -1);
      if (first === undefined) continue;
      children.add(first);
      if (isYearFolder(first)) years.add(first);
      else if (second !== undefined && isYearFolder(second)) companies.add(first);
    }
    if (companies.size > years.size) {
      // Every folder right under it is listed, with year folders or not. One
      // that looks like a fiscal year starts unticked, with a note.
      const names = [...children].sort((a, b) => a.localeCompare(b));
      roots.push({ name, kind: "container", files: list, companies: names });
    } else {
      roots.push({ name, kind: "company", files: list });
    }
  }
  return roots;
}

/** Whether a pick needs the company question. */
export function needsCompany(roots: readonly PickRoot[]): boolean {
  return roots.some((root) => root.kind === "year" || root.kind === "stage" || root.kind === "loose");
}

/** Whether a pick needs the company checklist. */
export function needsChecklist(roots: readonly PickRoot[]): boolean {
  return roots.some((root) => root.kind === "container");
}

// ─── The company checklist ──────────────────────────────────────────────────

/** Folder names left unticked at first: the client template, potential clients, engagements and archives. */
const UNTICKED_WORDS = ["template", "potential", "engagement", "archive"];

/** Whether a company folder starts ticked. A folder that looks like a fiscal year does not. */
export function tickedByDefault(name: string): boolean {
  if (isYearFolder(name)) return false;
  const lower = name.toLowerCase();
  return !UNTICKED_WORDS.some((word) => lower.includes(word));
}

/** The note under a checklist folder that looks like a fiscal year folder, not a company; null for the rest. */
export function checklistNote(name: string): string | null {
  return isYearFolder(name) ? "Looks like a fiscal year folder, not a company" : null;
}

// ─── The company question ───────────────────────────────────────────────────

function cleanClient(name: string): string {
  return name.replace(/\.+$/, "").replace(/\s+/g, " ").trim();
}

/** The company most PD file names give, or null when none does. Ties go to the first seen. */
export function companyFromNames(files: readonly IntakeFile[]): string | null {
  const counts = new Map<string, { name: string; count: number }>();
  for (const { path } of files) {
    const name = path.split("/").pop() ?? path;
    const parsed = parsePdFilename(name);
    if (!parsed?.clientName) continue;
    const clean = cleanClient(parsed.clientName);
    if (!clean) continue;
    const key = dashboardCompanyKey(clean);
    const entry = counts.get(key) ?? { name: clean, count: 0 };
    entry.count += 1;
    counts.set(key, entry);
  }
  let best: { name: string; count: number } | null = null;
  for (const entry of counts.values()) if (!best || entry.count > best.count) best = entry;
  return best?.name ?? null;
}

/**
 * The closest existing company to a guessed name: the one with the same
 * company key, else the one whose key holds the guess's (or the other way
 * round), the shortest first. Null when none is close.
 */
export function closestCompany(guess: string, companies: readonly string[]): string | null {
  const key = dashboardCompanyKey(guess);
  if (!key) return null;
  const exact = companies.find((name) => dashboardCompanyKey(name) === key);
  if (exact) return exact;
  const near = companies
    .filter((name) => {
      const other = dashboardCompanyKey(name);
      return other.includes(key) || key.includes(other);
    })
    .sort((a, b) => a.length - b.length);
  return near[0] ?? null;
}

const MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2025 - Dec 31" from "2025-12-31", the firm's year folder style. */
export function yearLabelFromDate(isoDate: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!match) return null;
  const month = Number(match[2]) - 1;
  if (month < 0 || month > 11) return null;
  return `${match[1]} - ${MONTH_SHORT[month]} ${Number(match[3])}`;
}

/** The fiscal year most PD file names give, as a year folder label, or null. */
export function yearFromNames(files: readonly IntakeFile[]): string | null {
  const counts = new Map<string, number>();
  for (const { path } of files) {
    const parsed = parsePdFilename(path.split("/").pop() ?? path);
    if (!parsed?.fiscalYearEnd) continue;
    counts.set(parsed.fiscalYearEnd, (counts.get(parsed.fiscalYearEnd) ?? 0) + 1);
  }
  let best: [string, number] | null = null;
  for (const entry of counts) if (!best || entry[1] > best[1]) best = entry;
  return best ? yearLabelFromDate(best[0]) : null;
}

/** Whether every loose file's name gives its fiscal year (then the question does not ask for one). */
function namesGiveYear(files: readonly IntakeFile[]): boolean {
  return files.every(({ path }) => Boolean(parsePdFilename(path.split("/").pop() ?? path)?.fiscalYearEnd));
}

/** What the company question asks, and its first answers. */
export type CompanyQuestion = {
  /** The guessed company (from the PD names), before matching an existing one. */
  guess: string | null;
  /** Whether a fiscal year is asked for. */
  askYear: boolean;
  /** Whether the year must be given (a stage folder says nothing of it). */
  yearRequired: boolean;
  /** The first year, from the picked folder's name or the PD names. */
  year: string | null;
  /** How the files were picked, for the question's words. */
  what: "year" | "stage" | "loose";
};

/** The company question for the roots below company level. */
export function companyQuestion(roots: readonly PickRoot[]): CompanyQuestion {
  const below = roots.filter((root) => root.kind === "year" || root.kind === "stage" || root.kind === "loose");
  const files = below.flatMap((root) => root.files);
  const stage = below.some((root) => root.kind === "stage");
  const loose = below.filter((root) => root.kind === "loose");
  const askYear = stage || loose.some((root) => !namesGiveYear(root.files));
  const yearRoot = below.find((root) => root.kind === "year");
  return {
    guess: companyFromNames(files),
    askYear,
    yearRequired: stage,
    year: yearRoot ? yearRoot.name : yearFromNames(files),
    what: stage ? "stage" : yearRoot ? "year" : "loose",
  };
}

/** The answer to the company question; the category applies to loose files only. */
export type CompanyAnswer = { companyName: string; fiscalYearLabel: string | null; category?: ImportCategory | null };

/** The checklist's answer: the company folders ticked, per folder of companies. */
export type ChecklistAnswer = Map<string, ReadonlySet<string>>;

/**
 * A file ready to send: its path as the server reads it, what the admin
 * chose, and (when the path was changed) the path it had in the pick, so
 * "Try again" can find it in the picked folder again.
 */
export type PlannedFile = IntakeFile & { context?: ImportContext; from?: string };

/** A file left out by the checklist. */
export type ExcludedFile = IntakeFile;

/**
 * The files of a pick, each path as the server reads it: a folder of
 * companies loses its own name and its unticked companies (returned as
 * `excluded`); a pick below company level gets the company (and the fiscal
 * year, for a stage folder or loose files) in front, with the same as
 * `context`. One company's folder keeps its paths.
 */
export function planPick(
  roots: readonly PickRoot[],
  checklist: ChecklistAnswer | null,
  answer: CompanyAnswer | null
): { files: PlannedFile[]; excluded: ExcludedFile[] } {
  const files: PlannedFile[] = [];
  const excluded: ExcludedFile[] = [];
  const company = answer?.companyName.trim() || null;
  const year = answer?.fiscalYearLabel?.trim() || null;
  for (const root of roots) {
    if (root.kind === "company") {
      files.push(...root.files);
      continue;
    }
    if (root.kind === "container") {
      const ticked = checklist?.get(root.name) ?? null;
      for (const entry of root.files) {
        const rest = entry.path.slice(root.name.length + 1);
        const companyFolder = rest.split("/")[0];
        if (ticked && !ticked.has(companyFolder)) excluded.push(entry);
        else files.push({ file: entry.file, path: rest, from: entry.path });
      }
      continue;
    }
    // Below company level: no company chosen leaves the paths as they are.
    if (!company) {
      files.push(...root.files);
      continue;
    }
    const context: ImportContext = { companyName: company };
    let prefix = company;
    if (root.kind === "year") {
      context.fiscalYearLabel = root.name;
    } else if (year) {
      context.fiscalYearLabel = year;
      prefix = `${company}/${year}`;
    }
    if (root.kind === "loose" && answer?.category) context.category = answer.category;
    for (const entry of root.files) files.push({ file: entry.file, path: `${prefix}/${entry.path}`, context: { ...context }, from: entry.path });
  }
  return { files, excluded };
}

/** The checklist as the run store keeps it, and back. */
export function checklistToSaved(checklist: ChecklistAnswer | null): Record<string, string[]> | undefined {
  if (!checklist) return undefined;
  return Object.fromEntries([...checklist].map(([name, ticked]) => [name, [...ticked]]));
}

export function checklistFromSaved(saved: Record<string, string[]> | undefined): ChecklistAnswer | null {
  if (!saved) return null;
  return new Map(Object.entries(saved).map(([name, ticked]) => [name, new Set(ticked)]));
}

// ─── Walking a folder picked with the browser's folder access ───────────────

/** The pieces of the File System Access API this needs, so tests can hand in their own. */
export type FolderHandle = {
  kind: "directory";
  name: string;
  values(): AsyncIterable<FolderHandle | FileEntryHandle>;
  getDirectoryHandle?(name: string): Promise<FolderHandle>;
  getFileHandle?(name: string): Promise<FileEntryHandle>;
};
export type FileEntryHandle = { kind: "file"; name: string; getFile(): Promise<File> };

/** A child of a picked folder by name and kind; null when it is gone, renamed, or no longer allowed. */
async function childOf(folder: FolderHandle, name: string, kind: "directory"): Promise<FolderHandle | null>;
async function childOf(folder: FolderHandle, name: string, kind: "file"): Promise<FileEntryHandle | null>;
async function childOf(folder: FolderHandle, name: string, kind: "directory" | "file"): Promise<FolderHandle | FileEntryHandle | null> {
  try {
    if (kind === "directory" && folder.getDirectoryHandle) return await folder.getDirectoryHandle(name);
    if (kind === "file" && folder.getFileHandle) return await folder.getFileHandle(name);
    for await (const child of folder.values()) if (child.name === name && child.kind === kind) return child;
  } catch {
    // Gone, renamed, or no longer allowed.
  }
  return null;
}

/**
 * The file at a pick path ("Applications/Halden Foods/.../PD.docx", starting
 * with the folder's own name, as walkFolderHandle gives it), read fresh from
 * the picked folder: a File the browser handed out earlier cannot be read
 * once OneDrive has changed the file, a fresh one can. Null when it is no
 * longer there.
 */
export async function freshFile(root: FolderHandle, path: string): Promise<File | null> {
  const parts = path.split("/");
  if (parts.length < 2 || parts[0] !== root.name) return null;
  let folder: FolderHandle = root;
  for (const name of parts.slice(1, -1)) {
    const next = await childOf(folder, name, "directory");
    if (!next) return null;
    folder = next;
  }
  const entry = await childOf(folder, parts[parts.length - 1]!, "file");
  if (!entry) return null;
  try {
    return await entry.getFile();
  } catch {
    return null;
  }
}

/**
 * Every file under a folder picked with showDirectoryPicker, each path
 * starting with the folder's own name (as a picked or dropped folder's
 * does). Hidden folders and files are not walked; a file that cannot be
 * opened is left out. Yields to the page between folders, and says how many
 * files it has found so far.
 */
export async function walkFolderHandle(root: FolderHandle, onFound?: (count: number) => void): Promise<IntakeFile[]> {
  const files: IntakeFile[] = [];
  const queue: Array<{ handle: FolderHandle; path: string }> = [{ handle: root, path: root.name }];
  while (queue.length > 0) {
    const { handle, path } = queue.shift()!;
    try {
      for await (const child of handle.values()) {
        if (child.name.startsWith(".")) continue;
        const childPath = `${path}/${child.name}`;
        if (child.kind === "directory") queue.push({ handle: child, path: childPath });
        else {
          try {
            files.push({ file: await child.getFile(), path: childPath });
          } catch {
            // Gone or locked since the folder was listed.
          }
        }
      }
    } catch {
      // A folder that cannot be listed is skipped.
    }
    onFound?.(files.length);
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  return files;
}

type DirectoryPickerWindow = { showDirectoryPicker?: (options?: { mode?: "read" | "readwrite"; id?: string }) => Promise<FolderHandle> };

/** Whether this browser can pick a folder with folder access (Chrome and Edge). */
export function canPickFolders(): boolean {
  return typeof window !== "undefined" && typeof (window as unknown as DirectoryPickerWindow).showDirectoryPicker === "function";
}

/** Opens the browser's folder picker; null when the person closes it. */
export async function pickFolder(): Promise<FolderHandle | null> {
  const picker = (window as unknown as DirectoryPickerWindow).showDirectoryPicker;
  if (!picker) return null;
  try {
    return await picker({ mode: "read", id: "banhall-import" });
  } catch {
    return null;
  }
}

type PermissionHandle = {
  queryPermission?: (options: { mode: "read" }) => Promise<PermissionState>;
  requestPermission?: (options: { mode: "read" }) => Promise<PermissionState>;
};

/** Asks again to read a kept folder (on a click: the browser asks the person). */
export async function mayReadFolder(handle: FolderHandle): Promise<boolean> {
  const access = handle as unknown as PermissionHandle;
  try {
    if ((await access.queryPermission?.({ mode: "read" })) === "granted") return true;
    return (await access.requestPermission?.({ mode: "read" })) === "granted";
  } catch {
    return false;
  }
}

/** A year typed for the question is usable when it has a 19xx or 20xx year in it. */
export function yearLabelOk(label: string): boolean {
  return fiscalYearOfLabel(label.trim()) !== undefined;
}
