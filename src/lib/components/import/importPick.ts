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
 *   category, and sends the choice as `context` on every file;
 * - any other folder with no fiscal year folder right under it and a name
 *   that is no company Banhall knows ("Financial Info", "Project 01"): it may
 *   be a folder inside a company, so the page asks which company it is from,
 *   with its own name ready as a new company.
 */
import { fiscalYearOfLabel, isFiscalYearFolderName, isJunkPath, isStageFolderName } from "../../../../convex/lib/ingestionClassify";
import { dashboardCompanyKey } from "../../../../shared/dashboardProjection";
import { parsePdFilename } from "../../../../shared/pdFilename";
import type { ImportCategory, ImportContext } from "./importContract";
import type { IntakeFile } from "./importIntake";
import type { SkipEntry } from "./importSkips";

/**
 * What one dropped or picked top folder (or the loose files) is. "unknown":
 * a folder that is neither a year, a stage, a company with fiscal year
 * folders, nor a company Banhall knows; the page asks whose it is.
 */
export type RootKind = "container" | "company" | "year" | "stage" | "loose" | "unknown";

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

/** Marks of a company's own name a stage folder never has: another script, an emoji, a number of 3 or more digits. */
const COMPANY_NAME_MARKS = /[^\x00-\x7F\p{P}\p{Z}]|[0-9]{3,}/u;

/**
 * A stage folder: Submitted, Resubmitted, To be submitted, Drafts, In Review,
 * WIP, Audio, Supporting documents. The server's own test first, so the page
 * and the server agree ("Resubmitted" is one; "1020195 Review" and "株式会社
 * Submitted" are companies), then the page's extra names on the same terms.
 */
export function isStageFolder(name: string): boolean {
  if (isStageFolderName(name)) return true;
  return !COMPANY_NAME_MARKS.test(name) && STAGE_NAMES.has(folderWords(name));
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
 * folder are "loose". A folder with neither is a company when its name is
 * one of `knownCompanies` (by company key), and "unknown" otherwise, so the
 * page asks whose it is instead of making "Financial Info" a company. With
 * no `knownCompanies` given (the import dry run), such a folder stays a
 * company, its paths as they are.
 */
export function readPick(files: readonly IntakeFile[], knownCompanies?: readonly string[]): PickRoot[] {
  const knownKeys = knownCompanies ? new Set(knownCompanies.map(dashboardCompanyKey).filter(Boolean)) : null;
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
    } else if (years.size === 0 && knownKeys && !knownKeys.has(dashboardCompanyKey(name))) {
      roots.push({ name, kind: "unknown", files: list });
    } else {
      roots.push({ name, kind: "company", files: list });
    }
  }
  return roots;
}

/** The kinds of root the company question is asked for. */
function asksCompany(root: PickRoot): boolean {
  return root.kind === "year" || root.kind === "stage" || root.kind === "loose" || root.kind === "unknown";
}

/** Whether a pick needs the company question. */
export function needsCompany(roots: readonly PickRoot[]): boolean {
  return roots.some(asksCompany);
}

/**
 * Whether the company question offers "Sort them later" (send with no
 * company, to be sorted on To review). Not when it asks about a folder
 * Banhall could not place: sent as it is, the server would take that
 * folder's own name ("Financial Info") as the company, so the admin picks a
 * company (the folder's name is on the list for a new company) or cancels.
 */
export function offersSortLater(roots: readonly PickRoot[]): boolean {
  return needsCompany(roots) && !roots.some((root) => root.kind === "unknown");
}

/**
 * Whether a pick would send a folder Banhall could not place with no company
 * chosen for it, so as its own company (a Resume where a different folder
 * was picked than the kept run's): it must be asked about first.
 */
export function unplacedWithoutCompany(roots: readonly PickRoot[], answer: CompanyAnswer | null): boolean {
  return roots.some((root) => root.kind === "unknown") && !folderNameOf(answer?.companyName);
}

/**
 * A pick read again to carry on a kept run: a folder the first run read as
 * a company or as "unknown" keeps that reading, so its paths come out the
 * same even when the companies Banhall knows have changed since.
 */
export function withSavedKinds(roots: readonly PickRoot[], saved: ReadonlyArray<{ name: string; kind: RootKind }>): PickRoot[] {
  const before = new Map(saved.map((root) => [root.name, root.kind]));
  return roots.map((root) => {
    const kind = before.get(root.name);
    const swappable = (value: RootKind | undefined) => value === "company" || value === "unknown";
    return kind && kind !== root.kind && swappable(kind) && swappable(root.kind) ? { ...root, kind } : root;
  });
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
  what: "year" | "stage" | "loose" | "folder";
  /**
   * The name of the one folder Banhall could not place ("unknown"), offered
   * as a new company so a new company's own folder is one click; null when
   * there is none, or more than one.
   */
  folderName: string | null;
};

/** The company question for the roots below company level, and for folders Banhall could not place. */
export function companyQuestion(roots: readonly PickRoot[]): CompanyQuestion {
  const below = roots.filter(asksCompany);
  const files = below.flatMap((root) => root.files);
  const stage = below.some((root) => root.kind === "stage");
  const unknown = below.filter((root) => root.kind === "unknown");
  const unsure = below.filter((root) => root.kind === "loose" || root.kind === "unknown");
  const askYear = stage || unsure.some((root) => !namesGiveYear(root.files));
  const yearRoot = below.find((root) => root.kind === "year");
  return {
    guess: companyFromNames(files),
    askYear,
    yearRequired: stage,
    year: yearRoot ? yearRoot.name : yearFromNames(files),
    what: stage ? "stage" : yearRoot ? "year" : unknown.length > 0 ? "folder" : "loose",
    folderName: unknown.length === 1 ? unknown[0]!.name : null,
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
 * A name used as one folder of a path, cleaned the way the server cleans
 * the company and fiscal year a page sends (convex/lib/ingestionClassify.ts
 * contextPath): slashes become " - ", spaces are tidied, at most 200
 * characters. So the path planned here is the path the server stores.
 */
export function folderNameOf(raw: string | null | undefined): string | null {
  const cleaned = raw?.replace(/[\\/]+/g, " - ").replace(/\s+/g, " ").trim().slice(0, 200);
  return cleaned && cleaned !== "." && cleaned !== ".." ? cleaned : null;
}

/**
 * The files of a pick, each path as the server reads it: a folder of
 * companies loses its own name and its unticked companies (returned as
 * `excluded`); a pick below company level gets the company (and the fiscal
 * year, for a stage folder or loose files) in front, with the same as
 * `context`. A folder Banhall could not place ("unknown") goes inside the
 * chosen company, or is that company's own folder when it has the
 * company's name. One company's folder keeps its paths.
 */
export function planPick(
  roots: readonly PickRoot[],
  checklist: ChecklistAnswer | null,
  answer: CompanyAnswer | null
): { files: PlannedFile[]; excluded: ExcludedFile[] } {
  const files: PlannedFile[] = [];
  const excluded: ExcludedFile[] = [];
  const company = folderNameOf(answer?.companyName);
  const year = folderNameOf(answer?.fiscalYearLabel);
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
    // Below company level: no company chosen ("Sort them later") leaves the
    // paths as they are, to be sorted on To review. A folder Banhall could
    // not place is never sent this way from the page (offersSortLater,
    // unplacedWithoutCompany); the import dry run reads it as a company.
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
    // The folder is the chosen company's own: its name gives way to the company's.
    const own = root.kind === "unknown" && dashboardCompanyKey(root.name) === dashboardCompanyKey(company);
    for (const entry of root.files) {
      const path = own ? `${prefix}/${entry.path.slice(root.name.length + 1)}` : `${prefix}/${entry.path}`;
      files.push({ file: entry.file, path, context: { ...context }, from: entry.path });
    }
  }
  return { files, excluded };
}

/**
 * Folders and files the walk could not open, with paths as the planned files
 * have them: under a folder of companies, without that folder's name, and
 * none under a company folder the checklist offered and the admin left
 * unticked (nothing of it is sent). A company folder that could not be
 * opened at all has no files, so the checklist never offered it: it is still
 * listed. The rest keep the path they had in the pick.
 */
export function planWalkSkips(roots: readonly PickRoot[], checklist: ChecklistAnswer | null, skips: readonly SkipEntry[]): SkipEntry[] {
  const containers = new Map(
    roots
      .filter((root) => root.kind === "container")
      .map((root) => [root.name, { root, offered: root.companies ? new Set(root.companies) : null }])
  );
  const out: SkipEntry[] = [];
  for (const skip of skips) {
    const slash = skip.path.indexOf("/");
    const found = slash === -1 ? undefined : containers.get(skip.path.slice(0, slash));
    if (!found) {
      out.push(skip);
      continue;
    }
    const { root } = found;
    const rest = skip.path.slice(root.name.length + 1);
    const top = rest.split("/")[0]!;
    const ticked = checklist?.get(root.name);
    // Without the list of offered folders (a kept run read again with no files), any unticked one counts as offered.
    const offered = found.offered ? found.offered.has(top) : true;
    if (ticked && offered && !ticked.has(top)) continue;
    out.push({ ...skip, path: rest });
  }
  return out;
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

/** The words for a folder the walk could not open. */
export const UNREADABLE_FOLDER_DETAIL =
  "Could not open this folder, so none of its files were added. If it is in OneDrive, check that it is synced, then add it again.";
/** The words for a file the walk could not open. */
export const UNREADABLE_WALK_FILE_DETAIL =
  "Could not open this file while reading the folder. If it is in OneDrive, make it available offline, then add it again.";

/**
 * Every file under a folder picked with showDirectoryPicker, each path
 * starting with the folder's own name (as a picked or dropped folder's
 * does). Hidden folders and files, system files (Thumbs.db, desktop.ini,
 * __MACOSX) and Office lock files ("~$PD.docx") are not walked, the same junk
 * a drop leaves out (often locked, they would only be listed as unreadable).
 * A folder that cannot be
 * listed and a file that cannot be opened are never dropped without a word:
 * each goes to `onSkip` as "unreadable", its detail saying folder or file,
 * so it is listed under "Not taken in". Yields to the page between folders,
 * and says how many files it has found so far.
 */
export async function walkFolderHandle(
  root: FolderHandle,
  onFound?: (count: number) => void,
  onSkip?: (skip: SkipEntry) => void
): Promise<IntakeFile[]> {
  const files: IntakeFile[] = [];
  const queue: Array<{ handle: FolderHandle; path: string }> = [{ handle: root, path: root.name }];
  while (queue.length > 0) {
    const { handle, path } = queue.shift()!;
    try {
      for await (const child of handle.values()) {
        if (isJunkPath(child.name)) continue;
        const childPath = `${path}/${child.name}`;
        if (child.kind === "directory") queue.push({ handle: child, path: childPath });
        else {
          try {
            files.push({ file: await child.getFile(), path: childPath });
          } catch {
            // Gone or locked since the folder was listed.
            onSkip?.({ path: childPath, reason: "unreadable", detail: UNREADABLE_WALK_FILE_DETAIL });
          }
        }
      }
    } catch {
      // A folder that cannot be listed (or stops part way): listed, never dropped.
      onSkip?.({ path, reason: "unreadable", detail: UNREADABLE_FOLDER_DETAIL });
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
