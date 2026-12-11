// Adversarial tests for the round 1 and round 2 fixes in convex/lib/ingestionClassify.ts:
// bare stage folders at the top, money folders below the year, whole-number years,
// isFiscalYearFolderName, contextPath, and isJunkPath.
import { describe, expect, it } from "vitest";
import {
  classify,
  classifyItemPath,
  contextPath,
  fiscalYearOfLabel,
  isFiscalYearFolderName,
  isJunkPath,
  isStageFolderName,
  sanitizeRelPath,
} from "./lib/ingestionClassify";

describe("stage folders at the top (isStageFolderName and classify)", () => {
  it("recognizes bare Resubmitted, Resubmit, and Resubmission folders as stage folders instead of companies", () => {
    for (const folder of ["Resubmitted", "Resubmit", "2. Resubmitted", "To Resubmit"]) {
      expect(isStageFolderName(folder), folder).toBe(true);
      const res = classify(folder, "Project01.docx");
      expect(res.clientName, folder).toBeUndefined();
      expect(res.companyKey, folder).toBeUndefined();
      expect(res.category, folder).toBe("final_pd");
    }
    // The contract (product-domain.md) makes a final PD only from a folder holding "submit" or "resubmit", so these are stage folders whose files wait for a person.
    for (const folder of ["Resubmission", "Submissions", "2. Submission"]) {
      expect(isStageFolderName(folder), folder).toBe(true);
      const res = classify(folder, "Project01.docx");
      expect(res.clientName, folder).toBeUndefined();
      expect(res.companyKey, folder).toBeUndefined();
      expect(res.category, folder).toBe("unknown");
    }
  });

  it("classifies numbered bare Audio folders consistently as transcripts instead of unknown", () => {
    for (const folder of ["2. Audio", "01 - Audio", "3 Audio"]) {
      expect(isStageFolderName(folder), folder).toBe(true);
      const res = classify(folder, "interview.vtt");
      expect(res.clientName, folder).toBeUndefined();
      expect(res.docKind, folder).toBe("transcript");
      expect(res.category, folder).toBe("transcript");
    }
  });

  it("keeps non-ASCII, emoji, and numbered-company folders with a stage word as companies", () => {
    for (const company of [
      "株式会社 Submitted",
      "🚀 Drafts",
      "Ω Review",
      "1020195 Review",
      "1020195 Audio",
      "1020195 Submitted",
    ]) {
      expect(isStageFolderName(company), company).toBe(false);
    }
    expect(classify("株式会社 Submitted", "PD.docx")).toMatchObject({
      clientName: "株式会社 Submitted",
      category: "final_pd",
    });
    expect(classify("1020195 Review", "notes.docx")).toMatchObject({
      clientName: "1020195 Review",
      category: "company_file",
    });
  });

  it("classifies nested bare stage folders, WIP PDFs, spreadsheets, and money subfolders without inventing a company", () => {
    expect(classify("Drafts/In Review", "plan.docx")).toMatchObject({
      clientName: undefined,
      fiscalYear: undefined,
      category: "review_copy",
    });
    expect(classify("In Review/Drafts", "plan.docx")).toMatchObject({
      clientName: undefined,
      fiscalYear: undefined,
      category: "draft",
    });
    expect(classify("WIP", "invoice.pdf")).toMatchObject({
      clientName: undefined,
      fiscalYear: undefined,
      category: "unknown",
    });
    expect(classify("WIP", "notes.docx")).toMatchObject({
      clientName: undefined,
      fiscalYear: undefined,
      category: "draft",
    });
    expect(classify("Drafts", "costs.xlsx")).toMatchObject({
      clientName: undefined,
      fiscalYear: undefined,
      category: "unknown",
    });
    expect(classify("Drafts/Financial Info", "T2.docx")).toMatchObject({
      clientName: undefined,
      fiscalYear: undefined,
      category: "unknown",
    });
    expect(classify("Submitted/Old", "backup.docx")).toMatchObject({
      clientName: undefined,
      fiscalYear: undefined,
      category: "unknown",
    });
    expect(classify("Unsubmitted", "notes.docx")).toMatchObject({
      clientName: "Unsubmitted",
      category: "company_file",
    });
    expect(classify("In", "notes.docx")).toMatchObject({
      clientName: "In",
      category: "company_file",
    });
  });

  it("reads company and fiscal year from scheme-named PDs inside bare stage folders", () => {
    const finalPd = classify("Submitted", "01 HaldenFoods 2025-06-30 T0.DW.docx");
    expect(finalPd).toMatchObject({
      clientName: "Halden Foods",
      fiscalYear: 2025,
      fiscalYearEnd: Date.UTC(2025, 5, 30),
      fiscalYearEndAssumed: false,
      category: "final_pd",
      docKind: "pd",
      versionCode: "T",
      pdNumber: "1",
      versionChainKey: "halden foods::2025::1",
    });

    const reviewPd = classify("Drafts", "02 CedarlineSystems 2025-03-31 R1.DW.SO.docx");
    expect(reviewPd).toMatchObject({
      clientName: "Cedarline Systems",
      fiscalYear: 2025,
      category: "review_copy",
      versionCode: "R",
      pdNumber: "2",
    });
  });
});

describe("money folders below the fiscal year (nearestStage)", () => {
  it("ignores money words in the company or fiscal year folder while letting deeper money folders override stage folders", () => {
    expect(classify("Halden Financial Corp/2025 - Jun 30/Drafts", "plan.docx")).toMatchObject({
      clientName: "Halden Financial Corp",
      fiscalYear: 2025,
      category: "draft",
    });
    expect(classify("Halden Foods/Financial Year 2025/In Review", "plan.docx")).toMatchObject({
      clientName: "Halden Foods",
      fiscalYear: 2025,
      category: "review_copy",
    });
    expect(classify("Halden Foods/2025 - Jun 30/Drafts/Financial Info/In Review", "notes.docx")).toMatchObject({
      clientName: "Halden Foods",
      fiscalYear: 2025,
      category: "supporting",
    });
    expect(classify("Halden Foods/2025 - Jun 30/Financial Info/Drafts/In Review", "notes.docx")).toMatchObject({
      clientName: "Halden Foods",
      fiscalYear: 2025,
      category: "supporting",
    });
  });

  it("recognizes CamelCase money folders and preserves final_pd in Submitted under a money folder", () => {
    for (const money of ["TaxReturn", "BankStatements", "FinancialInfo", "T4Payroll"]) {
      expect(classify(`Northgate Labs/2026 - Jul 31/${money}/Drafts`, "schedule.docx").category, money).toBe(
        "supporting"
      );
    }
    expect(classify("Northgate Labs/2026 - Jul 31/SR&ED Tax Credit/Drafts", "plan.docx").category).toBe("draft");
    expect(classify("Northgate Labs/2026 - Jul 31/Financial Info/Submitted", "PD.docx")).toMatchObject({
      docKind: "pd",
      category: "final_pd",
    });
  });
});

describe("years as whole numbers and isFiscalYearFolderName", () => {
  it("recognizes underscore-separated fiscal year folder names", () => {
    for (const label of ["2026_Jul_31", "FY_2026", "Fiscal_Year_2026", "FYE_2025_Mar_31", "2025_FY"]) {
      expect(isFiscalYearFolderName(label), label).toBe(true);
      const res = classify(`${label}/Submitted`, "PD.docx");
      expect(res.clientName, label).toBeUndefined();
      expect(res.category, label).toBe("final_pd");
    }
  });

  it("enforces 1900-2099 whole-number year boundaries and rejects embedded or compact-date digit runs", () => {
    expect(fiscalYearOfLabel("1900")).toBe(1900);
    expect(fiscalYearOfLabel("2099")).toBe(2099);
    expect(fiscalYearOfLabel("1899")).toBeUndefined();
    expect(fiscalYearOfLabel("2100")).toBeUndefined();
    expect(fiscalYearOfLabel("20250731")).toBeUndefined();
    expect(fiscalYearOfLabel("99202500")).toBeUndefined();
    expect(fiscalYearOfLabel("1020195 (2025)")).toBe(2025);

    expect(isFiscalYearFolderName("FY2025-26")).toBe(true);
    expect(isFiscalYearFolderName("2025/2026")).toBe(true);
    expect(isFiscalYearFolderName("2026_07_31")).toBe(true);
    expect(isFiscalYearFolderName("2025 - Jul31")).toBe(true);
    expect(isFiscalYearFolderName("20250731")).toBe(false);
    expect(isFiscalYearFolderName("123rd (2025)")).toBe(false);
    expect(isFiscalYearFolderName("3K (2025)")).toBe(false);
    expect(isFiscalYearFolderName("2025 - Dec 31 (Final)")).toBe(false);
    expect(isFiscalYearFolderName("1899")).toBe(false);
    expect(isFiscalYearFolderName("2100")).toBe(false);
  });
});

describe("contextPath interactions with stage folders, slashes, and traversal", () => {
  it("places year-only context above a bare stage folder so both fiscal year and stage survive classification", () => {
    const submittedPath = contextPath("Submitted/PD.docx", { fiscalYearLabel: "2026 - Jul 31" });
    expect(submittedPath).toBe("2026 - Jul 31/Submitted/PD.docx");
    expect(classifyItemPath(submittedPath!, "PD.docx")).toMatchObject({
      clientName: undefined,
      fiscalYear: 2026,
      fiscalYearLabel: "2026 - Jul 31",
      docKind: "pd",
      category: "final_pd",
    });

    const draftPath = contextPath("Drafts/plan.docx", { fiscalYearLabel: "2026 - Jul 31" });
    expect(draftPath).toBe("2026 - Jul 31/Drafts/plan.docx");
    expect(classifyItemPath(draftPath!, "plan.docx")).toMatchObject({
      clientName: undefined,
      fiscalYear: 2026,
      fiscalYearLabel: "2026 - Jul 31",
      category: "draft",
    });
  });

  it("preserves a leading stage folder when company context is added to a stage-above-year path", () => {
    const out = contextPath("Drafts/2025 - Mar 31/plan.docx", { companyName: "Halden Foods" });
    // Year above the stage: "Halden Foods/Drafts/2025 - Mar 31" would read "Drafts" as the year and lose both year and stage.
    expect(out).toBe("Halden Foods/2025 - Mar 31/Drafts/plan.docx");
    expect(classifyItemPath(out!, "plan.docx")).toMatchObject({
      clientName: "Halden Foods",
      fiscalYear: 2025,
      fiscalYearLabel: "2025 - Mar 31",
      category: "draft",
    });

    const withYear = contextPath("Drafts/2025 - Mar 31/plan.docx", {
      companyName: "Halden Foods",
      fiscalYearLabel: "2026 - Jul 31",
    });
    expect(withYear).toBe("Halden Foods/2026 - Jul 31/Drafts/plan.docx");
    expect(contextPath("Drafts/2025 - Mar 31/plan.docx", { fiscalYearLabel: "2026 - Jul 31" })).toBe(
      "2026 - Jul 31/Drafts/plan.docx"
    );
  });

  it("handles trailing slashes, whitespace context, slash-bearing company names, and 1024-char overflow", () => {
    expect(contextPath("Halden Foods/2025/.", { companyName: "Halden Foods" })).toBeNull();
    expect(contextPath("Halden Foods\\2025\\..", { companyName: "Halden Foods" })).toBeNull();
    expect(contextPath("Halden Foods/2025/PD.docx/", { companyName: "Halden Foods" })).toBe(
      "Halden Foods/2025/PD.docx"
    );
    expect(
      contextPath("Halden Foods/2025/PD.docx", { companyName: "   ", fiscalYearLabel: "2026 - Jul 31" })
    ).toBe("Halden Foods/2026 - Jul 31/PD.docx");
    expect(
      contextPath("Halden Foods/2025/PD.docx", { companyName: "Halden Foods / West" })
    ).toBe("Halden Foods - West/2025/PD.docx");
    expect(contextPath("notes.docx", { fiscalYearLabel: "2026 - Jul 31" })).toBe("notes.docx");

    const longName = `${"a".repeat(950)}.docx`;
    expect(sanitizeRelPath(`Halden Foods/${longName}`)).not.toBeNull();
    expect(
      contextPath(`Halden Foods/${longName}`, {
        companyName: "Halden Foods",
        fiscalYearLabel: "Y".repeat(100),
      })
    ).toBeNull();
  });
});

describe("sanitizeRelPath on a path that ends in a folder", () => {
  it("refuses a path ending in . or .. and still drops them in the middle", () => {
    expect(sanitizeRelPath("Halden Foods/2025/report.docx/..")).toBeNull();
    expect(sanitizeRelPath("Halden Foods\\2025\\report.docx\\. ")).toBeNull();
    expect(sanitizeRelPath("..")).toBeNull();
    expect(sanitizeRelPath("Halden Foods/../2025/./report.docx")).toBe("Halden Foods/2025/report.docx");
    expect(sanitizeRelPath("Halden Foods/2025/report.docx/")).toBe("Halden Foods/2025/report.docx");
  });
});

describe("isJunkPath on mixed separators and edge file names", () => {
  it("detects junk on mixed forward and backslash paths and distinguishes normal dotted names", () => {
    for (const junk of [
      "Halden Foods\\2025/Thumbs.db",
      "Halden Foods/2025\\desktop.ini",
      "Halden Foods\\2025/.DS_Store",
      "Halden Foods/2025\\._PD.docx",
      "Halden Foods\\2025\\~$Draft.docx",
      "Halden Foods/.hidden\\2025/notes.docx",
      "Halden Foods\\__MACOSX/2025/PD.docx",
      "~$Temp.docx",
      ".DS_Store",
    ]) {
      expect(isJunkPath(junk), junk).toBe(true);
    }

    for (const ok of [
      "Halden Foods\\2025\\v1.2.final.docx",
      "Halden Foods/2025 - Jul 31/Dr. Smith Notes.docx",
      "Halden Foods\\2025\\notes~draft.docx",
      "Halden Foods/2025/file$1.docx",
    ]) {
      expect(isJunkPath(ok), ok).toBe(false);
    }
  });
});
