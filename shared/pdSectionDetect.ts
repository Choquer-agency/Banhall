/**
 * Finds the three CRA project-description Sections (Lines 242, 244 and 246)
 * in text extracted from a written PD: a previous-year report on New project
 * (E1 card meta, E3 "What we found") and the PD a review reads (E4).
 *
 * Pure and framework-free. The text comes from the browser parsers, so a PDF
 * page arrives as one run of words (pdf.js joins a page's items with spaces)
 * while Word and text files keep their line breaks. A heading is therefore
 * found by what it says, not only by where it sits on a line:
 *
 * - "Line 242", "Section 244", "Box 246", or the bare number, followed by the
 *   Section's CRA heading or question ("242 Technological uncertainty",
 *   "| 244 | Work performed |" in a table);
 * - "Line 242" (or "Section 242") ending a line or followed by a colon;
 * - the CRA question on its own ("What work did you perform ...");
 * - a bare "242", "242." or "242:" alone on its line.
 *
 * A number in prose ("242 samples were tested", "as Line 242 explains") is not
 * a heading unless nothing better exists for that Section. Sections are read
 * in form order, so each heading is looked for after the one before it.
 */

export type PdSectionKey = "s242" | "s244" | "s246";

export type DetectedPdSection = {
  section: PdSectionKey;
  number: "242" | "244" | "246";
  title: string;
  /** Offset of the heading. */
  start: number;
  /** Offset where the Section's own text starts (after the heading). */
  bodyStart: number;
  /** Offset where the next Section's heading starts, or the text's end. */
  end: number;
  /** 1-based pages, when page offsets were given. */
  pageStart?: number;
  pageEnd?: number;
};

const SECTIONS: ReadonlyArray<{
  section: PdSectionKey;
  number: "242" | "244" | "246";
  title: string;
  heading: string;
  question: string;
}> = [
  {
    section: "s242",
    number: "242",
    title: "Technological uncertainty",
    heading: "(?:scientific\\s+or\\s+)?technological\\s+uncertaint(?:y|ies)",
    question:
      "what\\s+scientific\\s+or\\s+technological\\s+uncertaint(?:y|ies)\\s+did\\s+you\\s+attempt\\s+to\\s+overcome(?:[^\\n?]*\\??)(?:\\s*\\(maximum\\s+\\d+\\s+(?:lines|words)\\))?",
  },
  {
    section: "s244",
    number: "244",
    title: "Work performed",
    heading: "(?:work\\s+performed|work\\s+done)",
    question:
      "what\\s+work\\s+did\\s+you\\s+perform(?:[^\\n?]*\\??)(?:\\s*\\(maximum\\s+\\d+\\s+(?:lines|words)\\))?",
  },
  {
    section: "s246",
    number: "246",
    title: "Technological advancement",
    heading: "(?:scientific\\s+or\\s+)?technological\\s+advancements?",
    question:
      "what\\s+scientific\\s+or\\s+technological\\s+advancements?\\s+did\\s+you\\s+achieve(?:[^\\n?]*\\??)(?:\\s*\\(maximum\\s+\\d+\\s+(?:lines|words)\\))?",
  },
];

/**
 * Case-insensitive heading boundaries after Line 246 where Section C,
 * Part 2 (continued), Section D, Part 3, or "Line 250..399" start.
 */
const SECTION_B_END_HEADING = new RegExp(
  [
    // Inline or line-start "Section C" (e.g. "Part 2 Section C - Project information", "SECTION C")
    String.raw`(?:^|\n)[^\n]{0,80}\bsection\s+c\b`,
    // Line-start headings that close Section B
    String.raw`(?:^|\n)[ \t|*#]*(?:part\s+2\s*[-\u2013\u2014]?\s*project\s+information\s*\(continued\)|part\s+3\b|section\s+d\b|who\s+prepared\s+the\s+responses\s+for\s+section\s+b\b|additional\s+project\s+information\b|key\s+individuals\b)`,
    // Explicit "Line 250..399" at start of a line
    String.raw`(?:^|\n)[ \t|*#]*line\s+(?:2[5-9]\d|3\d\d)\b`,
  ].join("|"),
  "i"
);

/**
 * Case-sensitive boundary for bare CRA line numbers 250-399 alone on a line,
 * followed by table/label punctuation, or followed by a capitalized English
 * prompt word (avoiding false cuts on prose measurements like "250 ms" or
 * "300 MHz").
 */
const SECTION_B_END_CRA_LINE =
  /(?:^|\n)[ \t|*#]*(?:2[5-9]\d|3\d\d)(?:[ \t|*#]*(?=\n|$)|[ \t]*[:.)\-\t|]|[ \t]+[A-Z][a-z]{2,}\b)/;

function findSectionBEndOffset(tail: string): number | null {
  const h = SECTION_B_END_HEADING.exec(tail);
  const c = SECTION_B_END_CRA_LINE.exec(tail);
  if (h && c) return Math.min(h.index, c.index);
  return h?.index ?? c?.index ?? null;
}

/** T661 horizontal character ruler ("12345678901234567890...") and vertical margin counter ("01020304...4950"). */
const T661_RULER_LINE = /^[ \t]*(?:(?:1234567890){2,}\d*|(?:0102030405)\d{20,})[ \t]*$/;

/** `matched` is where the pattern matched; `start` may sit earlier, on its Markdown marks. */
type Candidate = { start: number; matched: number; bodyStart: number; score: number };

/**
 * A heading's start moved back over the Markdown that opens it (`**`, `#`):
 * to the line's start when only marks and spaces come before it, else past
 * the marks just before it.
 */
function withLeadingMarks(text: string, start: number): number {
  let at = start;
  while (at > 0 && (text[at - 1] === "*" || text[at - 1] === "#")) at -= 1;
  const lineStart = text.lastIndexOf("\n", at - 1) + 1;
  return /^[ \t#*]*$/.test(text.slice(lineStart, start)) ? lineStart : at;
}

/**
 * Separators allowed between a number and its heading words, table cells
 * included, and the bold marks and heading signs of Word Markdown
 * (2026-10-26).
 */
const SEP = "[\\s:.)\\]\\-|*#]*";

function candidatesFor(text: string, spec: (typeof SECTIONS)[number]): Candidate[] {
  const out: Candidate[] = [];
  const push = (re: RegExp, score: number, bodyAtEnd = true) => {
    for (const match of text.matchAll(re)) {
      const matched = match.index ?? 0;
      const start = withLeadingMarks(text, matched);
      out.push({
        start,
        matched,
        bodyStart: bodyAtEnd ? matched + match[0].length : start,
        score,
      });
    }
  };
  const n = spec.number;
  // Number (with or without "Line") then the heading or the question.
  push(
    new RegExp(
      `(?:\\b(?:line|section|box)\\s*)?\\b${n}\\b${SEP}(?:${spec.question}\\s*\\??|${spec.heading})${SEP}`,
      "gi"
    ),
    4
  );
  // "Line 242" closing its line or followed by a colon.
  push(new RegExp(`\\b(?:line|section|box)\\s*${n}\\b[\\s*]*(?::|$)[ \\t*]*`, "gim"), 3);
  // The question on its own.
  push(new RegExp(`${spec.question}\\s*\\??`, "gi"), 3);
  // A bare number alone on its line.
  push(new RegExp(`^[ \\t|#*]*${n}[ \\t*]*[.:)]?[ \\t|*]*$`, "gm"), 2);
  // "Line 242" anywhere: a heading only when nothing better exists.
  push(new RegExp(`\\b(?:line|section|box)\\s*${n}\\b${SEP}`, "gi"), 1);
  return out;
}

/** Page (1-based) that holds `offset`, from each page's start offset. */
export function pageForOffset(offset: number, pageOffsets: readonly number[]): number {
  let page = 1;
  for (let index = 0; index < pageOffsets.length; index += 1) {
    if (pageOffsets[index] <= offset) page = index + 1;
    else break;
  }
  return page;
}

/** "Page 2" or "Pages 4 to 9". */
export function pageRangeLabel(pageStart: number, pageEnd: number): string {
  return pageStart === pageEnd ? `Page ${pageStart}` : `Pages ${pageStart} to ${pageEnd}`;
}

export function detectPdSections(
  text: string,
  pageOffsets?: readonly number[]
): DetectedPdSection[] {
  const found: Array<Omit<DetectedPdSection, "end">> = [];
  let floor = 0;
  for (const spec of SECTIONS) {
    // The match itself must come after the section before; its marks may
    // have been read into that section's heading, so its start never moves
    // back past the floor (review, 2026-10-26).
    const candidates = candidatesFor(text, spec)
      .filter((c) => c.matched >= floor)
      .map((c) => ({ ...c, start: Math.max(c.start, floor) }));
    if (candidates.length === 0) continue;
    const best = Math.max(...candidates.map((c) => c.score));
    const pick = candidates
      .filter((c) => c.score === best)
      .sort((a, b) => a.start - b.start)[0];
    found.push({
      section: spec.section,
      number: spec.number,
      title: spec.title,
      start: pick.start,
      bodyStart: Math.min(pick.bodyStart, text.length),
    });
    floor = pick.bodyStart;
  }
  return found.map((section, index) => {
    let end = found[index + 1]?.start ?? text.length;
    if (index === found.length - 1) {
      const tail = text.slice(section.bodyStart);
      const afterB = findSectionBEndOffset(tail);
      if (afterB !== null) {
        end = Math.min(end, section.bodyStart + afterB);
      }
    }
    const withEnd: DetectedPdSection = { ...section, end };
    if (pageOffsets && pageOffsets.length > 0) {
      withEnd.pageStart = pageForOffset(section.start, pageOffsets);
      withEnd.pageEnd = pageForOffset(Math.max(section.start, end - 1), pageOffsets);
    }
    return withEnd;
  });
}

/** Strips CRA T661 character rulers ("1234567890...") and vertical line-number columns ("01020304..."). */
export function stripT661FormRulers(text: string): string {
  return text
    .split(/\r\n|\r|\n/)
    .filter((line) => !T661_RULER_LINE.test(line))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Extracts clean CRA Section B narrative prose (Lines 242, 244, 246) for Brain
 * copies, stripping Section A cover boilerplate, form rulers, and Section C
 * personnel/contractor tables. Returns null when fewer than two Section B
 * sections are found (so non-standard PDs fall back to full scrubbed text).
 */
export function extractSectionBForBrain(
  text: string,
  options: { projectTitle?: string; scienceCode?: string } = {}
): string | null {
  const sections = detectPdSections(text);
  if (sections.length < 2) return null;
  const parts: string[] = [];
  const headerLines: string[] = [];
  if (options.projectTitle?.trim()) headerLines.push(`Project title: ${options.projectTitle.trim()}`);
  if (options.scienceCode?.trim()) headerLines.push(`Field of science or technology code: ${options.scienceCode.trim()}`);
  if (headerLines.length > 0) parts.push(headerLines.join("\n"));

  let nonEmptySections = 0;
  for (const section of sections) {
    const body = stripT661FormRulers(detectedSectionText(text, section));
    if (!body) continue;
    nonEmptySections += 1;
    parts.push(`Line ${section.number} - ${section.title}\n\n${body}`);
  }
  return nonEmptySections >= 2 ? parts.join("\n\n") : null;
}

/** The Section's own text, without its heading. */
export function detectedSectionText(text: string, section: DetectedPdSection): string {
  return text.slice(section.bodyStart, section.end).trim();
}

/** "3 sections found", "1 section found", or null when none was found. */
export function sectionsFoundLabel(count: number): string | null {
  if (count === 0) return null;
  return `${count} section${count === 1 ? "" : "s"} found`;
}
