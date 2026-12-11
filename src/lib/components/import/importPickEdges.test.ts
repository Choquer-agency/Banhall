import { describe, expect, it } from "vitest";
import { contextPath } from "../../../../convex/lib/ingestionClassify";
import {
  IMPORT_ACCEPT,
  IMPORT_EXTENSIONS,
  IMPORT_MIME_TYPES,
  LARGE_EXTENSIONS,
  LARGE_MAX_BYTES,
  SMALL_MAX_BYTES,
  isImportType,
  maxBytesFor,
  sizeLimitText,
} from "./importFileRules";
import {
  cleanIntake,
  companyFolderPaths,
  filesFromInput,
  intakeVerdict,
  leftOutText,
  sortIntake,
  type IntakeFile,
} from "./importIntake";
import {
  checklistFromSaved,
  checklistNote,
  checklistToSaved,
  closestCompany,
  companyFromNames,
  companyQuestion,
  freshFile,
  isStageFolder,
  isYearFolder,
  needsChecklist,
  needsCompany,
  planPick,
  readPick,
  tickedByDefault,
  yearFromNames,
  yearLabelFromDate,
  yearLabelOk,
  type FolderHandle,
} from "./importPick";

/** Lightweight File stub with an exact byte size (fast even for 50 MB or 20,000 files). */
function sizedFile(name: string, size = 128): File {
  const f = new File([""], name);
  Object.defineProperty(f, "size", { value: size, configurable: true });
  return f;
}

function makeEntries(paths: string[], size = 128): IntakeFile[] {
  return paths.map((path) => {
    const name = path.split(/[\\/]/).pop() || path;
    return { file: sizedFile(name, size), path };
  });
}

describe("pick shapes: Applications parent, one company, several companies, year folders, year subfolders and loose files", () => {
  it("reads the parent Applications folder as a container with sorted companies and strips its name", () => {
    const roots = readPick(
      makeEntries([
        "Applications/Northgate Labs/2026 - Jul 31/Submitted/PD.docx",
        "Applications/Halden Foods/FY2026/Drafts/plan.docx",
        "Applications/Cedarline Systems/2025-2026/WIP/notes.docx",
        "Applications/Company Without Years/Overview.docx",
      ])
    );
    expect(roots).toHaveLength(1);
    expect(roots[0]!.kind).toBe("container");
    expect(roots[0]!.name).toBe("Applications");
    expect(roots[0]!.companies).toEqual([
      "Cedarline Systems",
      "Company Without Years",
      "Halden Foods",
      "Northgate Labs",
    ]);
    expect(needsChecklist(roots)).toBe(true);
    expect(needsCompany(roots)).toBe(false);

    const ticked = new Map([["Applications", new Set(roots[0]!.companies!)]]);
    const plan = planPick(roots, ticked, null);
    expect(plan.excluded).toEqual([]);
    expect(plan.files.map((e) => [e.path, e.from])).toEqual([
      ["Northgate Labs/2026 - Jul 31/Submitted/PD.docx", "Applications/Northgate Labs/2026 - Jul 31/Submitted/PD.docx"],
      ["Halden Foods/FY2026/Drafts/plan.docx", "Applications/Halden Foods/FY2026/Drafts/plan.docx"],
      ["Cedarline Systems/2025-2026/WIP/notes.docx", "Applications/Cedarline Systems/2025-2026/WIP/notes.docx"],
      ["Company Without Years/Overview.docx", "Applications/Company Without Years/Overview.docx"],
    ]);
  });

  it("reads one company folder or several company folders dropped together without asking a question", () => {
    const single = readPick(
      makeEntries([
        "Halden Foods/2026 - Jul 31/Submitted/PD.docx",
        "Halden Foods/2025 - Jul 31/WIP/Technical/Audio/call.vtt",
        "Halden Foods/Glossary.docx",
      ])
    );
    expect(single.map((r) => [r.name, r.kind])).toEqual([["Halden Foods", "company"]]);
    expect(needsChecklist(single)).toBe(false);
    expect(needsCompany(single)).toBe(false);

    const multi = readPick(
      makeEntries([
        "Halden Foods/2026 - Jul 31/Submitted/PD.docx",
        "Cedarline Systems/FY2026/Drafts/plan.docx",
        "Northgate Labs/2025-2026/WIP/notes.docx",
      ])
    );
    expect(multi.map((r) => [r.name, r.kind])).toEqual([
      ["Halden Foods", "company"],
      ["Cedarline Systems", "company"],
      ["Northgate Labs", "company"],
    ]);
    expect(needsChecklist(multi)).toBe(false);
    expect(needsCompany(multi)).toBe(false);
    const plan = planPick(multi, null, null);
    expect(plan.files.map((e) => e.path)).toEqual([
      "Halden Foods/2026 - Jul 31/Submitted/PD.docx",
      "Cedarline Systems/FY2026/Drafts/plan.docx",
      "Northgate Labs/2025-2026/WIP/notes.docx",
    ]);
  });

  it("recognizes every fiscal year folder shape picked directly inside a company", () => {
    const labels = ["2026 - Jul 31", "FY2026", "2025-2026", "Year end 2026"];
    for (const label of labels) {
      expect(isYearFolder(label), label).toBe(true);
      expect(yearLabelOk(label), label).toBe(true);
      const roots = readPick(makeEntries([`${label}/Submitted/PD.docx`, `${label}/Drafts/notes.docx`]));
      expect(roots.map((r) => [r.name, r.kind]), label).toEqual([[label, "year"]]);
      expect(needsCompany(roots), label).toBe(true);
      expect(needsChecklist(roots), label).toBe(false);
      expect(companyQuestion(roots), label).toMatchObject({
        askYear: false,
        yearRequired: false,
        year: label,
        what: "year",
      });

      const { files } = planPick(roots, null, { companyName: "Halden Foods", fiscalYearLabel: null });
      expect(files.map((e) => e.path), label).toEqual([
        `Halden Foods/${label}/Submitted/PD.docx`,
        `Halden Foods/${label}/Drafts/notes.docx`,
      ]);
      expect(files[0]!.context).toEqual({ companyName: "Halden Foods", fiscalYearLabel: label });
      expect(files[0]!.from).toBe(`${label}/Submitted/PD.docx`);
    }
  });

  it("reads stage subfolders of a year as stage roots requiring company and fiscal year", () => {
    const stages = [
      "Submitted",
      "To be submitted",
      "ToBeSubmitted",
      "2. WIP",
      "Work-in-Progress",
      "WorkInProgress",
      "Drafts",
      "01 - Drafts",
      "In Review",
      "InReview",
      "Audio",
      "Supporting documents",
      "Not submitted",
      "Unsubmitted",
    ];
    for (const stage of stages) {
      expect(isStageFolder(stage), stage).toBe(true);
      const roots = readPick(makeEntries([`${stage}/notes.docx`]));
      expect(roots[0]!.kind, stage).toBe("stage");
      expect(needsCompany(roots), stage).toBe(true);
      expect(companyQuestion(roots), stage).toMatchObject({
        askYear: true,
        yearRequired: true,
        what: "stage",
      });
    }

    const roots = readPick(makeEntries(["WIP/Technical/Audio/call.vtt", "WIP/notes.docx"]));
    const { files } = planPick(roots, null, {
      companyName: "Halden Foods",
      fiscalYearLabel: "2026 - Jul 31",
      category: "supporting",
    });
    // Category from the dialog applies to loose files only, not stage folders.
    expect(files.map((e) => [e.path, e.context])).toEqual([
      [
        "Halden Foods/2026 - Jul 31/WIP/Technical/Audio/call.vtt",
        { companyName: "Halden Foods", fiscalYearLabel: "2026 - Jul 31" },
      ],
      [
        "Halden Foods/2026 - Jul 31/WIP/notes.docx",
        { companyName: "Halden Foods", fiscalYearLabel: "2026 - Jul 31" },
      ],
    ]);
  });

  it("handles non-stage subfolders of a year such as Final, Archive, Technical and Financial Info", () => {
    // Deliberate exact-set design in importPick.ts: folders outside STAGE_NAMES stay company roots
    // when picked alone so a container like Archive/<Company>/<Year> is not misread as a stage.
    for (const folder of ["Final", "Archive", "Technical", "Financial Info"]) {
      expect(isStageFolder(folder), folder).toBe(false);
    }
    const archiveContainer = readPick(
      makeEntries([
        "Archive/Halden Foods/2024 - Jun 30/Submitted/PD.docx",
        "Archive/Cedarline Systems/2023 - Dec 31/Submitted/PD.docx",
      ])
    );
    expect(archiveContainer[0]!.kind).toBe("container");
    expect(archiveContainer[0]!.companies).toEqual(["Cedarline Systems", "Halden Foods"]);
  });

  it("reads loose files, skips asking for a year only when every loose file is a dated scheme PD, and applies category", () => {
    const allScheme = readPick(
      makeEntries([
        "01 HaldenFoods 2026-07-31 T0.DW Fermentation.docx",
        "02 HaldenFoods 2026-07-31 T0.DW Cooling.docx",
      ])
    );
    expect(allScheme[0]!.kind).toBe("loose");
    expect(companyQuestion(allScheme)).toEqual({
      guess: "Halden Foods",
      askYear: false,
      yearRequired: false,
      year: "2026 - Jul 31",
      what: "loose",
      folderName: null,
    });

    const mixedLoose = readPick(
      makeEntries([
        "01 HaldenFoods 2026-07-31 T0.DW Fermentation.docx",
        "Timesheet.xlsx",
      ])
    );
    expect(companyQuestion(mixedLoose)).toEqual({
      guess: "Halden Foods",
      askYear: true,
      yearRequired: false,
      year: "2026 - Jul 31",
      what: "loose",
      folderName: null,
    });

    const planned = planPick(mixedLoose, null, {
      companyName: "Halden Foods",
      fiscalYearLabel: "2026 - Jul 31",
      category: "supporting",
    });
    expect(planned.files.map((e) => [e.path, e.context])).toEqual([
      [
        "Halden Foods/2026 - Jul 31/01 HaldenFoods 2026-07-31 T0.DW Fermentation.docx",
        { companyName: "Halden Foods", fiscalYearLabel: "2026 - Jul 31", category: "supporting" },
      ],
      [
        "Halden Foods/2026 - Jul 31/Timesheet.xlsx",
        { companyName: "Halden Foods", fiscalYearLabel: "2026 - Jul 31", category: "supporting" },
      ],
    ]);
  });

  it("handles mixed roots in one pick (container + year + stage + loose) and empty picks", () => {
    expect(readPick([])).toEqual([]);
    expect(needsChecklist([])).toBe(false);
    expect(needsCompany([])).toBe(false);
    expect(planPick([], null, null)).toEqual({ files: [], excluded: [] });

    const mixed = readPick(
      makeEntries([
        "Applications/Halden Foods/2026 - Jul 31/Submitted/PD.docx",
        "Applications/Cedarline Systems/2025 - Dec 31/Drafts/plan.docx",
        "2026 - Jul 31/Drafts/notes.docx",
        "Submitted/Final.docx",
        "Memo.pdf",
      ])
    );
    expect(mixed.map((r) => [r.name, r.kind])).toEqual([
      ["Applications", "container"],
      ["2026 - Jul 31", "year"],
      ["Submitted", "stage"],
      ["", "loose"],
    ]);
    const q = companyQuestion(mixed);
    expect(q).toMatchObject({ askYear: true, yearRequired: true, year: "2026 - Jul 31", what: "stage" });
  });
});

describe("company names with years or numbers", () => {
  const companyNames = [
    "2020 Logistics Inc",
    "Halden Foods 2019",
    "3K",
    "3K Coatings",
    "3GA Marine",
    "1020195 Ontario Inc",
    "2025 Ventures Ltd",
  ];

  it("never mistakes company names holding years or numbers for fiscal year folders", () => {
    for (const name of companyNames) {
      expect(isYearFolder(name), name).toBe(false);
      expect(tickedByDefault(name), name).toBe(true);
      expect(checklistNote(name), name).toBeNull();

      const alone = readPick(makeEntries([`${name}/2026 - Jul 31/Submitted/PD.docx`]));
      expect(alone.map((r) => [r.name, r.kind]), name).toEqual([[name, "company"]]);
      expect(needsCompany(alone), name).toBe(false);
    }

    const container = readPick(
      makeEntries(companyNames.map((name) => `Applications/${name}/2026 - Jul 31/Submitted/PD.docx`))
    );
    expect(container[0]!.kind).toBe("container");
    expect(container[0]!.companies).toEqual([...companyNames].sort((a, b) => a.localeCompare(b)));
  });

  it("rejects a 7-digit numbered company ID as a typed fiscal year label", () => {
    expect(yearLabelOk("1020195")).toBe(false);
    expect(yearLabelOk("1020195 Ontario Inc")).toBe(false);
  });

  it("never mistakes a numbered company folder with a year suffix for a fiscal year folder", () => {
    expect(isYearFolder("1020195 (2025)")).toBe(false);
    expect(isYearFolder("1234567 2025")).toBe(false);
  });
});

describe("context dialog company override and path planning", () => {
  it("guesses the majority company and fiscal year from scheme-named PDs, with ties broken by first seen", () => {
    const entries = makeEntries([
      "2026 - Jul 31/Submitted/01 CedarlineSystems 2026-07-31 T0.DW First.docx",
      "2026 - Jul 31/Submitted/02 HaldenFoods 2026-07-31 T0.DW Second.docx",
      "2026 - Jul 31/Submitted/03 HaldenFoods 2026-07-31 T0.DW Third.docx",
    ]);
    expect(companyFromNames(entries)).toBe("Halden Foods");
    expect(yearFromNames(entries)).toBe("2026 - Jul 31");
    expect(yearLabelFromDate("2026-07-31")).toBe("2026 - Jul 31");
    expect(yearLabelFromDate("2026-13-01")).toBeNull();
    expect(closestCompany("Halden Foods Corp", ["Cedarline Systems", "Halden Foods"])).toBe("Halden Foods");
    expect(closestCompany("halden  foods", ["Halden Foods"])).toBe("Halden Foods");
  });

  it("lets the chosen company override a scheme-named PD's own company in the planned path and context", () => {
    const roots = readPick(
      makeEntries(["2026 - Jul 31/Submitted/01 CedarlineSystems 2026-07-31 T0.DW ColdChain.docx"])
    );
    expect(companyQuestion(roots).guess).toBe("Cedarline Systems");

    const { files } = planPick(roots, null, { companyName: "Halden Foods", fiscalYearLabel: null });
    expect(files).toHaveLength(1);
    expect(files[0]!.path).toBe("Halden Foods/2026 - Jul 31/Submitted/01 CedarlineSystems 2026-07-31 T0.DW ColdChain.docx");
    expect(files[0]!.context).toEqual({ companyName: "Halden Foods", fiscalYearLabel: "2026 - Jul 31" });
    expect(files[0]!.from).toBe("2026 - Jul 31/Submitted/01 CedarlineSystems 2026-07-31 T0.DW ColdChain.docx");
    expect(contextPath(files[0]!.path, files[0]!.context)).toBe(files[0]!.path);
  });

  it("sanitizes slashes in the dialog company name and fiscal year so planPick and server contextPath agree", () => {
    const yearRoots = readPick(makeEntries(["2026 - Jul 31/Submitted/PD.docx"]));
    const companyWithSlash = planPick(yearRoots, null, {
      companyName: "Halden / Northgate",
      fiscalYearLabel: null,
    });
    expect(companyWithSlash.files[0]!.path).toBe("Halden - Northgate/2026 - Jul 31/Submitted/PD.docx");
    expect(contextPath(companyWithSlash.files[0]!.path, companyWithSlash.files[0]!.context)).toBe(
      "Halden - Northgate/2026 - Jul 31/Submitted/PD.docx"
    );

    const stageRoots = readPick(makeEntries(["Submitted/PD.docx"]));
    const yearWithSlash = planPick(stageRoots, null, {
      companyName: "Halden Foods",
      fiscalYearLabel: "2025/2026",
    });
    expect(yearWithSlash.files[0]!.path).toBe("Halden Foods/2025 - 2026/Submitted/PD.docx");
    expect(contextPath(yearWithSlash.files[0]!.path, yearWithSlash.files[0]!.context)).toBe(
      "Halden Foods/2025 - 2026/Submitted/PD.docx"
    );
  });
});

describe("excluded folders and checklist persistence", () => {
  it("leaves templates, potential clients, engagements, archives and stray year folders unticked by default", () => {
    for (const folder of [
      "Client template",
      "00_Template",
      "Potential clients",
      "Engagement Letters",
      "Archive",
      "Archive 2019",
      "2025 - Mar 31",
      "FY2024",
    ]) {
      expect(tickedByDefault(folder), folder).toBe(false);
    }
    expect(checklistNote("2025 - Mar 31")).toBe("Looks like a fiscal year folder, not a company");
    expect(checklistNote("Archive")).toBeNull();
    expect(checklistNote("Client template")).toBeNull();
  });

  it("moves unticked company folders to excluded and lets admins override defaults either way", () => {
    const roots = readPick(
      makeEntries([
        "Applications/Halden Foods/2026 - Jul 31/Submitted/PD.docx",
        "Applications/Cedarline Systems/2026 - Jul 31/Drafts/plan.docx",
        "Applications/Client template/2026 - Jul 31/Sample.docx",
        "Applications/Archive/2024 - Jun 30/Old.docx",
      ])
    );

    // Default ticks: Halden Foods and Cedarline Systems in; Client template and Archive excluded.
    const defaultTicked = new Map([["Applications", new Set(roots[0]!.companies!.filter(tickedByDefault))]]);
    const defPlan = planPick(roots, defaultTicked, null);
    expect(defPlan.files.map((e) => e.path)).toEqual([
      "Halden Foods/2026 - Jul 31/Submitted/PD.docx",
      "Cedarline Systems/2026 - Jul 31/Drafts/plan.docx",
    ]);
    expect(defPlan.excluded.map((e) => e.path)).toEqual([
      "Applications/Client template/2026 - Jul 31/Sample.docx",
      "Applications/Archive/2024 - Jun 30/Old.docx",
    ]);

    // Admin manually unticks Cedarline Systems and ticks Archive.
    const custom = new Map([["Applications", new Set(["Halden Foods", "Archive"])]]);
    const restored = checklistFromSaved(checklistToSaved(custom));
    expect(restored).toEqual(custom);
    const customPlan = planPick(roots, restored, null);
    expect(customPlan.files.map((e) => e.path)).toEqual([
      "Halden Foods/2026 - Jul 31/Submitted/PD.docx",
      "Archive/2024 - Jun 30/Old.docx",
    ]);
    expect(customPlan.excluded.map((e) => e.path)).toEqual([
      "Applications/Cedarline Systems/2026 - Jul 31/Drafts/plan.docx",
      "Applications/Client template/2026 - Jul 31/Sample.docx",
    ]);
  });
});

describe("same file name in two companies", () => {
  it("preserves identical file names across different companies as distinct planned paths", () => {
    const raw = makeEntries([
      "Applications/Halden Foods/2026 - Jul 31/Submitted/Project Description.docx",
      "Applications/Cedarline Systems/2026 - Jul 31/Submitted/Project Description.docx",
      "Applications/Northgate Labs/2026 - Jul 31/Submitted/Project Description.docx",
    ]);
    const roots = readPick(raw);
    const ticked = new Map([["Applications", new Set(roots[0]!.companies!)]]);
    const planned = planPick(roots, ticked, null);
    const sorted = sortIntake(planned.files);
    expect(sorted.add.map((e) => e.path)).toEqual([
      "Halden Foods/2026 - Jul 31/Submitted/Project Description.docx",
      "Cedarline Systems/2026 - Jul 31/Submitted/Project Description.docx",
      "Northgate Labs/2026 - Jul 31/Submitted/Project Description.docx",
    ]);
    expect(sorted.add.map((e) => e.from)).toEqual([
      "Applications/Halden Foods/2026 - Jul 31/Submitted/Project Description.docx",
      "Applications/Cedarline Systems/2026 - Jul 31/Submitted/Project Description.docx",
      "Applications/Northgate Labs/2026 - Jul 31/Submitted/Project Description.docx",
    ]);
  });
});

describe("messy paths: Windows backslashes, mixed case, trailing spaces and dots, unicode, emoji, deep nesting and long paths", () => {
  it("normalizes Windows backslashes, trailing spaces and traversal segments through cleanIntake, readPick and sortIntake", () => {
    const raw = makeEntries([
      "Applications\\Halden Foods \\2026 - Jul 31 \\Submitted \\PD.docx ",
      "Applications\\Cedarline Systems\\.\\2025 - Dec 31\\Drafts\\Plan.DOCX",
      "Applications\\Halden Foods\\2026 - Jul 31\\Thumbs.db",
      "Applications\\Halden Foods\\2026 - Jul 31\\desktop.ini",
      "Applications\\Halden Foods\\2026 - Jul 31\\~$PD.docx",
      "Applications\\Halden Foods\\2026 - Jul 31\\.DS_Store",
    ]);
    const cleaned = cleanIntake(raw);
    expect(cleaned.junk).toBe(4);
    expect(cleaned.files.map((e) => e.path)).toEqual([
      "Applications/Halden Foods/2026 - Jul 31/Submitted/PD.docx",
      "Applications/Cedarline Systems/2025 - Dec 31/Drafts/Plan.DOCX",
    ]);

    const roots = readPick(cleaned.files);
    expect(roots[0]!.kind).toBe("container");
    expect(roots[0]!.companies).toEqual(["Cedarline Systems", "Halden Foods"]);
    const sorted = sortIntake(planPick(roots, null, null).files);
    expect(sorted.add.map((e) => e.path)).toEqual([
      "Halden Foods/2026 - Jul 31/Submitted/PD.docx",
      "Cedarline Systems/2025 - Dec 31/Drafts/Plan.DOCX",
    ]);
  });

  it("flags Windows backslash junk paths directly in intakeVerdict", () => {
    expect(intakeVerdict("Halden Foods\\2026 - Jul 31\\~$Report.docx", 512)).toBe("junk");
    expect(intakeVerdict("Halden Foods\\2026 - Jul 31\\Thumbs.db", 512)).toBe("junk");
    expect(intakeVerdict("Halden Foods\\2026 - Jul 31\\desktop.ini", 512)).toBe("junk");
    expect(intakeVerdict("Halden Foods\\.git\\notes.docx", 512)).toBe("junk");
  });

  it("handles trailing dots on folder and file names cleanly", () => {
    expect(isYearFolder("2026 - Jul 31.")).toBe(true);
    expect(isStageFolder("Submitted.")).toBe(true);
    // A filename ending with a stray dot has no extension and is skipped as an unsupported type.
    expect(intakeVerdict("Halden Foods/2026 - Jul 31/PD.docx.", 100)).toBe("type");
    // Dot-only names beyond "." and ".." start with "." and are treated as junk.
    expect(intakeVerdict("Halden Foods/2026 - Jul 31/...", 100)).toBe("junk");
  });

  it("preserves unicode, accents and emoji in company folders and filenames", () => {
    const raw = makeEntries([
      "Applications/Société Halden Ltée/2026 - Jul 31/Submitted/Évaluation thermique.docx",
      "Applications/🚀 Northgate Labs/2026 - Jul 31/Drafts/Prototype 🧪.pdf",
    ]);
    const cleaned = cleanIntake(raw);
    const roots = readPick(cleaned.files);
    expect(roots[0]!.kind).toBe("container");
    expect(roots[0]!.companies).toEqual(["🚀 Northgate Labs", "Société Halden Ltée"].sort((a, b) => a.localeCompare(b)));
    const planned = planPick(roots, null, null);
    const sorted = sortIntake(planned.files);
    expect(sorted.add.map((e) => e.path)).toEqual([
      "Société Halden Ltée/2026 - Jul 31/Submitted/Évaluation thermique.docx",
      "🚀 Northgate Labs/2026 - Jul 31/Drafts/Prototype 🧪.pdf",
    ]);
  });

  it("does not misclassify emoji or non-ASCII company folders with a year as fiscal year folders", () => {
    expect(isYearFolder("🚀 2025")).toBe(false);
    expect(isYearFolder("株式会社 2025")).toBe(false);
  });

  it("survives very deep nesting and Windows paths longer than 260 characters up to 1024", () => {
    const deepFolders = Array.from({ length: 24 }, (_, i) => `SubfolderLevel_${String(i + 1).padStart(2, "0")}`).join("/");
    const longPath = `Applications/Halden Foods/2026 - Jul 31/WIP/${deepFolders}/ProjectDescription.docx`;
    expect(longPath.length).toBeGreaterThan(260);
    expect(longPath.length).toBeLessThanOrEqual(1024);

    const cleaned = cleanIntake(makeEntries([longPath]));
    expect(cleaned.files).toHaveLength(1);
    const roots = readPick(cleaned.files);
    expect(roots[0]!.kind).toBe("container");
    const planned = planPick(roots, null, null);
    const sorted = sortIntake(planned.files);
    expect(sorted.add).toHaveLength(1);
    expect(sorted.add[0]!.path).toBe(`Halden Foods/2026 - Jul 31/WIP/${deepFolders}/ProjectDescription.docx`);

    // Paths over the 1024-character server bound are dropped cleanly.
    const tooLong = `Halden Foods/2026 - Jul 31/${"a".repeat(1000)}/PD.docx`;
    expect(tooLong.length).toBeGreaterThan(1024);
    expect(cleanIntake(makeEntries([tooLong]))).toEqual({ files: [], junk: 1 });
  });
});

describe("junk files, OneDrive placeholders and file size/type rules", () => {
  it("silently drops OS junk, Office lock files and hidden OneDrive metadata, while recording 0-byte placeholders and unsupported files", () => {
    const input: IntakeFile[] = [
      { file: sizedFile("PD.docx", 1024), path: "Halden Foods/2026 - Jul 31/Submitted/PD.docx" },
      { file: sizedFile("Thumbs.db", 1024), path: "Halden Foods/2026 - Jul 31/Thumbs.db" },
      { file: sizedFile("THUMBS.DB", 1024), path: "Halden Foods/2026 - Jul 31/THUMBS.DB" },
      { file: sizedFile("desktop.ini", 256), path: "Halden Foods/2026 - Jul 31/desktop.ini" },
      { file: sizedFile("~$PD.docx", 162), path: "Halden Foods/2026 - Jul 31/Submitted/~$PD.docx" },
      { file: sizedFile("~$Budget.xlsx", 165), path: "Halden Foods/2026 - Jul 31/~$Budget.xlsx" },
      { file: sizedFile(".DS_Store", 4096), path: "Halden Foods/2026 - Jul 31/.DS_Store" },
      { file: sizedFile(".849C9593-D756-4E56-8D6E-42412F2A707B", 64), path: "Halden Foods/.849C9593-D756-4E56-8D6E-42412F2A707B" },
      { file: sizedFile(".PD.docx.icloud", 128), path: "Halden Foods/2026 - Jul 31/.PD.docx.icloud" },
      { file: sizedFile("._PD.docx", 256), path: "Halden Foods/2026 - Jul 31/._PD.docx" },
      { file: sizedFile("PD.docx", 256), path: "Halden Foods/__MACOSX/PD.docx" },
      // OneDrive 0-byte placeholder of a supported type: reported as empty, never silently dropped.
      { file: sizedFile("CloudOnly.docx", 0), path: "Halden Foods/2026 - Jul 31/Submitted/CloudOnly.docx" },
      // Temp file and Windows shortcut: reported as unsupported file_type.
      { file: sizedFile("~WRL0001.tmp", 512), path: "Halden Foods/2026 - Jul 31/~WRL0001.tmp" },
      { file: sizedFile("Link.lnk", 512), path: "Halden Foods/2026 - Jul 31/Link.lnk" },
    ];

    const sorted = sortIntake(input);
    expect(sorted.add.map((e) => e.path)).toEqual(["Halden Foods/2026 - Jul 31/Submitted/PD.docx"]);
    expect(sorted.leftOut).toEqual({ junk: 10, type: 2, size: 0, empty: 1 });
    expect(sorted.skips).toEqual([
      { path: "Halden Foods/2026 - Jul 31/Submitted/CloudOnly.docx", size: 0, reason: "empty" },
      { path: "Halden Foods/2026 - Jul 31/~WRL0001.tmp", size: 512, reason: "file_type" },
      { path: "Halden Foods/2026 - Jul 31/Link.lnk", size: 512, reason: "file_type" },
    ]);
    expect(leftOutText(sorted.leftOut)).toBe("3 files were left out: 2 are not a type Banhall reads, 1 is empty.");
  });

  it("enforces exact 50 MB limit for PDFs and 15 MB limit for Word, text, VTT and spreadsheets", () => {
    expect([...IMPORT_EXTENSIONS].sort()).toEqual(["csv", "doc", "docx", "pdf", "txt", "vtt", "xls", "xlsx"]);
    expect([...LARGE_EXTENSIONS]).toEqual(["pdf"]);
    expect(IMPORT_ACCEPT.split(",").sort()).toEqual([...IMPORT_EXTENSIONS].map((e) => `.${e}`).sort());
    expect(IMPORT_MIME_TYPES.has("application/pdf")).toBe(true);
    expect(IMPORT_MIME_TYPES.has("text/csv")).toBe(true);

    expect(sizeLimitText("Scan.pdf")).toBe("50 MB");
    expect(sizeLimitText("Scan.PDF")).toBe("50 MB");
    expect(sizeLimitText("Budget.xlsx")).toBe("15 MB");
    expect(sizeLimitText("PD.docx")).toBe("15 MB");

    expect(intakeVerdict("Halden Foods/2026/Scan.pdf", LARGE_MAX_BYTES)).toBe("add");
    expect(intakeVerdict("Halden Foods/2026/Scan.pdf", LARGE_MAX_BYTES + 1)).toBe("size");
    for (const ext of ["docx", "doc", "txt", "vtt", "xlsx", "xls", "csv"]) {
      expect(isImportType(`file.${ext}`), ext).toBe(true);
      expect(maxBytesFor(`file.${ext}`), ext).toBe(SMALL_MAX_BYTES);
      expect(intakeVerdict(`Halden Foods/2026/file.${ext}`, SMALL_MAX_BYTES), ext).toBe("add");
      expect(intakeVerdict(`Halden Foods/2026/file.${ext}`, SMALL_MAX_BYTES + 1), ext).toBe("size");
    }
    expect(isImportType("NoExtension")).toBe(false);
    expect(isImportType("photo.heic")).toBe(false);
  });

  it("reads webkitRelativePath when available and falls back to file.name for loose input files", () => {
    const f1 = sizedFile("PD.docx", 100);
    Object.defineProperty(f1, "webkitRelativePath", { value: "Halden Foods/2026 - Jul 31/Submitted/PD.docx" });
    const f2 = sizedFile("Loose.pdf", 100);
    expect(filesFromInput([f1, f2]).map((e) => e.path)).toEqual([
      "Halden Foods/2026 - Jul 31/Submitted/PD.docx",
      "Loose.pdf",
    ]);
    expect(filesFromInput(null)).toEqual([]);
  });

  it("re-opens a file from a FolderHandle using getDirectoryHandle/getFileHandle when provided", async () => {
    const leaf = { kind: "file" as const, name: "PD.docx", getFile: async () => new File(["fresh"], "PD.docx") };
    const sub: FolderHandle = {
      kind: "directory",
      name: "2026 - Jul 31",
      async *values() {
        yield leaf;
      },
      getFileHandle: async (name) => {
        if (name === "PD.docx") return leaf;
        throw new Error("missing");
      },
    };
    const root: FolderHandle = {
      kind: "directory",
      name: "Halden Foods",
      async *values() {
        yield sub;
      },
      getDirectoryHandle: async (name) => {
        if (name === "2026 - Jul 31") return sub;
        throw new Error("missing");
      },
    };
    const reopened = await freshFile(root, "Halden Foods/2026 - Jul 31/PD.docx");
    expect(await reopened?.text()).toBe("fresh");
    expect(await freshFile(root, "Halden Foods/2026 - Jul 31/Missing.docx")).toBeNull();
  });
});

describe("scale: 20,000 files across 344 companies", () => {
  it("cleans, reads, plans and sorts 20,000 files across 344 companies well under 2 s with exact counts", () => {
    const TOTAL_COMPANIES = 344;
    const TOTAL_FILES = 20_000;
    const EXCLUDED_COMPANIES = 4; // Client template, Potential clients, Archive 2019, Engagement letters
    const excludedNames = ["Client template", "Potential clients", "Archive 2019", "Engagement letters"];
    const companyNames = [
      ...excludedNames,
      ...Array.from({ length: TOTAL_COMPANIES - EXCLUDED_COMPANIES }, (_, i) =>
        i % 25 === 0
          ? `${2010 + (i % 15)} Logistics ${i} Inc`
          : i % 17 === 0
            ? `3K Coatings ${i}`
            : `Company ${String(i + 1).padStart(3, "0")} Corp`
      ),
    ];
    expect(companyNames).toHaveLength(TOTAL_COMPANIES);

    const yearFolders = ["2026 - Jul 31", "2025 - Jul 31", "FY2024"];
    const stageTemplates = [
      (n: number) => `Submitted/01 Company 2026-07-31 T0.DW Project${n}.docx`,
      (n: number) => `Drafts/draft_${n}.docx`,
      (n: number) => `WIP/notes_${n}.docx`,
      (n: number) => `WIP/Financial Info/invoice_${n}.pdf`,
      (n: number) => `WIP/Technical/Audio/call_${n}.vtt`,
      (n: number) => `Supporting/hours_${n}.xlsx`,
    ];

    const synthetic: IntakeFile[] = new Array(TOTAL_FILES);
    let expectedJunk = 0;
    let expectedTypeSkip = 0;
    let expectedExcludedAfterClean = 0;

    for (let i = 0; i < TOTAL_FILES; i++) {
      const companyIdx = i % TOTAL_COMPANIES;
      const company = companyNames[companyIdx]!;
      const year = yearFolders[i % yearFolders.length]!;
      const isExcludedCompany = companyIdx < EXCLUDED_COMPANIES;

      let rel: string;
      if (i % 100 === 0) {
        rel = `Applications/${company}/${year}/Thumbs.db`;
        expectedJunk += 1;
      } else if (i % 100 === 1) {
        rel = `Applications/${company}/${year}/Submitted/~$Lock${i}.docx`;
        expectedJunk += 1;
      } else if (i % 100 === 2) {
        rel = `Applications/${company}/${year}/Drawing_${i}.png`;
        if (isExcludedCompany) expectedExcludedAfterClean += 1;
        else expectedTypeSkip += 1;
      } else {
        const sub = stageTemplates[i % stageTemplates.length]!(i);
        rel = `Applications/${company}/${year}/${sub}`;
        if (isExcludedCompany) expectedExcludedAfterClean += 1;
      }
      const name = rel.slice(rel.lastIndexOf("/") + 1);
      synthetic[i] = { file: sizedFile(name, 2048), path: rel };
    }

    const start = performance.now();
    const cleaned = cleanIntake(synthetic);
    const roots = readPick(cleaned.files);
    expect(roots).toHaveLength(1);
    expect(roots[0]!.kind).toBe("container");
    expect(roots[0]!.companies).toHaveLength(TOTAL_COMPANIES);

    const ticked = new Map([["Applications", new Set(roots[0]!.companies!.filter(tickedByDefault))]]);
    expect(ticked.get("Applications")!.size).toBe(TOTAL_COMPANIES - EXCLUDED_COMPANIES);

    const planned = planPick(roots, ticked, null);
    const sorted = sortIntake(planned.files);
    const stripped = companyFolderPaths(cleaned.files);
    const elapsedMs = performance.now() - start;

    expect(cleaned.junk).toBe(expectedJunk);
    expect(cleaned.files).toHaveLength(TOTAL_FILES - expectedJunk);
    expect(planned.excluded).toHaveLength(expectedExcludedAfterClean);
    expect(sorted.leftOut).toEqual({ junk: 0, type: expectedTypeSkip, size: 0, empty: 0 });
    expect(sorted.add).toHaveLength(TOTAL_FILES - expectedJunk - expectedExcludedAfterClean - expectedTypeSkip);
    expect(stripped).toHaveLength(cleaned.files.length);
    expect(stripped[0]!.path.startsWith("Applications/")).toBe(false);
    // Catch anything quadratic: 20,000 files across 344 companies must finish well under 2 s.
    expect(elapsedMs).toBeLessThan(2_000);
  });
});
