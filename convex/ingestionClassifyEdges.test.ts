/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "./_generated/api";
import schema from "./schema";
import {
  INGEST_EXTENSIONS,
  LARGE_FILE_EXTENSIONS,
  MAX_FILE_BYTES,
  MAX_LARGE_FILE_BYTES,
  SPREADSHEET_EXTENSIONS,
  classify,
  classifyItemPath,
  contextCompanyName,
  contextPath,
  extensionOf,
  fiscalYearOfLabel,
  isFiscalYearFolderName,
  isJunkPath,
  labelsForItemPath,
  maxFileBytesFor,
  pairGroupKeyFor,
  readLabelFiscalYearEnd,
  sanitizeRelPath,
  uploadUpsertFields,
  versionChainKeyFor,
} from "./lib/ingestionClassify";

const modules = import.meta.glob("./**/*.ts");
const HALDEN_FY = "Halden Foods/2026 - Jul 31";

describe("fiscal year folder detection and label parsing", () => {
  it("recognizes standard and variant fiscal year folder names", () => {
    const yearLabels = [
      "2026 - Jul 31",
      "FY2026",
      "2025-2026",
      "Year end 2026",
      "FYE 2026",
      "Fiscal Year 2026",
      "Financial Year Ending Mar 31 2026",
      "2026-07-31",
      "2026",
      "YR 2025",
    ];
    for (const label of yearLabels) {
      expect(isFiscalYearFolderName(label), label).toBe(true);
      expect(fiscalYearOfLabel(label), label).toBeDefined();
    }

    expect(classify("Halden Foods/2026 - Jul 31/Submitted", "PD.docx")).toMatchObject({
      clientName: "Halden Foods",
      fiscalYear: 2026,
      fiscalYearEnd: Date.UTC(2026, 6, 31),
      fiscalYearEndAssumed: false,
      category: "final_pd",
    });
    expect(classify("Halden Foods/FY2026/Drafts", "plan.docx")).toMatchObject({
      clientName: "Halden Foods",
      fiscalYear: 2026,
      fiscalYearEnd: Date.UTC(2026, 11, 31),
      fiscalYearEndAssumed: true,
      category: "draft",
    });
    expect(classify("Halden Foods/2025-2026/WIP", "notes.docx")).toMatchObject({
      clientName: "Halden Foods",
      fiscalYear: 2025,
      category: "draft",
    });
    expect(classify("Halden Foods/Year end 2026/Submitted", "PD.docx")).toMatchObject({
      clientName: "Halden Foods",
      fiscalYear: 2026,
      fiscalYearEnd: Date.UTC(2026, 11, 31),
      fiscalYearEndAssumed: true,
      category: "final_pd",
    });
  });

  it("never treats a standalone fiscal year folder path as a company name", () => {
    for (const label of ["2026 - Jul 31", "FY2026", "2025-2026", "Year end 2026"]) {
      const submitted = classify(`${label}/Submitted`, "PD.docx");
      expect(submitted.clientName, label).toBeUndefined();
      expect(submitted.companyKey, label).toBeUndefined();
      expect(submitted.category, label).toBe("final_pd");
      expect(submitted.fiscalYear, label).toBeDefined();

      const draft = classify(`${label}/Drafts`, "plan.docx");
      expect(draft.clientName, label).toBeUndefined();
      expect(draft.category, label).toBe("draft");
    }
  });

  it("keeps company names containing years or numbers as companies, never year folders", () => {
    for (const company of [
      "2020 Logistics Inc",
      "Halden Foods 2019",
      "3K",
      "3K Coatings",
      "3GA Marine",
      "1020195 Ontario Inc",
    ]) {
      expect(isFiscalYearFolderName(company), company).toBe(false);
      const res = classify(`${company}/2026 - Jul 31/Submitted`, "PD.docx");
      expect(res.clientName, company).toBe(company);
      expect(res.fiscalYear, company).toBe(2026);
      expect(res.category, company).toBe("final_pd");
    }
  });

  it("does not extract a fiscal year from digits embedded inside a longer company or order number", () => {
    expect(fiscalYearOfLabel("1020195 Ontario Inc")).toBeUndefined();
    expect(fiscalYearOfLabel("Order 120245")).toBeUndefined();
    const res = classify("Halden Foods/1020195 Ontario Inc", "nda.pdf");
    expect(res.fiscalYear).toBeUndefined();
    expect(res.category).toBe("company_file");
  });

  it("rejects non-ASCII, emoji, and numbered-company folders that happen to contain a year", () => {
    expect(isFiscalYearFolderName("🚀 2025")).toBe(false);
    expect(isFiscalYearFolderName("株式会社 2025")).toBe(false);
    expect(isFiscalYearFolderName("1020195 (2025)")).toBe(false);
    expect(isFiscalYearFolderName("1234567 2025")).toBe(false);
  });

  it("reads month-end and leap-year dates accurately in readLabelFiscalYearEnd", () => {
    expect(readLabelFiscalYearEnd("2024 - Feb 29", 2024)).toEqual({
      fiscalYearEnd: Date.UTC(2024, 1, 29),
      assumed: false,
    });
    expect(readLabelFiscalYearEnd("2025 - Feb 29", 2025)).toEqual({
      fiscalYearEnd: Date.UTC(2025, 1, 28),
      assumed: true,
      month: 1,
    });
    expect(readLabelFiscalYearEnd("2026 - Jul 31", 2026)).toEqual({
      fiscalYearEnd: Date.UTC(2026, 6, 31),
      assumed: false,
    });
  });
});

describe("the tax prefix rule and financial folders", () => {
  it("keeps tax-prefixed non-money folders as drafts or review copies while filing real money folders as supporting", () => {
    for (const folder of [
      "SR&ED Tax Credit",
      "TaxCredit",
      "Taxonomy",
      "Taxation",
      "Tax",
      "Tax-related notes",
    ]) {
      expect(classify(`${HALDEN_FY}/Drafts/${folder}`, "notes.docx").category, folder).toBe("draft");
      expect(classify(`${HALDEN_FY}/In Review/${folder}`, "notes.docx").category, folder).toBe("review_copy");
    }

    for (const folder of [
      "Tax Return",
      "Tax returns",
      "T2 Tax Return",
      "TaxReturn",
      "Taxes",
      "Financial Info",
      "FinancialInfo",
      "Financials",
      "Finance",
      "Invoices",
      "Invoice",
      "Accounting",
      "Payroll",
      "Receipts",
      "Expenses",
      "Bank Statements",
    ]) {
      expect(classify(`${HALDEN_FY}/Drafts/${folder}`, "notes.docx").category, folder).toBe("supporting");
      expect(classify(`${HALDEN_FY}/WIP/${folder}`, "notes.docx").category, folder).toBe("supporting");
      expect(classify(`${HALDEN_FY}/In Review/${folder}`, "notes.docx").category, folder).toBe("supporting");
    }
  });

  it("keeps files in Drafts, WIP or In Review subfolders inside a financial or tax-returns folder as supporting", () => {
    expect(classify(`${HALDEN_FY}/Financial Info/Drafts`, "T2_draft.pdf").category).toBe("supporting");
    expect(classify(`${HALDEN_FY}/Financial Info/Drafts`, "T2_draft.docx").category).toBe("supporting");
    expect(classify(`${HALDEN_FY}/Tax returns/WIP`, "schedule.docx").category).toBe("supporting");
    expect(classify(`${HALDEN_FY}/Invoices/In Review`, "invoice_042.pdf").category).toBe("supporting");
    expect(classify(`${HALDEN_FY}/Payroll/Drafts`, "payroll_summary.docx").category).toBe("supporting");
  });
});

describe("WIP, Drafts, Final, Submitted and Archive folders", () => {
  it("distinguishes WIP PDFs from WIP Word docs and keeps Drafts PDFs as drafts", () => {
    expect(classify(`${HALDEN_FY}/WIP`, "draft.docx").category).toBe("draft");
    expect(classify(`${HALDEN_FY}/WIP`, "notes.txt").category).toBe("draft");
    expect(classify(`${HALDEN_FY}/WIP`, "invoice.pdf").category).toBe("supporting");
    expect(classify(`${HALDEN_FY}/Work in Progress`, "tax_notice.pdf").category).toBe("supporting");
    expect(classify(`${HALDEN_FY}/Drafts`, "fermentation_draft.pdf").category).toBe("draft");
    expect(classify(`${HALDEN_FY}/Drafts`, "fermentation_draft.docx").category).toBe("draft");
    expect(classify(`${HALDEN_FY}/In Review`, "review_copy.pdf").category).toBe("review_copy");
  });

  it("classifies Final and Archive folders without promoting non-submission folders to final_pd", () => {
    expect(classify(`${HALDEN_FY}/Final`, "Project Description.docx").category).toBe("supporting");
    expect(classify(`${HALDEN_FY}/Final`, "01 HaldenFoods 2026-07-31 T0.DW Cooling.docx").category).toBe("final_pd");
    expect(classify(`${HALDEN_FY}/Submitted`, "Project Description.docx").category).toBe("final_pd");
    expect(classify(`${HALDEN_FY}/Submitted`, "Project Description.pdf").category).toBe("supporting");
    expect(classify(`${HALDEN_FY}/Unsubmitted`, "Project Description.docx").category).toBe("supporting");
    expect(classify(`${HALDEN_FY}/Not submitted`, "Project Description.docx").category).toBe("supporting");
    expect(classify(`${HALDEN_FY}/Archive`, "old.docx").category).toBe("supporting");
    expect(classify(`${HALDEN_FY}/Submitted/Archive`, "old.docx").category).toBe("supporting");
    expect(classify(`${HALDEN_FY}/Drafts/Archive`, "old.docx").category).toBe("draft");
  });

  it("keeps spreadsheets as supporting in every stage folder, and transcript only inside Audio", () => {
    for (const ext of SPREADSHEET_EXTENSIONS) {
      expect(classify(`${HALDEN_FY}/Submitted`, `hours.${ext}`).category, ext).toBe("supporting");
      expect(classify(`${HALDEN_FY}/Drafts`, `hours.${ext}`).category, ext).toBe("supporting");
      expect(classify(`${HALDEN_FY}/In Review`, `hours.${ext}`).category, ext).toBe("supporting");
      expect(classify(`${HALDEN_FY}/WIP`, `hours.${ext}`).category, ext).toBe("supporting");
    }
  });

  it("never turns a bare picked stage folder into a company name when sorted later without a company", () => {
    const submitted = classify("Submitted", "PD.docx");
    expect(submitted.clientName).toBeUndefined();
    expect(submitted.companyKey).toBeUndefined();
    expect(submitted.category).toBe("final_pd");

    const drafts = classify("Drafts", "plan.docx");
    expect(drafts.clientName).toBeUndefined();
    expect(drafts.companyKey).toBeUndefined();
    expect(drafts.category).toBe("draft");

    const wip = classify("WIP", "notes.docx");
    expect(wip.clientName).toBeUndefined();
    expect(wip.category).toBe("draft");

    const review = classify("In Review", "notes.docx");
    expect(review.clientName).toBeUndefined();
    expect(review.category).toBe("review_copy");

    const audio = classify("Audio", "interview.vtt");
    expect(audio.clientName).toBeUndefined();
    expect(audio.category).toBe("transcript");
  });

  it("keeps a company whose name starts with a stage word, and reads a numbered bare stage folder as a stage", () => {
    for (const company of ["Draftline Foods", "Review Corp", "Submittable Inc", "Audio Visual Ltd", "WIP Labs"]) {
      const res = classify(`${company}/2026 - Jul 31/Drafts`, "plan.docx");
      expect(res.clientName, company).toBe(company);
      expect(res.category, company).toBe("draft");
      expect(classify(company, "nda.pdf").clientName, company).toBe(company);
    }
    expect(classify("2. To be submitted", "PD.docx")).toMatchObject({ category: "final_pd" });
    expect(classify("2. To be submitted", "PD.docx").clientName).toBeUndefined();
    expect(classify("Drafts/In Review", "notes.docx")).toMatchObject({ category: "review_copy" });
    expect(classify("Drafts/In Review", "notes.docx").clientName).toBeUndefined();
    // A scheme-named file under a bare stage folder still gives its company and year.
    expect(classify("Submitted", "01 HaldenFoods 2026-07-31 T0.DW Cooling.docx")).toMatchObject({
      clientName: "Halden Foods",
      fiscalYear: 2026,
      category: "final_pd",
    });
  });
});

describe("final PDs named R2, rev 2, FINAL v3 and scheme-named PDs", () => {
  it("keeps non-scheme R2, rev 2 and FINAL v3 Word files in Submitted as final_pd", () => {
    for (const name of [
      "Fermentation R2.docx",
      "Fermentation rev 2.docx",
      "Fermentation FINAL v3.docx",
      "01 Fermentation rev 2.docx",
      "01 Fermentation FINAL v3.docx",
      "01 HaldenFoods 2026-07-31 FINAL v3.docx",
      "01 HaldenFoods 2026-07-31 rev 2.docx",
      "01 HaldenFoods 2026-07-31 R2 Fermentation.docx",
    ]) {
      const res = classify(`${HALDEN_FY}/Submitted`, name);
      expect(res.category, name).toBe("final_pd");
      expect(res.docKind, name).toBe("pd");
    }
  });

  it("maps scheme-named version codes T/S to final_pd, R to review_copy and W to draft with full metadata", () => {
    // Deliberate scheme rule: a scheme R token (with initials or bare at the end of a numbered PD) maps to review_copy.
    expect(classify(`${HALDEN_FY}/Submitted`, "01 HaldenFoods 2026-07-31 R2.DW.PN Cooling.docx")).toMatchObject({
      category: "review_copy",
      docKind: "supporting",
      pdNumber: "1",
      versionCode: "R",
      versionNumber: 2,
      writerInitials: "DW",
      reviewerInitials: "PN",
      versionChainKey: "halden foods::2026::1",
    });
    expect(classify(`${HALDEN_FY}/Submitted`, "01 HaldenFoods 2026-07-31 R2.docx")).toMatchObject({
      category: "review_copy",
      versionCode: "R",
      versionNumber: 2,
    });
    // T0/S0 work for both Word and PDF, even outside Submitted, including capital O for zero and spaced version dot.
    expect(classify(`${HALDEN_FY}/WIP`, "01 HaldenFoods 2026-07-31 TO. DW.PN.KT Cooling.pdf")).toMatchObject({
      category: "final_pd",
      docKind: "pd",
      pdNumber: "1",
      versionCode: "T",
      versionNumber: 0,
      writerInitials: "DW",
      reviewerInitials: "PN",
      clientInitials: "KT",
      initialsGroups: ["DW", "PN", "KT"],
      versionChainKey: "halden foods::2026::1",
    });
    expect(classify(`${HALDEN_FY}/Drafts`, "01 HaldenFoods 2026-07-31 S0.SO Cooling.docx")).toMatchObject({
      category: "final_pd",
      docKind: "pd",
      versionCode: "S",
      versionNumber: 0,
    });
    // Lowercase reviewer initials flag reviewerInProgress on R/W, never on T/S.
    expect(classify(`${HALDEN_FY}/In Review`, "02 HaldenFoods 2026-07-31 R1.dw.so Cooling.docx").reviewerInProgress).toBe(true);
    expect(classify(`${HALDEN_FY}/Submitted`, "02 HaldenFoods 2026-07-31 T1.dw.so Cooling.docx").reviewerInProgress).toBeUndefined();
    expect(versionChainKeyFor("halden foods", 2026, "01a")).toBe("halden foods::2026::1a");
    expect(versionChainKeyFor("halden foods", undefined, "1")).toBeUndefined();
  });
});

describe("Windows backslashes, mixed case, trailing spaces and dots, unicode, emoji, deep nesting and path length > 260", () => {
  it("sanitizes Windows backslashes, leading/trailing slashes, traversal segments, spaces and 260+ char paths", () => {
    expect(sanitizeRelPath("  Halden Foods \\ 2026 - Jul 31 \\ . \\ .. \\ Submitted \\ PD.docx  ")).toBe(
      "Halden Foods/2026 - Jul 31/Submitted/PD.docx"
    );
    expect(sanitizeRelPath("\\..\\.\\")).toBeNull();
    expect(sanitizeRelPath("")).toBeNull();

    const exact1024 = `Halden Foods/2026 - Jul 31/${"x".repeat(1024 - "Halden Foods/2026 - Jul 31/".length - "/PD.docx".length)}/PD.docx`;
    expect(exact1024.length).toBe(1024);
    expect(sanitizeRelPath(exact1024)).toBe(exact1024);
    expect(sanitizeRelPath(`${exact1024}x`)).toBeNull();

    // Windows MAX_PATH (260 chars) is accepted cleanly.
    const deep = Array.from({ length: 22 }, (_, i) => `NestedFolder_${String(i + 1).padStart(2, "0")}`).join("/");
    const pathOver260 = `Halden Foods/2026 - Jul 31/WIP/${deep}/notes.docx`;
    expect(pathOver260.length).toBeGreaterThan(260);
    expect(sanitizeRelPath(pathOver260)).toBe(pathOver260);
    expect(classifyItemPath(pathOver260, "notes.docx")).toMatchObject({
      clientName: "Halden Foods",
      fiscalYear: 2026,
      category: "draft",
    });
  });

  it("handles Windows backslashes and traversal-only paths in contextPath", () => {
    expect(
      contextPath("Halden Foods\\2026 - Jul 31\\Submitted\\PD.docx", { companyName: "Halden Foods" })
    ).toBe("Halden Foods/2026 - Jul 31/Submitted/PD.docx");
    expect(
      contextPath("2026 - Jul 31\\Drafts\\plan.docx", { companyName: "Halden Foods", fiscalYearLabel: "2025 - Mar 31" })
    ).toBe("Halden Foods/2025 - Mar 31/Drafts/plan.docx");
    expect(
      contextPath("2026 - Jul 31\\Drafts\\plan.docx", { fiscalYearLabel: "2025 - Mar 31" })
    ).toBe("2025 - Mar 31/Drafts/plan.docx");
    expect(contextPath("..", { companyName: "Halden Foods" })).toBeNull();
    expect(contextPath("Halden Foods/..", { companyName: "Cedarline Systems" })).toBeNull();
  });

  it("detects junk files on both forward-slash and Windows backslash paths", () => {
    for (const p of [
      "Halden Foods/2026 - Jul 31/Thumbs.db",
      "Halden Foods/2026 - Jul 31/desktop.ini",
      "Halden Foods/2026 - Jul 31/.DS_Store",
      "Halden Foods/2026 - Jul 31/~$PD.docx",
      "Halden Foods/2026 - Jul 31/.PD.docx.icloud",
      "Halden Foods/__MACOSX/PD.docx",
      "Halden Foods\\2026 - Jul 31\\Thumbs.db",
      "Halden Foods\\2026 - Jul 31\\desktop.ini",
      "Halden Foods\\2026 - Jul 31\\.DS_Store",
      "Halden Foods\\2026 - Jul 31\\~$PD.docx",
      "Halden Foods\\.git\\config.txt",
      "__MACOSX\\Halden Foods\\PD.docx",
    ]) {
      expect(isJunkPath(p), p).toBe(true);
    }
    expect(isJunkPath("Halden Foods/2026 - Jul 31/Submitted/PD.docx")).toBe(false);
  });

  it("folds accents and mixed case into one companyKey and pairGroupKey, and preserves emoji", () => {
    const accented = classify("Société Halden Ltée/2026 - Jul 31/SUBMITTED", "Évaluation.DOCX");
    const ascii = classify("SOCIETE  HALDEN  LTEE/2026 - Jul 31/wIp/Technical/AuDiO", "call.VTT");
    expect(accented.companyKey).toBe("societe halden ltee");
    expect(accented.companyKey).toBe(ascii.companyKey);
    expect(accented.pairGroupKey).toBe(ascii.pairGroupKey);
    expect(accented.category).toBe("final_pd");
    expect(ascii.category).toBe("transcript");

    expect(contextPath("Societe Halden Ltee/2026 - Jul 31/Drafts/plan.docx", { companyName: "Société Halden Ltée" })).toBe(
      "Société Halden Ltée/2026 - Jul 31/Drafts/plan.docx"
    );

    const emoji = classify("🚀 Northgate Labs/2026 - Jul 31/Drafts", "Prototype 🧪.docx");
    expect(emoji).toMatchObject({
      clientName: "🚀 Northgate Labs",
      fiscalYear: 2026,
      category: "draft",
    });
    expect(extensionOf("PD.docx.")).toBe("");
    expect(extensionOf("SCAN.PDF")).toBe("pdf");
    expect(maxFileBytesFor("SCAN.PDF", "upload_url")).toBe(MAX_LARGE_FILE_BYTES);
    expect(maxFileBytesFor("SCAN.PDF", "body")).toBe(MAX_FILE_BYTES);
    expect(maxFileBytesFor("Hours.xlsx", "upload_url")).toBe(MAX_FILE_BYTES);
    expect([...LARGE_FILE_EXTENSIONS]).toEqual(["pdf"]);
    expect([...INGEST_EXTENSIONS].sort()).toEqual(["csv", "doc", "docx", "pdf", "txt", "vtt", "xls", "xlsx"]);
  });

  it("keeps identical file names in two companies distinct in uploadUpsertFields and labelsForItemPath", () => {
    const a = uploadUpsertFields("Halden Foods/2026 - Jul 31/Submitted/PD.docx", 500, 1_700_000_000_000, "a".repeat(64));
    const b = uploadUpsertFields("Cedarline Systems/2026 - Jul 31/Submitted/PD.docx", 500, 1_700_000_000_000, "a".repeat(64));
    expect(a.driveItemId).not.toBe(b.driveItemId);
    expect(a.clientName).toBe("Halden Foods");
    expect(b.clientName).toBe("Cedarline Systems");
    expect(a.pairGroupKey).toBe(pairGroupKeyFor("halden foods", 2026));
    expect(b.pairGroupKey).toBe(pairGroupKeyFor("cedarline systems", 2026));
    expect(labelsForItemPath(a.path, a.name).companyKey).toBe("halden foods");
    expect(labelsForItemPath(b.path, b.name).companyKey).toBe("cedarline systems");
  });
});

describe("contextPath and stageImportFiles context overrides", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("overrides company, fiscal year and category via contextPath and contextCompanyName", () => {
    expect(contextCompanyName({ companyName: "  Halden / West  " })).toBe("Halden - West");
    expect(contextCompanyName({ companyName: ".." })).toBeUndefined();
    expect(contextCompanyName({ companyName: "   " })).toBeUndefined();

    expect(
      contextPath("Cedarline Systems/2025 - Mar 31/Submitted/PD.docx", {
        companyName: "Halden Foods",
        fiscalYearLabel: "2026 - Jul 31",
      })
    ).toBe("Halden Foods/2026 - Jul 31/Submitted/PD.docx");
    expect(
      contextPath("2020 Logistics Inc/2025 - Mar 31/Drafts/plan.docx", { companyName: "Halden Foods" })
    ).toBe("Halden Foods/2025 - Mar 31/Drafts/plan.docx");
  });

  it("lets the dialog context company, year and category override the path and scheme filename in stageImportFiles", async () => {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      await ctx.db.insert("users", { authId: "edges-admin", role: "admin", firstName: "Dana", lastName: "Whitlock" });
    });
    const admin = t.withIdentity({ subject: "edges-admin" });
    const text = "Halden fermentation project description";
    const storageId = await t.run((ctx) => ctx.storage.store(new Blob([text])));
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    const hash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    const size = new TextEncoder().encode(text).length;

    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: 1, alreadyHere: 0 });
    const rawPath = "2026 - Jul 31/Drafts/01 CedarlineSystems 2025-03-31 W1.DW ColdChain.docx";
    const [outcome] = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [
        {
          path: rawPath,
          name: "01 CedarlineSystems 2025-03-31 W1.DW ColdChain.docx",
          size,
          lastModifiedAt: 1_700_000_000_000,
          hash,
          storageId,
          context: {
            companyName: "Halden Foods",
            fiscalYearLabel: "2026 - Jul 31",
            category: "final_pd",
          },
        },
      ],
    });
    expect(outcome.outcome).toBe("staged");
    const row = (await t.run((ctx) => ctx.db.get(outcome.itemId!)))!;
    expect(row).toMatchObject({
      path: "Halden Foods/2026 - Jul 31/Drafts/01 CedarlineSystems 2025-03-31 W1.DW ColdChain.docx",
      clientName: "Halden Foods",
      companyKey: "halden foods",
      fiscalYear: 2026,
      category: "final_pd",
      docKind: "pd",
      pairGroupKey: "halden foods::2026",
      versionChainKey: "halden foods::2026::1",
    });
    expect(row.editedLabels).toEqual(expect.arrayContaining(["company", "category"]));
  });
});

describe("scale: classifying 20,000 paths across 344 companies", () => {
  it("sanitizes, junk-checks and classifies 20,000 paths across 344 companies well under 2 s", () => {
    const COMPANIES = 344;
    const TOTAL = 20_000;
    const stages = [
      "Submitted/01 Company 2026-07-31 T0.DW Thermal.docx",
      "Drafts/notes.docx",
      "WIP/Financial Info/invoice.pdf",
      "WIP/Technical/Audio/call.vtt",
      "Supporting/hours.xlsx",
    ];
    const paths = Array.from({ length: TOTAL }, (_, i) => {
      const c = i % COMPANIES;
      const company = c % 20 === 0 ? `${2015 + (c % 10)} Logistics ${c} Inc` : `Company ${String(c + 1).padStart(3, "0")} Corp`;
      return `${company}/2026 - Jul 31/${stages[i % stages.length]!}`;
    });

    const start = performance.now();
    const seenCompanies = new Set<string>();
    let finalPds = 0;
    for (const raw of paths) {
      const clean = sanitizeRelPath(raw)!;
      if (isJunkPath(clean)) continue;
      const name = clean.slice(clean.lastIndexOf("/") + 1);
      const res = classifyItemPath(clean, name);
      if (res.companyKey) seenCompanies.add(res.companyKey);
      if (res.category === "final_pd") finalPds += 1;
    }
    const elapsedMs = performance.now() - start;

    expect(seenCompanies.size).toBe(COMPANIES);
    expect(finalPds).toBe(TOTAL / stages.length);
    expect(elapsedMs).toBeLessThan(2_000);
  });
});
