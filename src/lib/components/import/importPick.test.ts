import { describe, expect, it } from "vitest";
import {
  checklistFromSaved,
  checklistToSaved,
  closestCompany,
  companyQuestion,
  isStageFolder,
  isYearFolder,
  needsChecklist,
  needsCompany,
  offersSortLater,
  planPick,
  readPick,
  tickedByDefault,
  unplacedWithoutCompany,
  checklistNote,
  freshFile,
  planWalkSkips,
  UNREADABLE_FOLDER_DETAIL,
  UNREADABLE_WALK_FILE_DETAIL,
  walkFolderHandle,
  withSavedKinds,
  yearLabelOk,
  type FolderHandle,
} from "./importPick";
import { contextPath } from "../../../../convex/lib/ingestionClassify";
import type { SkipEntry } from "./importSkips";

const file = (name: string, size = 10) => new File(["x".repeat(size)], name);
const entries = (paths: string[]) => paths.map((path) => ({ file: file(path.split("/").pop()!), path }));

describe("reading a pick", () => {
  it("knows fiscal year and stage folders", () => {
    for (const name of ["2026 - Jul 31", "2026-07-31", "FY2026"]) expect(isYearFolder(name), name).toBe(true);
    for (const name of ["Submitted", "2. WIP", "In Review", "Audio", "Supporting documents"]) expect(isStageFolder(name), name).toBe(true);
    expect(isYearFolder("Halden Foods")).toBe(false);
    expect(isStageFolder("Halden Foods")).toBe(false);
  });

  it("reads a folder of companies, one company, a year folder, a stage folder and loose files", () => {
    const roots = readPick(
      entries([
        "Applications/Halden Foods/2025 - Mar 31/Submitted/PD.docx",
        "Applications/Cedarline Systems/2025 - Dec 31/Drafts/plan.docx",
        "Applications/Client template/Read me.docx",
        "Northgate Labs/2024 - Jun 30/Submitted/PD.docx",
        "2026 - Jul 31/Submitted/02 HaldenFoods 2026-07-31 T1.SO Proofing.docx",
        "Submitted/PD.docx",
        "Loose.pdf",
      ])
    );
    expect(roots.map((root) => [root.name, root.kind])).toEqual([
      ["Applications", "container"],
      ["Northgate Labs", "company"],
      ["2026 - Jul 31", "year"],
      ["Submitted", "stage"],
      ["", "loose"],
    ]);
    expect(roots[0]!.companies).toEqual(["Cedarline Systems", "Client template", "Halden Foods"]);
    expect(needsChecklist(roots)).toBe(true);
    expect(needsCompany(roots)).toBe(true);
    expect(needsCompany(readPick(entries(["Northgate Labs/2024 - Jun 30/PD.docx"])))).toBe(false);
  });

  it("never reads a company whose name holds a year as a fiscal year folder", () => {
    const names = ["1020195 Ontario Inc", "Studio 2020 Inc", "Halden Foods (2019) Inc"];
    for (const name of names) {
      expect(isYearFolder(name), name).toBe(false);
      expect(tickedByDefault(name), name).toBe(true);
      expect(checklistNote(name), name).toBeNull();
    }
    // In a folder of companies, each is listed, ticked, and its files go in.
    const roots = readPick(
      entries([
        "Applications/1020195 Ontario Inc/2025 - Mar 31/Submitted/PD.docx",
        "Applications/Studio 2020 Inc/2024 - Jun 30/Submitted/PD.docx",
        "Applications/Halden Foods (2019) Inc/2026 - Jul 31/Drafts/plan.docx",
        "Applications/Cedarline Systems/2025 - Dec 31/Submitted/PD.docx",
      ])
    );
    expect(roots.map((root) => root.kind)).toEqual(["container"]);
    expect(roots[0]!.companies).toEqual(["1020195 Ontario Inc", "Cedarline Systems", "Halden Foods (2019) Inc", "Studio 2020 Inc"]);
    const ticked = new Map([["Applications", new Set(roots[0]!.companies!.filter(tickedByDefault))]]);
    const plan = planPick(roots, ticked, null);
    expect(plan.excluded).toEqual([]);
    expect(plan.files.map((entry) => entry.path)).toContain("Studio 2020 Inc/2024 - Jun 30/Submitted/PD.docx");
    // Picked alone, each is one company's folder, its paths as they are.
    for (const name of names) {
      const alone = readPick(entries([`${name}/2025 - Mar 31/Submitted/PD.docx`]));
      expect(alone.map((root) => root.kind), name).toEqual(["company"]);
      expect(needsCompany(alone), name).toBe(false);
    }
  });

  it("lists a folder that looks like a fiscal year in the checklist, unticked with a note", () => {
    const roots = readPick(
      entries([
        "Applications/Halden Foods/2025 - Mar 31/Submitted/PD.docx",
        "Applications/Cedarline Systems/2025 - Dec 31/Submitted/PD.docx",
        "Applications/2024 - Jun 30/Submitted/PD.docx",
      ])
    );
    expect(roots[0]!.kind).toBe("container");
    expect(roots[0]!.companies).toEqual(["2024 - Jun 30", "Cedarline Systems", "Halden Foods"]);
    expect(tickedByDefault("2024 - Jun 30")).toBe(false);
    expect(checklistNote("2024 - Jun 30")).toBe("Looks like a fiscal year folder, not a company");
    const ticked = new Map([["Applications", new Set(roots[0]!.companies!.filter(tickedByDefault))]]);
    const plan = planPick(roots, ticked, null);
    expect(plan.excluded.map((entry) => entry.path)).toEqual(["Applications/2024 - Jun 30/Submitted/PD.docx"]);
    // Ticked by hand, it goes in like any other folder.
    const all = planPick(roots, new Map([["Applications", new Set(roots[0]!.companies!)]]), null);
    expect(all.excluded).toEqual([]);
  });

  it("leaves the client template, potential clients and archives unticked at first", () => {
    expect(tickedByDefault("Halden Foods")).toBe(true);
    expect(tickedByDefault("Client template")).toBe(false);
    expect(tickedByDefault("Potential clients")).toBe(false);
    expect(tickedByDefault("Archive 2019")).toBe(false);
  });
});

describe("the company question", () => {
  it("guesses the company and year from PD names, and asks for a year only where nothing gives one", () => {
    const year = readPick(entries(["2026 - Jul 31/Submitted/02 HaldenFoods 2026-07-31 T1.SO Proofing.docx"]));
    expect(companyQuestion(year)).toMatchObject({ askYear: false, yearRequired: false, year: "2026 - Jul 31", what: "year" });
    const stage = readPick(entries(["Submitted/notes.docx"]));
    expect(companyQuestion(stage)).toMatchObject({ askYear: true, yearRequired: true, year: null, what: "stage" });
    const loose = readPick(entries(["notes.pdf"]));
    expect(companyQuestion(loose)).toMatchObject({ askYear: true, yearRequired: false, what: "loose" });
    expect(closestCompany("Halden Foods Inc.", ["Cedarline Systems", "Halden Foods"])).toBe("Halden Foods");
    expect(closestCompany("Brand new", ["Halden Foods"])).toBeNull();
    expect(yearLabelOk("2026 - Jul 31")).toBe(true);
    expect(yearLabelOk("soon")).toBe(false);
  });

  it("puts the chosen company (and year) in front of each path, sends it as context, and leaves unticked companies out", () => {
    const roots = readPick(
      entries([
        "Applications/Halden Foods/2025 - Mar 31/Submitted/PD.docx",
        "Applications/Client template/2025 - Mar 31/Read me.docx",
        "2026 - Jul 31/Submitted/PD.docx",
        "Submitted/Final.docx",
        "Loose.pdf",
      ])
    );
    const checklist = new Map([["Applications", new Set(["Halden Foods"])]]);
    const { files, excluded } = planPick(roots, checklist, { companyName: "Cedarline Systems", fiscalYearLabel: "2025 - Dec 31", category: "supporting" });
    expect(files.map((entry) => [entry.path, entry.context ?? null])).toEqual([
      ["Halden Foods/2025 - Mar 31/Submitted/PD.docx", null],
      ["Cedarline Systems/2026 - Jul 31/Submitted/PD.docx", { companyName: "Cedarline Systems", fiscalYearLabel: "2026 - Jul 31" }],
      ["Cedarline Systems/2025 - Dec 31/Submitted/Final.docx", { companyName: "Cedarline Systems", fiscalYearLabel: "2025 - Dec 31" }],
      ["Cedarline Systems/2025 - Dec 31/Loose.pdf", { companyName: "Cedarline Systems", fiscalYearLabel: "2025 - Dec 31", category: "supporting" }],
    ]);
    expect(excluded.map((entry) => entry.path)).toEqual(["Applications/Client template/2025 - Mar 31/Read me.docx"]);
    // No answer ("Sort them later") keeps the paths as they are.
    expect(planPick(readPick(entries(["Loose.pdf"])), null, null).files.map((entry) => entry.path)).toEqual(["Loose.pdf"]);
    expect(checklistFromSaved(checklistToSaved(checklist))).toEqual(checklist);
  });
});

describe("a folder Banhall cannot place (F1)", () => {
  const known = ["Halden Foods", "Cedarline Systems"];

  it("asks about a folder with no fiscal year folders whose name is no company it knows", () => {
    for (const name of ["Financial Info", "Project 01", "Technical"]) {
      const roots = readPick(entries([`${name}/Invoices/March.pdf`, `${name}/Summary.docx`]), known);
      expect(roots.map((root) => root.kind), name).toEqual(["unknown"]);
      expect(needsCompany(roots), name).toBe(true);
      expect(companyQuestion(roots), name).toMatchObject({ what: "folder", folderName: name, askYear: true, yearRequired: false });
    }
  });

  it("keeps a folder with fiscal year folders, or with a known company's name, a company as before", () => {
    const withYears = readPick(entries(["Northgate Labs/2025 - Dec 31/Submitted/PD.docx"]), known);
    expect(withYears.map((root) => root.kind)).toEqual(["company"]);
    // The same company key the page uses: case, accents and spacing do not matter.
    const knownName = readPick(entries(["HALDEN  FOODS/Submitted/PD.docx", "Cédarline Systems/Plan.docx"]), known);
    expect(knownName.map((root) => root.kind)).toEqual(["company", "company"]);
    expect(needsCompany(knownName)).toBe(false);
    // With no list of companies (the dry run), nothing is asked: paths as they are.
    expect(readPick(entries(["Financial Info/March.pdf"])).map((root) => root.kind)).toEqual(["company"]);
  });

  it("puts the folder inside the chosen company, or keeps it as the company's own folder when it has its name", () => {
    const roots = readPick(entries(["Financial Info/Invoices/March.pdf"]), known);
    const inside = planPick(roots, null, { companyName: "Halden Foods", fiscalYearLabel: null });
    expect(inside.files.map((entry) => [entry.path, entry.context, entry.from])).toEqual([
      ["Halden Foods/Financial Info/Invoices/March.pdf", { companyName: "Halden Foods" }, "Financial Info/Invoices/March.pdf"],
    ]);
    const withYear = planPick(roots, null, { companyName: "Halden Foods", fiscalYearLabel: "2025 - Dec 31" });
    expect(withYear.files[0]!.path).toBe("Halden Foods/2025 - Dec 31/Financial Info/Invoices/March.pdf");

    const own = readPick(entries(["Project 01/Submitted/PD.docx"]), known);
    const asIs = planPick(own, null, { companyName: "Project 01", fiscalYearLabel: null });
    expect(asIs.files.map((entry) => [entry.path, entry.context])).toEqual([["Project 01/Submitted/PD.docx", { companyName: "Project 01" }]]);
    const ownWithYear = planPick(own, null, { companyName: "project 01", fiscalYearLabel: "2026 - Jul 31" });
    expect(ownWithYear.files[0]!.path).toBe("project 01/2026 - Jul 31/Submitted/PD.docx");
    // The server reads each planned path back as the same path.
    for (const entry of [...inside.files, ...withYear.files, ...asIs.files, ...ownWithYear.files]) {
      expect(contextPath(entry.path, entry.context), entry.path).toBe(entry.path);
    }
    // planPick alone still keeps the paths with no answer (the import dry run), but the page
    // never sends an unplaced folder that way: the server would take its name as the company (GR-5).
    expect(planPick(roots, null, null).files.map((entry) => entry.path)).toEqual(["Financial Info/Invoices/March.pdf"]);
    expect(offersSortLater(roots)).toBe(false);
    expect(unplacedWithoutCompany(roots, null)).toBe(true);
  });

  it("offers Sort them later for a year, stage or loose files, never with a folder Banhall could not place (GR-5)", () => {
    for (const paths of [["2026 - Jul 31/WIP/Invoice.pdf"], ["Submitted/PD.docx"], ["notes.pdf"], ["2026 - Jul 31/a.pdf", "notes.pdf"]]) {
      const roots = readPick(entries(paths), known);
      expect(needsCompany(roots), paths.join()).toBe(true);
      expect(offersSortLater(roots), paths.join()).toBe(true);
    }
    for (const paths of [["Financial Info/a.pdf"], ["Financial Info/a.pdf", "Technical/b.pdf"], ["Financial Info/a.pdf", "notes.pdf"], ["Submitted/PD.docx", "Project 01/b.pdf"]]) {
      const roots = readPick(entries(paths), known);
      expect(roots.some((root) => root.kind === "unknown"), paths.join()).toBe(true);
      expect(offersSortLater(roots), paths.join()).toBe(false);
    }
    // No question at all: nothing to offer.
    expect(offersSortLater(readPick(entries(["Halden Foods/2025 - Mar 31/PD.docx"]), known))).toBe(false);
  });

  it("asks again on Resume only when an unplaced folder has no company kept for it (GR-5)", () => {
    const unplaced = readPick(entries(["Financial Info/a.pdf"]), known);
    expect(unplacedWithoutCompany(unplaced, null)).toBe(true);
    expect(unplacedWithoutCompany(unplaced, { companyName: "  ", fiscalYearLabel: null })).toBe(true);
    expect(unplacedWithoutCompany(unplaced, { companyName: "Halden Foods", fiscalYearLabel: null })).toBe(false);
    // Loose files kept with no company ("Sort them later") carry on as they were.
    expect(unplacedWithoutCompany(readPick(entries(["notes.pdf"]), known), null)).toBe(false);
    expect(unplacedWithoutCompany(readPick(entries(["Halden Foods/2025 - Mar 31/PD.docx"]), known), null)).toBe(false);
  });

  it("offers no single folder name when several folders cannot be placed", () => {
    const roots = readPick(entries(["Financial Info/a.pdf", "Technical/b.pdf"]), known);
    expect(companyQuestion(roots)).toMatchObject({ what: "folder", folderName: null });
  });

  it("reads a kept run's folders the way the run first read them", () => {
    const now = readPick(entries(["Project 01/a.pdf", "Halden Foods/b.pdf"]), [...known, "Project 01"]);
    expect(now.map((root) => root.kind)).toEqual(["company", "company"]);
    const again = withSavedKinds(now, [{ name: "Project 01", kind: "unknown" }, { name: "Halden Foods", kind: "company" }]);
    expect(again.map((root) => root.kind)).toEqual(["unknown", "company"]);
    // A folder read as something else (a folder of companies) is never changed.
    const container = readPick(entries(["Applications/Halden Foods/2025 - Mar 31/PD.docx", "Applications/Cedarline Systems/2025 - Dec 31/PD.docx"]), known);
    expect(withSavedKinds(container, [{ name: "Applications", kind: "unknown" }])[0]!.kind).toBe("container");
  });
});

describe("folders the walk could not open, planned like the files (F5)", () => {
  it("drops the folder of companies' own name, leaves out unticked companies, and keeps other paths", () => {
    const roots = readPick(entries(["Applications/Halden Foods/2025 - Mar 31/PD.docx", "Applications/Cedarline Systems/2025 - Dec 31/PD.docx", "Northgate Labs/2024 - Jun 30/PD.docx"]));
    const skip = (path: string): SkipEntry => ({ path, reason: "unreadable", detail: UNREADABLE_FOLDER_DETAIL });
    const checklist = new Map([["Applications", new Set(["Halden Foods"])]]);
    expect(
      planWalkSkips(roots, checklist, [
        skip("Applications/Halden Foods/2025 - Mar 31/Audio"),
        skip("Applications/Cedarline Systems/2025 - Dec 31"),
        skip("Northgate Labs/2024 - Jun 30/Audio"),
        skip("Applications"),
      ]).map((entry) => entry.path)
    ).toEqual(["Halden Foods/2025 - Mar 31/Audio", "Northgate Labs/2024 - Jun 30/Audio", "Applications"]);
  });
});

describe("walking a folder picked with folder access", () => {
  it("gives each file its path from the picked folder, skipping hidden ones", async () => {
    const dir = (name: string, children: Array<FolderHandle | { kind: "file"; name: string; getFile(): Promise<File> }>): FolderHandle => ({
      kind: "directory",
      name,
      async *values() {
        yield* children;
      },
    });
    const leaf = (name: string) => ({ kind: "file" as const, name, getFile: async () => file(name) });
    const root = dir("Applications", [dir("Halden Foods", [dir("2025 - Mar 31", [leaf("PD.docx")]), leaf(".DS_Store")]), dir(".git", [leaf("x")]), leaf("Read me.txt")]);
    const counts: number[] = [];
    const files = await walkFolderHandle(root, (count) => counts.push(count));
    expect(files.map((entry) => entry.path).sort()).toEqual(["Applications/Halden Foods/2025 - Mar 31/PD.docx", "Applications/Read me.txt"]);
    expect(counts.at(-1)).toBe(2);
  });

  it("lists a folder it cannot open and a file it cannot read as unreadable, never drops them (F5)", async () => {
    const leaf = (name: string) => ({ kind: "file" as const, name, getFile: async () => file(name) });
    const locked = (name: string) => ({ kind: "file" as const, name, getFile: async () => Promise.reject(new DOMException("Locked", "NotReadableError")) });
    const unlisted: FolderHandle = {
      kind: "directory",
      name: "Financial Info",
      values() {
        return {
          [Symbol.asyncIterator]() {
            return { next: () => Promise.reject(new DOMException("Not allowed", "NotAllowedError")) };
          },
        };
      },
    };
    const partly: FolderHandle = {
      kind: "directory",
      name: "Drafts",
      async *values() {
        yield leaf("First.docx");
        throw new DOMException("Gone", "NotFoundError");
      },
    };
    const root: FolderHandle = {
      kind: "directory",
      name: "Halden Foods",
      async *values() {
        yield unlisted;
        yield partly;
        yield leaf("PD.docx");
        yield locked("Budget.xlsx");
      },
    };
    const skips: SkipEntry[] = [];
    const files = await walkFolderHandle(root, undefined, (skip) => skips.push(skip));
    expect(files.map((entry) => entry.path).sort()).toEqual(["Halden Foods/Drafts/First.docx", "Halden Foods/PD.docx"]);
    expect(skips).toEqual([
      { path: "Halden Foods/Budget.xlsx", reason: "unreadable", detail: UNREADABLE_WALK_FILE_DETAIL },
      { path: "Halden Foods/Financial Info", reason: "unreadable", detail: UNREADABLE_FOLDER_DETAIL },
      { path: "Halden Foods/Drafts", reason: "unreadable", detail: UNREADABLE_FOLDER_DETAIL },
    ]);
  });
});

describe("a file taken fresh from a picked folder", () => {
  const leaf = (name: string, body: string) => ({ kind: "file" as const, name, getFile: async () => new File([body], name) });
  const folder = (name: string, children: Array<FolderHandle | ReturnType<typeof leaf>>): FolderHandle => ({
    kind: "directory",
    name,
    values: async function* () {
      yield* children;
    },
  });

  it("finds it by the path it had in the pick, and gives null when it is gone", async () => {
    const root = folder("Applications", [folder("Studio 2020 Inc", [folder("2025 - Mar 31", [leaf("PD.docx", "now")])])]);
    const found = await freshFile(root, "Applications/Studio 2020 Inc/2025 - Mar 31/PD.docx");
    expect(await found?.text()).toBe("now");
    expect(await freshFile(root, "Applications/Studio 2020 Inc/2025 - Mar 31/Gone.docx")).toBeNull();
    expect(await freshFile(root, "Elsewhere/PD.docx")).toBeNull();
  });

  it("keeps the path a file had in the pick when the plan changes it", () => {
    const roots = readPick(entries(["Applications/Halden Foods/2025 - Mar 31/PD.docx", "Applications/Cedarline Systems/2025 - Dec 31/PD.docx"]));
    const { files } = planPick(roots, null, null);
    expect(files.map((entry) => [entry.path, entry.from])).toContainEqual(["Halden Foods/2025 - Mar 31/PD.docx", "Applications/Halden Foods/2025 - Mar 31/PD.docx"]);
  });
});

describe("isStageFolder agrees with the server (review round 3, P3-2)", () => {
  it("reads Resubmitted as a stage folder, and a company's name next to a stage word as a company", () => {
    expect(isStageFolder("Resubmitted")).toBe(true);
    expect(isStageFolder("2. To be submitted")).toBe(true);
    expect(isStageFolder("Supporting documents")).toBe(true);
    expect(isStageFolder("1020195 Review")).toBe(false);
    expect(isStageFolder("株式会社 Submitted")).toBe(false);
    expect(isStageFolder("🚀 Drafts")).toBe(false);
    expect(isStageFolder("Draftline Foods")).toBe(false);
  });
});
