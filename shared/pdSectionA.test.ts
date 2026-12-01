import { describe, expect, it } from "vitest";
import { extractSectionA } from "./pdSectionA";

describe("extractSectionA", () => {
  it("reads Name of Claimant, Project number, Taxation Year Ending, and Line 200 title from mammoth T661 text", () => {
    const sample = [
      "Name of Claimant: Harbor & Reed Consulting Inc.",
      "",
      "Project: 01",
      "",
      "Taxation Year Ending: 2026-07-31",
      "",
      "Section A - Project identification",
      "",
      "200",
      "",
      "Project title (and identification code if applicable) (Maximum 60 characters)",
      "",
      "123456789012345678901234567890123456789012345678901234567890",
      "",
      "Advancing Data Extraction and Multi-GPU Execution",
      "",
      "202",
      "",
      "Project start date",
    ].join("\n");

    expect(extractSectionA(sample)).toEqual({
      claimantName: "Harbor & Reed Consulting Inc.",
      projectNumber: "1",
      taxationYearEnd: "2026-07-31",
      projectTitle: "Advancing Data Extraction and Multi-GPU Execution",
    });
  });

  it("handles next-line claimant values and ignores Section B body", () => {
    const sample = [
      "Name of Claimant:",
      "",
      "Northgate Bio Ltd.",
      "",
      "Section B",
      "Name of Claimant: Fake Body Text",
    ].join("\n");

    expect(extractSectionA(sample)).toEqual({
      claimantName: "Northgate Bio Ltd.",
    });
  });

  it("never captures Business number (BN) or other T661 labels when claimant is blank", () => {
    const sample = [
      "Name of claimant",
      "",
      "Business number (BN)",
      "123456789RC0001",
      "Taxation Year Ending: 2025-12-31",
      "Project: 03",
    ].join("\n");

    expect(extractSectionA(sample)).toEqual({
      projectNumber: "3",
      taxationYearEnd: "2025-12-31",
    });

    expect(extractSectionA("Name of claimant: Business number (BN)")).toEqual({});
  });
});
