/**
 * Extracts structured CRA T661 cover & Section A fields without AI:
 * - Name of Claimant (legal entity name, often distinct from DBA/filename)
 * - Project number (e.g. "Project: 01" -> "1")
 * - Taxation Year Ending (yyyy-mm-dd)
 * - Line 200 Project title (clean human-spaced title, skipping the 60-char digit ruler)
 *
 * Pure and framework-free so extraction (convex/ingestionSync.ts), Brain PII
 * scrubbing (convex/lib/importBrainCopy.ts), and Import preview formatting
 * (src/lib/components/import/aiReadFormat.ts) share one exact parser.
 */

export type ExtractedSectionA = {
  claimantName?: string;
  projectNumber?: string;
  taxationYearEnd?: string;
  projectTitle?: string;
};

const MAX_HEADER_WINDOW = 6_000;
const MAX_CLAIMANT_LENGTH = 160;
const MAX_TITLE_LENGTH = 180;

const CLAIMANT_LINE = /^(?:010\s+)?name\s+of\s+claimant\s*[:\-\u2013\u2014]?\s*(.*)$/i;
const PROJECT_NUM_LINE = /^project(?:\s*(?:no\.?|number|#))?\s*[:\-\u2013\u2014]\s*(\d{1,2})([A-Za-z])?\b/i;
const TAX_YEAR_END_LINE = /^tax(?:ation)?\s+year\s+end(?:ing)?\s*[:\-\u2013\u2014]?\s*(\d{4})-(\d{2})-(\d{2})\b/i;
const LINE_200_MARKER = /^(?:line\s+)?200\b/i;
const LINE_200_PROMPT = /project\s+title\b/i;
const DIGIT_RULER = /^(?:1234567890){2,}\d*$/;
const NEXT_SECTION_A_FIELD = /^(?:(?:line\s+)?20[2468]\b|210\b|218\b|project\s+start\s+date\b|section\s+b\b)/i;
const PLACEHOLDER_VALUE = /^(?:n\/?a|none|tbd|insert\b|\[.*\])$/i;
const CLAIMANT_LABEL_EXCLUDE =
  /^(?:project(?:\s+(?:title|number|no\.?|code|start|completion|claim|information))?\b|tax(?:ation)?\s+year\b|business\s+number\b|\(?bn\)?(?:\b|$)|name\s+of\b|corporation(?:\s+name)?\b|legal\s+name\b|field\s+of\s+science\b|section\s+[a-d]\b|part\s+[1-9]\b|(?:line\s+)?(?:010|015|020|050|100|200|202|204|206|208|210|218|242|244|246)\b)/i;

function normalizeLine(value: string): string {
  return value.replace(/\u00a0/g, " ").replace(/[ \t]+/g, " ").trim();
}

function isCalendarDate(year: number, month: number, day: number): boolean {
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

/**
 * Extracts CRA T661 cover/Section A header fields from plain extracted PD text.
 * Stops scanning once Section B begins so narrative prose never triggers matches.
 */
export function extractSectionA(text: string): ExtractedSectionA {
  if (!text) return {};
  const normalized = text.slice(0, MAX_HEADER_WINDOW).replace(/\r\n?/g, "\n");
  const rawLines = normalized.split("\n");
  const lines: string[] = [];
  for (const raw of rawLines) {
    const clean = normalizeLine(raw);
    if (!clean) continue;
    if (/^section\s+b\b|^242\b/i.test(clean)) break;
    lines.push(clean);
  }

  const out: ExtractedSectionA = {};

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;

    if (!out.claimantName) {
      const m = CLAIMANT_LINE.exec(line);
      if (m) {
        let candidate = m[1]?.trim() ?? "";
        if (!candidate && i + 1 < lines.length) {
          const next = lines[i + 1]!;
          if (!CLAIMANT_LABEL_EXCLUDE.test(next) && !DIGIT_RULER.test(next)) {
            candidate = next;
          }
        }
        // Strip trailing inline "Project: 01" or "Business number (BN): ..." when a PDF joins header fields onto one line.
        candidate = candidate
          .replace(
            /\s+(?:project(?:\s*(?:no\.?|number|#))?|tax(?:ation)?\s+year\s+end(?:ing)?|business\s+number(?:\s*\(bn\))?)\s*[:\-\u2013\u2014].*$/i,
            ""
          )
          .trim();
        if (
          candidate.length >= 2 &&
          candidate.length <= MAX_CLAIMANT_LENGTH &&
          !PLACEHOLDER_VALUE.test(candidate) &&
          !CLAIMANT_LABEL_EXCLUDE.test(candidate) &&
          !DIGIT_RULER.test(candidate) &&
          !/^\[redacted/i.test(candidate)
        ) {
          out.claimantName = candidate;
        }
        continue;
      }
    }

    if (!out.projectNumber) {
      const m = PROJECT_NUM_LINE.exec(line);
      if (m) {
        const num = Number.parseInt(m[1]!, 10);
        if (num >= 1 && num <= 99) {
          out.projectNumber = `${num}${m[2] ?? ""}`;
        }
      }
    }

    if (!out.taxationYearEnd) {
      const m = TAX_YEAR_END_LINE.exec(line);
      if (m) {
        const [, year, month, day] = m;
        if (isCalendarDate(Number(year), Number(month), Number(day))) {
          out.taxationYearEnd = `${year}-${month}-${day}`;
        }
      }
    }

    if (!out.projectTitle && (LINE_200_MARKER.test(line) || LINE_200_PROMPT.test(line))) {
      // Check inline title on the same line after "Project title (...)".
      const inlineAfterPrompt = line
        .replace(/^(?:line\s+)?200\b\s*/i, "")
        .replace(/^project\s+title\s*(?:\([^)]*\)\s*)*[:\-\u2013\u2014]?\s*/i, "")
        .trim();
      if (
        inlineAfterPrompt &&
        !DIGIT_RULER.test(inlineAfterPrompt) &&
        !NEXT_SECTION_A_FIELD.test(inlineAfterPrompt) &&
        !LINE_200_PROMPT.test(inlineAfterPrompt) &&
        inlineAfterPrompt.length >= 4 &&
        inlineAfterPrompt.length <= MAX_TITLE_LENGTH
      ) {
        out.projectTitle = inlineAfterPrompt;
        continue;
      }
      // Mammoth puts "200", "Project title (...)", "1234567890...", then the title on separate lines.
      for (let look = 1; look <= 4 && i + look < lines.length; look += 1) {
        const candidate = lines[i + look]!;
        if (NEXT_SECTION_A_FIELD.test(candidate)) break;
        if (LINE_200_PROMPT.test(candidate) || DIGIT_RULER.test(candidate)) continue;
        if (
          candidate.length >= 4 &&
          candidate.length <= MAX_TITLE_LENGTH &&
          !PLACEHOLDER_VALUE.test(candidate)
        ) {
          out.projectTitle = candidate;
          break;
        }
      }
    }
  }

  return out;
}
