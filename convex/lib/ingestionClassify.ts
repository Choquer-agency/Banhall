// Pure classification helpers for OneDrive corpus ingestion (BNH-17).
// Shared by the Graph delta sync (convex/ingestionSync.ts, node) and the
// crawler upload endpoint (convex/http.ts, default runtime) — keep this file
// framework-free and Node-free.

import { dashboardCompanyKey } from "../../shared/dashboardProjection";
import {
  parsePdFilename,
  splitCamelCase,
  type ParsedPdFilename,
  type PdVersionCode,
} from "../../shared/pdFilename";

// File types worth staging. Everything else (images, drawings, ...) is
// skipped. Spreadsheets (2026-12-10, Import at real scale) come in as
// supporting files and are read with a row cap (SPREADSHEET_MAX_ROWS); they
// are never a final PD, a draft or a review copy.
export const SPREADSHEET_EXTENSIONS: ReadonlySet<string> = new Set(["xlsx", "xls", "csv"]);
export const INGEST_EXTENSIONS: ReadonlySet<string> = new Set([
  "docx",
  "doc",
  "pdf",
  "txt",
  "vtt",
  ...SPREADSHEET_EXTENSIONS,
]);
/**
 * The size limit for a file sent in its request body (the uploader's old
 * /ingestion/upload route) and for any type not in LARGE_FILE_EXTENSIONS.
 */
export const MAX_FILE_BYTES = 15 * 1024 * 1024;
/**
 * The size limit for a PDF sent through an upload URL (the Import page and
 * the uploader's /ingestion/upload-url route): its bytes go straight to
 * storage, never through a function's memory.
 */
export const MAX_LARGE_FILE_BYTES = 50 * 1024 * 1024;
/**
 * Types that may use MAX_LARGE_FILE_BYTES through an upload URL: PDFs only.
 * A spreadsheet keeps the 15 MB limit, because the reader unzips a workbook
 * whole and a big one can run it out of memory.
 */
export const LARGE_FILE_EXTENSIONS: ReadonlySet<string> = new Set(["pdf"]);
/** Rows per sheet the server reads from an imported spreadsheet. */
export const SPREADSHEET_MAX_ROWS = 5_000;

/**
 * The largest file of this name a route takes: "upload_url" for bytes sent
 * through an upload URL, "body" for bytes sent in the request itself.
 */
export function maxFileBytesFor(fileName: string, route: "upload_url" | "body"): number {
  return route === "upload_url" && LARGE_FILE_EXTENSIONS.has(extensionOf(fileName))
    ? MAX_LARGE_FILE_BYTES
    : MAX_FILE_BYTES;
}

export function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot === -1 ? "" : name.slice(dot + 1).toLowerCase();
}

/**
 * What a file is, for the Import sheet (2026-11-11). Finer than `docKind`,
 * which pairing, approval and porting still read and which stays as it was.
 */
export const INGESTION_CATEGORIES = [
  "final_pd", // a Word file in a submission folder, same test as docKind "pd"
  "draft", // under a draft or work-in-progress folder
  "review_copy", // under a folder for documents in review
  "transcript", // under an Audio folder, same test as docKind "transcript"
  "supporting", // anything else inside a fiscal year folder
  "company_file", // at the client level, outside any fiscal year folder
  "unknown", // no client folder at all
] as const;
export type IngestionCategory = (typeof INGESTION_CATEGORIES)[number];

export type Classified = {
  clientName?: string;
  fiscalYearLabel?: string;
  fiscalYear?: number;
  docKind: "pd" | "transcript" | "supporting" | "unknown";
  pairGroupKey: string;
  category: IngestionCategory;
  /** dashboardCompanyKey(clientName), the key projects are grouped by. */
  companyKey?: string;
  /**
   * From readLabelFiscalYearEnd; set whenever the label holds a year. A
   * final PD's own file name date fills in a day the label left out.
   */
  fiscalYearEnd?: number;
  /** True when neither the label nor a final PD's name gave the day. */
  fiscalYearEndAssumed?: boolean;
  // From the file name (shared/pdFilename.ts): for a final_pd whose name
  // follows the PD scheme, and for a review_copy or draft whose name follows
  // it and carries a version token. Initials are text only, never linked to
  // a user.
  pdNumber?: string;
  versionCode?: PdVersionCode;
  versionNumber?: number;
  writerInitials?: string;
  reviewerInitials?: string;
  /** True when slot 2 reviewer initials in the filename were all lowercase (e.g. ".mo"). */
  reviewerInProgress?: boolean;
  /** Slot 3 initials from the filename (accepted client edits). */
  clientInitials?: string;
  /** Slot 4 initials from the filename (financial reviewer). */
  financialInitials?: string;
  /**
   * 2026-11-17: every initials group of a version token with three or four
   * ("T0.DW.PN.KT"), kept alongside the unpacked positional slots.
   */
  initialsGroups?: string[];
  pdTitle?: string;
  /** `${companyKey}::${fiscalYear}::${pdNumber}` when all three exist, linking W/R/T/S versions of one PD. */
  versionChainKey?: string;
};

/** Extensions that can carry a scheme-named PD file name. */
const PD_PARSE_EXTENSIONS = new Set(["docx", "doc", "pdf"]);

/** True when a folder name represents a submission stage (excludes "Unsubmitted" / "Not submitted"). */
function isSubmitFolder(segment: string): boolean {
  const name = stageFolderName(segment);
  if (/\b(?:unsubmitted|not submitted)\b/.test(name)) return false;
  return startsWord(name, "submit") || /\bresubmit/.test(name);
}

/** Strip a stray trailing period on a filename-derived client name ("Segra International Corp." -> "Segra International Corp"). */
function cleanFilenameClientName(name: string): string {
  return name.replace(/\.+$/, "").trim();
}

/** The stage a folder name marks. */
type FolderStage = "submit" | "review" | "draft";

/** True when `word` starts a word in `name`: at the start or after a non-letter. */
function startsWord(name: string, word: string): boolean {
  return new RegExp(`(?:^|[^a-z])${word}`).test(name);
}

/**
 * Folder names that mark a stage. Each folder name is tried against these in
 * order, so "Submitted for review" is a submit folder. Names are compared
 * after stageFolderName, so case, punctuation, extra spaces, CamelCase and
 * numbering prefixes ("2. In Review", "Work-in-Progress", "InReview") do not
 * matter.
 *
 * "submit", "review" and "draft" must start a word, so "Reviewed",
 * "2. Drafts" and "To be submitted" match but "Preview images", "Overdraft
 * facility" and "Resubmittal" do not; "wip" and "work in progress" must be
 * whole words. The submit rule here only stops the walk up the path: whether
 * a file is a final PD is still docKind's plain "submit" substring test on
 * the file's own folder, unchanged from main.
 */
const STAGE_FOLDER_RULES: ReadonlyArray<{
  stage: FolderStage;
  workInProgress?: boolean;
  test: (name: string) => boolean;
}> = [
  {
    stage: "submit",
    test: (name) => !/\b(?:unsubmitted|not submitted)\b/.test(name) && startsWord(name, "submit"),
  },
  { stage: "review", test: (name) => startsWord(name, "review") },
  { stage: "draft", test: (name) => startsWord(name, "draft") },
  // A work-in-progress folder holds drafts, but also invoices and tax
  // returns: only a Word or text file under it is a draft (nearestStage).
  { stage: "draft", workInProgress: true, test: (name) => /\bwork in progress\b/.test(name) || /\bwip\b/.test(name) },
];

/** Words a folder name made only of stage words may hold ("2. Submitted for review"). */
const STAGE_ONLY_WORDS = new Set([
  "submit",
  "submits",
  "submitted",
  "submission",
  "submissions",
  "resubmit",
  "resubmitted",
  "resubmission",
  "to",
  "be",
  "for",
  "in",
  "review",
  "reviews",
  "reviewed",
  "draft",
  "drafts",
  "wip",
  "work",
  "progress",
  "audio",
]);

/**
 * The words of a folder name for the stage folder tests, with short
 * numbering ("2.", "01 -") left out; null when the name holds anything a
 * stage folder never does. A letter of another script or an emoji
 * ("株式会社 Submitted", "🚀 Drafts") and a number of three or more digits
 * ("1020195 Review") are part of a company's name, so they are kept, never
 * stripped. Punctuation and spaces of any script are only separators.
 */
function stageFolderWords(segment: string): string[] | null {
  if (/[^\x00-\x7F\p{P}\p{Z}]/u.test(segment)) return null;
  const words = stageFolderName(segment).split(" ").filter(Boolean);
  if (words.some((word) => /^[0-9]{3,}$/.test(word))) return null;
  return words.filter((word) => !/^[0-9]+$/.test(word));
}

/**
 * True when a folder name is a stage folder and nothing else: "Submitted",
 * "Resubmitted", "Drafts", "WIP", "In Review", "Audio", "2. To be
 * submitted". A company whose name starts with a stage word ("Draftline
 * Foods", "Review Corp") is not one: every word must be a stage word, with
 * at most short numbering in front (stageFolderWords).
 */
export function isStageFolderName(segment: string): boolean {
  if (isAudioFolder(segment)) return true;
  const named = stageFolderWords(segment);
  if (!named || named.length === 0) return false;
  if (!named.every((word) => STAGE_ONLY_WORDS.has(word))) return false;
  const name = named.join(" ");
  // "Resubmitted" and "Submissions" are stage folders too, though only a
  // folder holding "submit" or "resubmit" makes a final PD (isSubmitFolder).
  return /\b(?:re)?submi(?:t|ss)/.test(name) || STAGE_FOLDER_RULES.some((rule) => rule.test(name));
}

/**
 * True when a folder is an Audio folder: "Audio", "AuDiO", "2. Audio", "01 -
 * Audio". Its files are transcripts, at any depth. Lower case first, so a
 * name in odd capitals is never split as CamelCase.
 */
function isAudioFolder(segment: string): boolean {
  return stageFolderWords(segment.toLowerCase())?.join(" ") === "audio";
}

/**
 * Folders of money papers (2026-12-10): "Financial Info", "Invoices", "Tax
 * returns", "Payroll". A file under one is a supporting file, never a draft
 * or a review copy, whatever folder holds that folder. Whole words or
 * phrases only, so "SR&ED Tax Credit" and "Taxonomy" are not money folders:
 * "tax" on its own says nothing.
 */
const FINANCIAL_FOLDER =
  /\b(?:financ(?:e|es|ial|ials)|financial info|invoices?|tax returns?|taxes|accounting|payroll|receipts?|expenses?|bank statements?)\b/;
function isFinancialFolder(name: string): boolean {
  return FINANCIAL_FOLDER.test(name);
}

/** Facts about a path that the category rules read. */
type PathFacts = {
  clientName?: string;
  fiscalYear?: number;
  docKind: Classified["docKind"];
  /** The stage of the nearest folder below the fiscal year folder that marks one. */
  nearestStage?: FolderStage;
  /** True when the path starts at a bare stage folder (no company, no year). */
  startsAtStage: boolean;
};

/**
 * The category rules. The first rule that matches wins; when none does the
 * file is "supporting".
 *
 * Precedence: an Audio folder anywhere on the path wins, because it says what
 * the file is, not how far along it is. A final PD comes next; its test looks
 * at the file's own folder, the nearest one. Then a path with no client
 * folder is unknown, and a path with no fiscal year folder is a company file.
 * Inside a fiscal year folder, the nearest folder to the file that marks a
 * stage decides: "Drafts/In Review/x.docx" is a review copy and
 * "In Review/Drafts/x.docx" is a draft. A nearest submit folder that does not
 * make a final PD (a PDF, or a subfolder such as "To be submitted/Old")
 * leaves the file as supporting rather than looking further up.
 */
const CATEGORY_RULES: ReadonlyArray<{
  category: IngestionCategory;
  when: (facts: PathFacts) => boolean;
}> = [
  { category: "transcript", when: (f) => f.docKind === "transcript" },
  { category: "final_pd", when: (f) => f.docKind === "pd" },
  // A path that starts at a bare stage folder keeps that stage with no
  // company or year.
  { category: "review_copy", when: (f) => f.startsAtStage && f.nearestStage === "review" },
  { category: "draft", when: (f) => f.startsAtStage && f.nearestStage === "draft" },
  // A path that starts at a fiscal year folder has a year but no company: it
  // keeps the stage its folders give and waits for a person to set the company.
  { category: "unknown", when: (f) => f.clientName === undefined && f.fiscalYear === undefined },
  { category: "company_file", when: (f) => f.fiscalYear === undefined },
  { category: "review_copy", when: (f) => f.nearestStage === "review" },
  { category: "draft", when: (f) => f.nearestStage === "draft" },
];

/**
 * Split CamelCase ("InReview" → "In Review"), lower-case, read punctuation
 * and underscores as spaces, collapse spaces.
 */
function stageFolderName(segment: string): string {
  return splitCamelCase(segment)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * Walk the folders below the fiscal year folder (which is at `yearIndex`),
 * nearest to the file first.
 * A spreadsheet has no stage (it is never a PD). A folder of money papers
 * stops the walk with no stage. A PDF under a work-in-progress folder
 * ("WIP/Financial Info", "WIP") is an invoice or a return far more often
 * than a draft, so that folder gives it no stage; a "Drafts" folder still does.
 */
function nearestStage(segments: string[], ext: string, yearIndex = 1): FolderStage | undefined {
  if (SPREADSHEET_EXTENSIONS.has(ext)) return undefined;
  const below = segments.slice(yearIndex + 1).map(stageFolderName);
  // A money folder anywhere below the year wins, even over a stage folder
  // inside it ("Financial Info/Drafts/T2.pdf" is a supporting file).
  if (below.some(isFinancialFolder)) return undefined;
  for (let i = below.length - 1; i >= 0; i--) {
    const name = below[i];
    const rule = STAGE_FOLDER_RULES.find((r) => r.test(name));
    if (!rule) continue;
    if (rule.workInProgress && ext === "pdf") return undefined;
    return rule.stage;
  }
  return undefined;
}

/** The categories whose file name is read for the PD scheme fields. */
const PD_NAME_CATEGORIES: ReadonlySet<IngestionCategory> = new Set([
  "final_pd",
  "review_copy",
  "draft",
]);

/** A parsed name's fiscal year end (calendar-valid yyyy-mm-dd), as numbers. */
function nameFiscalYearEnd(
  parsed: ParsedPdFilename | null
): { year: number; month: number; day: number } | undefined {
  if (!parsed?.fiscalYearEnd) return undefined;
  const [year, month, day] = parsed.fiscalYearEnd.split("-").map(Number);
  return { year, month: month - 1, day };
}

/** A 19xx or 20xx year that is not part of a longer number. */
const YEAR_IN_TEXT = /(?<![0-9])(?:19|20)\d{2}(?![0-9])/;

/**
 * The fiscal year a fiscal year folder's name gives ("2025 - Mar 31" gives
 * 2025): its first 19xx or 20xx that is not part of a longer number
 * ("1020195 Ontario Inc" has none), or undefined when it has none. classify
 * reads a path's second folder with it, and the Import page reads a dropped
 * folder's shape with it (src/lib/components/import/importIntake.ts).
 */
export function fiscalYearOfLabel(label: string | undefined): number | undefined {
  const yearMatch = label?.match(YEAR_IN_TEXT);
  return yearMatch ? Number(yearMatch[0]) : undefined;
}

/**
 * `<Client>/<Fiscal year>/…` convention (Jun 19 meeting): PDs are Word docs
 * whose immediate folder is a submission folder ("Submitted",
 * "To be submitted", …); transcripts live under an Audio folder inside
 * WIP/Technical.
 */
export function classify(
  relPath: string,
  fileName: string,
  categoryOverride?: Classified["category"]
): Classified {
  const segments = relPath.split("/").filter(Boolean);
  const parent = segments[segments.length - 1] ?? "";
  const ext = extensionOf(fileName);
  const isAudio = segments.some(isAudioFolder);

  // Always inspect scheme-named PD filenames for Word/PDF files outside Audio
  // so T0/S0 final equivalence, R/W draft separation, and flat/loose drops
  // preserve every filename signal (2026-12-01 amendment).
  const parsed =
    (!isAudio || (categoryOverride !== undefined && PD_NAME_CATEGORIES.has(categoryOverride))) &&
    PD_PARSE_EXTENSIONS.has(ext)
      ? parsePdFilename(fileName)
      : null;
  const fromNameDate = nameFiscalYearEnd(parsed);

  let clientName: string | undefined = segments[0];
  let fiscalYearLabel: string | undefined = segments[1];
  let fiscalYear = fiscalYearOfLabel(fiscalYearLabel);
  // A path that starts at a fiscal year folder ("2026 - Jul 31/Drafts/x.docx",
  // a folder picked inside a company with no company given): that folder is
  // the year, never a company. The company is the one a scheme-named file
  // gives, or none, and the file waits for a person to set it.
  //
  // A path that starts at a bare stage folder ("Submitted/x.docx", "Drafts",
  // "Audio": a stage folder picked on its own and sorted later) has no
  // company and no year either: its stage folders count from the top
  // (yearIndex -1), and the file waits for a person to set the company.
  const yearIndex =
    segments[0] === undefined
      ? 1
      : isFiscalYearFolderName(segments[0])
        ? 0
        : isStageFolderName(segments[0])
          ? -1
          : 1;
  if (yearIndex === -1) {
    fiscalYearLabel = undefined;
    fiscalYear = undefined;
    clientName = parsed?.clientName ? cleanFilenameClientName(parsed.clientName) || undefined : undefined;
  } else if (yearIndex === 0) {
    fiscalYearLabel = segments[0];
    fiscalYear = fiscalYearOfLabel(fiscalYearLabel);
    clientName = parsed?.clientName ? cleanFilenameClientName(parsed.clientName) || undefined : undefined;
  }

  // Flat folder ("Sample PDs for scraper/<file>") or loose file ("<file>") with
  // no `<Client>/<Fiscal year>` folder hierarchy: read client and fiscal year
  // directly from the scheme-named PD filename.
  if (fiscalYear === undefined && parsed?.clientName) {
    const cleanedNameClient = cleanFilenameClientName(parsed.clientName);
    if (
      !clientName ||
      dashboardCompanyKey(clientName) !== dashboardCompanyKey(cleanedNameClient)
    ) {
      clientName = cleanedNameClient;
    }
    if (fromNameDate) {
      fiscalYear = fromNameDate.year;
      fiscalYearLabel = parsed.fiscalYearEnd;
    }
  }

  let docKind: Classified["docKind"] = "supporting";
  let versionCategory: IngestionCategory | undefined;
  if (isAudio) {
    docKind = "transcript";
  } else if (parsed?.versionCode === "T" || parsed?.versionCode === "S") {
    // T0 and S0 are the same final PD state (both Word and PDF).
    docKind = "pd";
    versionCategory = "final_pd";
  } else if (parsed?.versionCode === "R") {
    docKind = "supporting";
    versionCategory = "review_copy";
  } else if (parsed?.versionCode === "W") {
    docKind = "supporting";
    versionCategory = "draft";
  } else if (isSubmitFolder(parent) && (ext === "docx" || ext === "doc")) {
    docKind = "pd";
  } else if (yearIndex === 1 && (!clientName || !fiscalYearLabel)) {
    docKind = "unknown";
  }

  const facts: PathFacts = {
    clientName,
    fiscalYear,
    docKind,
    nearestStage: nearestStage(segments, ext, yearIndex),
    startsAtStage: yearIndex === -1,
  };
  // A category a person set wins; otherwise a scheme version code (T/S/R/W)
  // decides before falling back to folder-based stage rules.
  const category =
    categoryOverride ??
    versionCategory ??
    CATEGORY_RULES.find((rule) => rule.when(facts))?.category ??
    "supporting";

  const companyKey = clientName === undefined ? undefined : dashboardCompanyKey(clientName);
  const classified: Classified = {
    clientName,
    fiscalYearLabel,
    fiscalYear,
    docKind,
    pairGroupKey: pairGroupKeyFor(companyKey, fiscalYear),
    category,
  };
  if (companyKey !== undefined) classified.companyKey = companyKey;

  if (fiscalYear !== undefined) {
    const end = readLabelFiscalYearEnd(fiscalYearLabel, fiscalYear);
    classified.fiscalYearEnd = end.fiscalYearEnd;
    classified.fiscalYearEndAssumed = end.assumed;
    // A scheme PD's filename date ("... 2025-03-31 ...") fills in the exact
    // year-end day when the folder label omitted it, for all PD categories.
    if (
      PD_NAME_CATEGORIES.has(category) &&
      end.assumed &&
      fromNameDate &&
      fromNameDate.year === fiscalYear &&
      (end.month === undefined || end.month === fromNameDate.month)
    ) {
      classified.fiscalYearEnd = Date.UTC(fromNameDate.year, fromNameDate.month, fromNameDate.day);
      classified.fiscalYearEndAssumed = false;
    }
  } else if (PD_NAME_CATEGORIES.has(category) && fromNameDate) {
    classified.fiscalYear = fromNameDate.year;
    classified.fiscalYearLabel = parsed?.fiscalYearEnd;
    classified.fiscalYearEnd = Date.UTC(fromNameDate.year, fromNameDate.month, fromNameDate.day);
    classified.fiscalYearEndAssumed = false;
    classified.pairGroupKey = pairGroupKeyFor(companyKey, fromNameDate.year);
  }

  // Keep parsed PD scheme fields on all PD categories (and on any file with a
  // parsed version token so labels are never lost).
  if (parsed && (category === "final_pd" || parsed.versionCode !== undefined)) {
    if (parsed.projectNumber !== undefined) classified.pdNumber = parsed.projectNumber;
    if (parsed.versionCode !== undefined) classified.versionCode = parsed.versionCode;
    if (parsed.revision !== undefined) classified.versionNumber = Number(parsed.revision);
    if (parsed.writerInitials !== undefined) classified.writerInitials = parsed.writerInitials;
    if (parsed.reviewerInitials !== undefined) classified.reviewerInitials = parsed.reviewerInitials;
    if (parsed.reviewerInProgress !== undefined) classified.reviewerInProgress = parsed.reviewerInProgress;
    if (parsed.clientInitials !== undefined) classified.clientInitials = parsed.clientInitials;
    if (parsed.financialInitials !== undefined) classified.financialInitials = parsed.financialInitials;
    if (parsed.initialsGroups !== undefined) classified.initialsGroups = parsed.initialsGroups;
    if (parsed.title !== undefined) classified.pdTitle = parsed.title;
  }
  const chainKey = versionChainKeyFor(classified.companyKey, classified.fiscalYear, classified.pdNumber);
  if (chainKey !== undefined) classified.versionChainKey = chainKey;
  return classified;
}

/** Grouping key linking W/R/T/S versions of one PD across categories, or undefined when incomplete. */
export function versionChainKeyFor(
  companyKey?: string,
  fiscalYear?: number,
  pdNumber?: string
): string | undefined {
  const raw = pdNumber?.trim().toLowerCase();
  if (!companyKey || fiscalYear === undefined || !raw) return undefined;
  // Normalize leading zeros ("01" -> "1", "01a" -> "1a") so typed and parsed numbers stay in one chain.
  const normalizedNum = raw.replace(/^0+(?=\d)/, "");
  return `${companyKey}::${fiscalYear}::${normalizedNum}`;
}

/** The labels stored on an ingestionItems row, worked out from its path. */
export type IngestionLabels = Pick<
  Classified,
  | "category"
  | "companyKey"
  | "fiscalYearEnd"
  | "fiscalYearEndAssumed"
  | "pdNumber"
  | "versionCode"
  | "versionNumber"
  | "writerInitials"
  | "reviewerInitials"
  | "reviewerInProgress"
  | "clientInitials"
  | "financialInitials"
  | "initialsGroups"
  | "pdTitle"
  | "versionChainKey"
>;

/**
 * The pairing group of a company and fiscal year (2026-11-11): the company key
 * (dashboardCompanyKey of the client name) and the fiscal year number, "?" for
 * either one missing. Main built it from the raw client folder name and the
 * raw fiscal year folder label, so a person's fix to a year end, or a company
 * name typed with other capitals or spacing, moved a file out of its pair.
 * Two rows of one company and one fiscal year now always share a group,
 * whatever their folders are called.
 *
 * Known and accepted: two fiscal year ends in one calendar year (a company
 * that changed its year end, say Mar 31 and Dec 31 2025) share one group.
 */
export function pairGroupKeyFor(companyKey?: string, fiscalYear?: number): string {
  return `${companyKey ?? "?"}::${fiscalYear ?? "?"}`;
}

/** classify for a stored item: its `path` holds the folders and the file. */
export function classifyItemPath(
  path: string,
  name: string,
  categoryOverride?: Classified["category"]
): Classified {
  const folders = path.split("/").filter(Boolean).slice(0, -1).join("/");
  return classify(folders, name, categoryOverride);
}

/**
 * The stored labels for an item, from its stored `path` (folders and file)
 * and `name`. Every key is present, undefined when it does not apply, so a
 * patch after a move also clears a label the old path had.
 */
export function labelsForItemPath(path: string, name: string): IngestionLabels {
  return labelsOf(classifyItemPath(path, name));
}

/** The label fields of a classify result, every key present. */
export function labelsOf(c: Classified): IngestionLabels {
  return {
    category: c.category,
    companyKey: c.companyKey,
    fiscalYearEnd: c.fiscalYearEnd,
    fiscalYearEndAssumed: c.fiscalYearEndAssumed,
    pdNumber: c.pdNumber,
    versionCode: c.versionCode,
    versionNumber: c.versionNumber,
    writerInitials: c.writerInitials,
    reviewerInitials: c.reviewerInitials,
    reviewerInProgress: c.reviewerInProgress,
    clientInitials: c.clientInitials,
    financialInitials: c.financialInitials,
    initialsGroups: c.initialsGroups,
    pdTitle: c.pdTitle,
    versionChainKey: c.versionChainKey,
  };
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/**
 * Fiscal-year folder label ("2025 - Dec 31") → a projects.fiscalYearEnd
 * timestamp. Grouping only depends on the UTC year (dashboardFiscalYear), so
 * when no month/day suffix parses the Dec 31 fallback is safe.
 *
 * Known gap, kept on purpose: it can take the day out of the year ("FYE June
 * 2025" gives June 20, "31 December 2025" gives Dec 20) and does not check
 * the day fits the month. Porting depends on these exact results, so it is
 * left as it is; the Import labels use the stricter readLabelFiscalYearEnd.
 */
export function fiscalYearEndFromLabel(
  label: string | undefined,
  fiscalYear: number
): number {
  const match = label?.match(
    /(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s*(\d{1,2})/i
  );
  if (match) {
    const monthIdx = MONTHS.indexOf(match[1].toLowerCase());
    const day = Number(match[2]);
    if (monthIdx >= 0 && day >= 1 && day <= 31) {
      return Date.UTC(fiscalYear, monthIdx, day);
    }
  }
  return Date.UTC(fiscalYear, 11, 31);
}

/** A whole month name or its short form ("Mar", "March", "Sept."), lower case. */
const MONTH_WORD =
  /(?:^|[^a-z])(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?![a-z])\.?/;
/** A day right after the month: "Mar 31", "March 31,", "Mar-31", "Mar 31st". */
const DAY_AFTER_MONTH = /^[\s,_-]*(\d{1,2})(?:st|nd|rd|th)?(?![0-9a-z])/;
/** A day right before the month, not part of a longer number: "31 March", "31-Mar". */
const DAY_BEFORE_MONTH = /(?:^|[^0-9a-z._-])(\d{1,2})(?:st|nd|rd|th)?[\s._-]*$/;
/** A numeric date, year first, one separator throughout: 2025-03-31, 2025.03.31, 2025_03_31. */
const NUMERIC_DATE = /(?:^|[^0-9])(\d{4})([-._])(\d{1,2})\2(\d{1,2})(?![0-9])/g;

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
}

/** The day when `digits` is one that `month` of `year` has. */
function validDay(digits: string | undefined, year: number, month: number): number | undefined {
  if (digits === undefined) return undefined;
  const day = Number(digits);
  return day >= 1 && day <= daysInMonth(year, month) ? day : undefined;
}

/**
 * The fiscal year end a fiscal year folder label states, for the Import
 * labels. Stricter than fiscalYearEndFromLabel, which porting still uses.
 * The year is always `fiscalYear`, the one classify read from the label.
 *
 * - A numeric date in that year ("2025-03-31", "2025.03.31", "2025_03_31"),
 *   or a month name with a day next to it ("2025 - Mar 31", "March 31,
 *   2025", "31 Mar 2025"), gives that day: assumed false.
 * - A month name with no day ("FYE June 2025") gives the last day of that
 *   month: assumed true, and `month` says which month the label named.
 * - Anything else ("2025", "FY 2025") gives Dec 31: assumed true.
 *
 * A day is a one or two digit number that is not part of a longer number,
 * so it is never taken out of the year, and it must exist in that month.
 */
export function readLabelFiscalYearEnd(
  label: string | undefined,
  fiscalYear: number
): { fiscalYearEnd: number; assumed: boolean; month?: number } {
  const text = label?.toLowerCase() ?? "";

  for (const match of text.matchAll(NUMERIC_DATE)) {
    if (Number(match[1]) !== fiscalYear) continue;
    const month = Number(match[3]) - 1;
    if (month < 0 || month > 11) continue;
    const day = validDay(match[4], fiscalYear, month);
    if (day !== undefined) {
      return { fiscalYearEnd: Date.UTC(fiscalYear, month, day), assumed: false };
    }
  }

  // A label written as a range ("Apr 1 - Mar 31") names two months: the
  // year end is the last one.
  const monthMatches = [...text.matchAll(new RegExp(MONTH_WORD.source, "g"))];
  const monthMatch = monthMatches[monthMatches.length - 1];
  if (monthMatch) {
    const month = MONTHS.indexOf(monthMatch[1].slice(0, 3));
    // The match may begin with the non-letter before the month name.
    const monthStart = monthMatch.index + monthMatch[0].indexOf(monthMatch[1]);
    const monthEnd = monthMatch.index + monthMatch[0].length;
    const day =
      validDay(DAY_AFTER_MONTH.exec(text.slice(monthEnd))?.[1], fiscalYear, month) ??
      validDay(DAY_BEFORE_MONTH.exec(text.slice(0, monthStart))?.[1], fiscalYear, month);
    if (day !== undefined) {
      return { fiscalYearEnd: Date.UTC(fiscalYear, month, day), assumed: false };
    }
    return {
      fiscalYearEnd: Date.UTC(fiscalYear, month, daysInMonth(fiscalYear, month)),
      assumed: true,
      month,
    };
  }

  return { fiscalYearEnd: Date.UTC(fiscalYear, 11, 31), assumed: true };
}

/** File names a person never means to add (2026-11-12, the Import page's drop). */
const JUNK_FILE_NAMES = new Set([".ds_store", "thumbs.db", "desktop.ini"]);

/**
 * A file the Import page leaves out of a drop or a picked folder: a hidden
 * file or one inside a hidden folder (a name starting with "."), the
 * system's own files (.DS_Store, Thumbs.db, desktop.ini) and an Office lock
 * file ("~$Report.docx"). The client uploader skips the same (its README).
 */
export function isJunkPath(path: string): boolean {
  const segments = path.split(/[\\/]/).filter(Boolean);
  const name = segments[segments.length - 1] ?? "";
  if (JUNK_FILE_NAMES.has(name.toLowerCase())) return true;
  if (name.startsWith("~$")) return true;
  return segments.some((segment) => segment.startsWith(".") || segment.toLowerCase() === "__macosx");
}

/** The fields an uploaded file is staged with (upsertDiscoveredItem's arguments). */
export type UploadUpsertFields = {
  driveItemId: string;
  path: string;
  name: string;
  clientName?: string;
  fiscalYearLabel?: string;
  fiscalYear?: number;
  docKind: Classified["docKind"];
  size: number;
  lastModifiedAt: number;
  contentHash: string;
  pairGroupKey: string;
};

/**
 * What a file sent with its path relative to the folders it came from is
 * staged as. The upload route (convex/http.ts, the uploader) and the Import
 * page's drop and Add files (ingestion.stageImportFiles) both build their
 * rows here, so a file is classified the same whichever way it arrives. The
 * row's key is "local:<path>": for the uploader the same path is the same
 * synced file. The page keeps that key only for the first file with a path;
 * a different file with the same path gets a key of its own there
 * (ingestion.ts pageItemKey).
 */
export function uploadUpsertFields(
  relPath: string,
  size: number,
  lastModifiedAt: number,
  contentHash: string
): UploadUpsertFields {
  const segments = relPath.split("/");
  const name = segments[segments.length - 1]!;
  const meta = classify(segments.slice(0, -1).join("/"), name);
  return {
    driveItemId: `local:${relPath}`,
    path: relPath,
    name,
    clientName: meta.clientName,
    fiscalYearLabel: meta.fiscalYearLabel,
    fiscalYear: meta.fiscalYear,
    docKind: meta.docKind,
    size,
    lastModifiedAt: Number.isFinite(lastModifiedAt) && lastModifiedAt > 0 ? lastModifiedAt : Date.now(),
    contentHash,
    pairGroupKey: meta.pairGroupKey,
  };
}

/**
 * Normalize a client-supplied relative path: forward slashes, no leading
 * separators, no traversal segments, bounded length. Returns null when
 * nothing safe remains, or when the path ends in "." or ".." (a folder).
 */
export function sanitizeRelPath(raw: string): string | null {
  const parts = raw
    .replace(/\\/g, "/")
    .split("/")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  // A path that ends in "." or ".." names a folder, never a file.
  const last = parts[parts.length - 1];
  if (last === "." || last === "..") return null;
  const cleaned = parts.filter((s) => s !== "." && s !== "..").join("/");
  if (!cleaned || cleaned.length > 1024) return null;
  return cleaned;
}

/** Words a fiscal year folder name may hold besides its year and date. */
const FISCAL_YEAR_FOLDER_WORDS =
  /\b(?:fye?|fiscal|financial|year|years|end|ending|ended|yr|jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b/g;

/**
 * True when a folder name is a fiscal year and nothing else: "2026 - Jul
 * 31", "2026-07-31", "FY2026", "FYE June 2025", "2025". A company name with
 * a year in it ("Northgate Labs 2025") is not one.
 */
export function isFiscalYearFolderName(segment: string): boolean {
  // An underscore separates words ("2026_Jul_31", "FY_2026"), like a space.
  const text = segment.toLowerCase().replace(/_/g, " ");
  if (!YEAR_IN_TEXT.test(text)) return false;
  // Only whole years and one or two digit days come out, never digits of a
  // longer number ("1020195 (2025)"); then punctuation and spaces. Anything
  // left (a letter of any script, an emoji, a longer number) is a name.
  const rest = text
    .replace(new RegExp(YEAR_IN_TEXT.source, "g"), " ")
    .replace(/(?<![0-9])\d{1,2}(?:st|nd|rd|th)?(?![0-9])/g, " ")
    .replace(FISCAL_YEAR_FOLDER_WORDS, " ")
    .replace(/[\p{P}\p{Z}\s]+/gu, "");
  return rest === "";
}

/**
 * What the Import page knows about a file that its path may not say: the
 * company the admin picked, the fiscal year and the category. Each one wins
 * over the path.
 */
export type ImportContext = {
  companyName?: string;
  fiscalYearLabel?: string;
  category?: IngestionCategory;
};

/**
 * True when the page's context names a company or a fiscal year, so it
 * decides where the file goes. A context with only a category, or with
 * blank names, does not.
 */
export function contextPlacesFile(context: ImportContext | undefined): boolean {
  return folderName(context?.companyName) !== undefined || folderName(context?.fiscalYearLabel) !== undefined;
}

/** A name used as one folder of a path: no slashes, trimmed, bounded. */
function folderName(raw: string | undefined): string | undefined {
  const cleaned = raw?.replace(/[\\/]+/g, " - ").replace(/\s+/g, " ").trim().slice(0, 200);
  return cleaned && cleaned !== "." && cleaned !== ".." ? cleaned : undefined;
}

/**
 * The company name contextPath puts a file under, or undefined when the page
 * gave none. The row stores it as a company a person set, so it wins over
 * whatever classify reads from the path or the file name.
 */
export function contextCompanyName(context: ImportContext | undefined): string | undefined {
  return folderName(context?.companyName);
}

/**
 * The path a file is classified and stored under, given what the page knows
 * (2026-12-10). With a company: a path that already starts with that company
 * (or with a folder above a fiscal year folder, the company under another
 * spelling) has that folder replaced by the company; any other path, a loose
 * file or one that starts at a fiscal year folder ("2026 - Jul 31/x.docx"),
 * goes inside the company, so its fiscal year folder stays its year and
 * never becomes a company. With a fiscal year too: the path's fiscal year
 * folder is replaced by it, or it is put in under the company. A fiscal year
 * with no company replaces a path's first folder when that folder is a
 * fiscal year, goes above it when that folder is a stage folder
 * ("Submitted/x.docx" becomes "<year>/Submitted/x.docx"), and otherwise
 * applies only to a path that has a company folder. A path that starts at a
 * stage folder with a fiscal year folder right under it ("Drafts/2025 - Mar
 * 31/x.docx") is read as that year's stage folder, year first, so the
 * company, the year and the stage all count. Null when nothing safe remains
 * (sanitizeRelPath).
 */
export function contextPath(relPath: string, context: ImportContext | undefined): string | null {
  const clean = sanitizeRelPath(relPath);
  if (clean === null) return null;
  const segments = clean.split("/");
  const company = folderName(context?.companyName);
  const year = folderName(context?.fiscalYearLabel);
  if (!company && !year) return clean;
  const file = segments.pop();
  if (!file) return null;
  let folders = segments;
  if (folders.length >= 2 && isStageFolderName(folders[0]!) && isFiscalYearFolderName(folders[1]!)) {
    folders = [folders[1]!, folders[0]!, ...folders.slice(2)];
  }
  if (company) {
    const first = folders[0];
    const startsWithCompany =
      first !== undefined &&
      !isFiscalYearFolderName(first) &&
      (dashboardCompanyKey(first) === dashboardCompanyKey(company) ||
        (folders[1] !== undefined && isFiscalYearFolderName(folders[1])));
    folders = [company, ...(startsWithCompany ? folders.slice(1) : folders)];
  } else if (folders.length === 0) {
    return clean;
  } else if (isFiscalYearFolderName(folders[0]!)) {
    // No company and the path starts at a fiscal year folder: the year the
    // page knows replaces it, and the path still has no company folder.
    return sanitizeRelPath([year, ...folders.slice(1), file].join("/"));
  } else if (isStageFolderName(folders[0]!)) {
    // No company and the path starts at a stage folder: the year goes above
    // it, so the file gets the year and keeps its stage.
    return sanitizeRelPath([year, ...folders, file].join("/"));
  }
  if (year) {
    const [owner, next, ...below] = folders;
    folders =
      next !== undefined && isFiscalYearFolderName(next)
        ? [owner, year, ...below]
        : [owner, year, ...folders.slice(1)];
  }
  return sanitizeRelPath([...folders, file].join("/"));
}
