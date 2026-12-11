/**
 * The preview's readers for a company file's original (2026-11-04): PDF
 * pages drawn with pdf.js, Word files as HTML (mammoth) with everything but
 * plain formatting taken out, a spreadsheet's first sheet as a table
 * (SheetJS), and emails (.msg, .eml) as sender, recipients, date, subject
 * and body. Each library loads only when a file of its kind is shown.
 */
import { fmtPerson, htmlToText } from "../../../../../shared/emailText";

export type PreviewKind = "pdf" | "word" | "sheet" | "email" | "image" | "text";

/** How the preview shows a file's original, from its name and type. */
export function previewKind(file: { fileName: string; fileType: string; mimeType: string | null }): PreviewKind {
  const name = file.fileName.toLowerCase();
  if (file.fileType === "pdf" || name.endsWith(".pdf")) return "pdf";
  if (file.fileType === "docx" || name.endsWith(".docx")) return "word";
  if (file.fileType === "xlsx" || name.endsWith(".xlsx") || name.endsWith(".xls")) return "sheet";
  if (file.fileType === "msg" || file.fileType === "eml" || name.endsWith(".msg") || name.endsWith(".eml")) return "email";
  if (file.fileType === "image" || file.mimeType?.startsWith("image/")) return "image";
  return "text";
}

// ─── PDF ────────────────────────────────────────────────────────────────────

/** Pages drawn per PDF; the rest are counted. */
export const PDF_PREVIEW_PAGES = 30;
/** The sharpest a page is drawn: a 3x screen draws at 2x, which reads the same and costs half the memory. */
const PDF_MAX_RATIO = 2;
/** How far outside the view a page is drawn ahead of the scroll, and kept once drawn. */
const PDF_NEAR_MARGIN = "800px 0px";

type PdfDoc = Awaited<ReturnType<typeof import("pdfjs-dist")["getDocument"]>["promise"]>;

function pageCanvas(number: number, aspect: number): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.style.width = "100%";
  canvas.style.display = "block";
  canvas.style.aspectRatio = String(aspect);
  canvas.setAttribute("data-pdf-page", String(number));
  canvas.setAttribute("aria-label", `Page ${number}`);
  canvas.setAttribute("role", "img");
  return canvas;
}

/** Frees a canvas's bitmap at once (the browser keeps it until the element is collected otherwise). */
function releaseCanvas(canvas: HTMLCanvasElement) {
  canvas.width = 0;
  canvas.height = 0;
  canvas.removeAttribute("data-pdf-drawn");
}

async function drawPage(pdf: PdfDoc, number: number, canvas: HTMLCanvasElement, width: number, isCurrent: () => boolean) {
  const page = await pdf.getPage(number);
  const base = page.getViewport({ scale: 1 });
  const ratio = Math.min(window.devicePixelRatio || 1, PDF_MAX_RATIO);
  const viewport = page.getViewport({ scale: (width / base.width) * ratio });
  if (!isCurrent()) return false;
  canvas.style.aspectRatio = `${base.width} / ${base.height}`;
  canvas.width = Math.floor(viewport.width);
  canvas.height = Math.floor(viewport.height);
  const context = canvas.getContext("2d");
  if (!context) return false;
  await page.render({ canvasContext: context, viewport }).promise;
  page.cleanup();
  if (!isCurrent()) return false;
  canvas.setAttribute("data-pdf-drawn", "");
  return true;
}

/**
 * The first page's width over its height. When the page cannot be read the
 * document is closed before the error goes on, so its worker never stays
 * behind (2026-12-10).
 */
export async function firstPageAspect(pdf: Pick<PdfDoc, "getPage" | "destroy">): Promise<number> {
  try {
    const first = (await pdf.getPage(1)).getViewport({ scale: 1 });
    return first.width / first.height;
  } catch (error) {
    void pdf.destroy();
    throw error;
  }
}

/**
 * Draws a PDF's pages into `container`, each as wide as the container, and
 * returns how many pages it has. The worker is pdf.js's own build, bundled
 * by Vite, so it always matches the library and needs no copy in static/.
 *
 * Given a `signal` (2026-12-10, the Import file view errored after several
 * files were opened): the first PDF_PREVIEW_PAGES pages get a place at once,
 * but a page is drawn only when it comes near the view, one at a time, and
 * its bitmap is freed again when it scrolls far away. When the signal
 * aborts (the panel closed or moved to another file) drawing stops, every
 * canvas is freed and the document is closed. Without a signal every page
 * is drawn before it returns, as before.
 */
export async function renderPdfPages(
  data: ArrayBuffer,
  container: HTMLElement,
  isCurrent: () => boolean = () => true,
  signal?: AbortSignal
): Promise<{ pageCount: number; drawn: number }> {
  const [pdfjs, worker] = await Promise.all([import("pdfjs-dist"), import("pdfjs-dist/build/pdf.worker.min.mjs?url")]);
  pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
  const pdf = await pdfjs.getDocument({ data, isEvalSupported: false }).promise;
  const width = container.clientWidth || 540;
  const drawn = Math.min(pdf.numPages, PDF_PREVIEW_PAGES);
  const live = () => isCurrent() && !signal?.aborted;

  if (!signal || typeof IntersectionObserver === "undefined") {
    try {
      for (let number = 1; number <= drawn; number++) {
        if (!live()) break;
        const canvas = pageCanvas(number, 1 / Math.SQRT2);
        if (!(await drawPage(pdf, number, canvas, width, live))) break;
        container.append(canvas);
      }
      return { pageCount: pdf.numPages, drawn };
    } finally {
      void pdf.destroy();
    }
  }

  // Lazy: places now, pixels only near the view.
  if (!live()) {
    void pdf.destroy();
    return { pageCount: pdf.numPages, drawn };
  }
  const aspect = await firstPageAspect(pdf);
  const canvases: HTMLCanvasElement[] = [];
  for (let number = 1; number <= drawn; number++) canvases.push(pageCanvas(number, aspect));
  container.append(...canvases);

  const wanted = new Set<number>();
  let drawing = false;
  const pump = async () => {
    if (drawing) return;
    drawing = true;
    try {
      while (live()) {
        const next = [...wanted].sort((a, b) => a - b).find((number) => !canvases[number - 1]!.hasAttribute("data-pdf-drawn"));
        if (next === undefined) break;
        wanted.delete(next);
        try {
          await drawPage(pdf, next, canvases[next - 1]!, width, live);
        } catch {
          // A page that cannot be drawn stays blank; the rest still draw.
        }
      }
    } finally {
      drawing = false;
    }
  };
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const canvas = entry.target as HTMLCanvasElement;
        const number = Number(canvas.dataset.pdfPage);
        if (entry.isIntersecting) wanted.add(number);
        else {
          wanted.delete(number);
          if (canvas.hasAttribute("data-pdf-drawn")) releaseCanvas(canvas);
        }
      }
      void pump();
    },
    { rootMargin: PDF_NEAR_MARGIN }
  );
  for (const canvas of canvases) observer.observe(canvas);
  const close = () => {
    observer.disconnect();
    wanted.clear();
    for (const canvas of canvases) {
      releaseCanvas(canvas);
      canvas.remove();
    }
    void pdf.destroy();
  };
  if (signal.aborted) close();
  else signal.addEventListener("abort", close, { once: true });
  return { pageCount: pdf.numPages, drawn };
}

// ─── Word ───────────────────────────────────────────────────────────────────

const ALLOWED_TAGS = new Set([
  "P", "H1", "H2", "H3", "H4", "H5", "H6", "STRONG", "B", "EM", "I", "U", "S", "SUB", "SUP",
  "UL", "OL", "LI", "TABLE", "THEAD", "TBODY", "TR", "TD", "TH", "BR", "A", "BLOCKQUOTE", "PRE", "CODE",
]);
/** Dropped with everything inside them. */
const DROPPED_TAGS = new Set(["SCRIPT", "STYLE", "IFRAME", "OBJECT", "EMBED", "SVG", "MATH", "TEMPLATE", "NOSCRIPT", "IMG", "LINK", "META", "FORM", "INPUT", "BUTTON", "TEXTAREA", "SELECT"]);
const SAFE_HREF = /^(https?:|mailto:)/i;

/**
 * Keeps only plain formatting: headings, paragraphs, emphasis, lists,
 * tables and links to web or mail addresses. Every other attribute, every
 * image and every script, style or embedded object is taken out; unknown
 * tags keep their text.
 */
export function sanitizeWordHtml(html: string): string {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, "text/html");
  const clean = (node: Element) => {
    for (const child of Array.from(node.children)) {
      if (
        child.tagName === "INPUT" &&
        (child.getAttribute("type") ?? "").toLowerCase() === "checkbox"
      ) {
        const checked = child.hasAttribute("checked");
        child.replaceWith(doc.createTextNode(checked ? "\u2611 " : "\u2610 "));
        continue;
      }
      if (DROPPED_TAGS.has(child.tagName)) {
        child.remove();
        continue;
      }
      clean(child);
      if (!ALLOWED_TAGS.has(child.tagName)) {
        child.replaceWith(...Array.from(child.childNodes));
        continue;
      }
      for (const attribute of Array.from(child.attributes)) {
        const name = attribute.name.toLowerCase();
        const keep =
          (child.tagName === "A" && name === "href" && SAFE_HREF.test(attribute.value.trim())) ||
          ((child.tagName === "TD" || child.tagName === "TH") && (name === "colspan" || name === "rowspan") && /^\d{1,3}$/.test(attribute.value));
        if (!keep) child.removeAttribute(attribute.name);
      }
      if (child.tagName === "A" && child.hasAttribute("href")) {
        child.setAttribute("target", "_blank");
        child.setAttribute("rel", "noopener noreferrer");
      }
    }
  };
  clean(doc.body);
  return doc.body.innerHTML;
}

/** A Word file as safe HTML. Images are never read. */
export async function wordToSafeHtml(data: ArrayBuffer): Promise<string> {
  const mammoth = await import("mammoth");
  const result = await mammoth.convertToHtml(
    { arrayBuffer: data } as Parameters<typeof mammoth.convertToHtml>[0],
    { convertImage: mammoth.images.imgElement(async () => ({ src: "" })) }
  );
  return sanitizeWordHtml(result.value);
}

// ─── Spreadsheets ───────────────────────────────────────────────────────────

export const SHEET_PREVIEW_ROWS = 200;
export const SHEET_PREVIEW_COLUMNS = 26;
/** Larger workbooks show the text the AI reads instead (parsing blocks the page). */
export const SHEET_PREVIEW_MAX_BYTES = 10 * 1024 * 1024;

export type SheetPreview = { sheetName: string; rows: string[][]; moreRows: boolean; moreColumns: boolean };

/** The first sheet's first rows and columns, as text cells. */
export async function firstSheetTable(data: ArrayBuffer): Promise<SheetPreview> {
  const XLSX = await import("xlsx");
  const workbook = XLSX.read(data, { type: "array", sheetRows: SHEET_PREVIEW_ROWS + 1, cellDates: true });
  const sheetName = workbook.SheetNames[0] ?? "";
  const sheet = sheetName ? workbook.Sheets[sheetName] : undefined;
  if (!sheet) return { sheetName, rows: [], moreRows: false, moreColumns: false };
  const raw = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, raw: false, defval: "", blankrows: false });
  const rows = raw.slice(0, SHEET_PREVIEW_ROWS).map((row) =>
    (Array.isArray(row) ? row : []).slice(0, SHEET_PREVIEW_COLUMNS).map((cell) => (cell === null || cell === undefined ? "" : String(cell)))
  );
  const width = Math.max(0, ...rows.map((row) => row.length));
  return {
    sheetName,
    rows: rows.map((row) => [...row, ...Array<string>(width - row.length).fill("")]),
    moreRows: raw.length > SHEET_PREVIEW_ROWS,
    moreColumns: raw.some((row) => Array.isArray(row) && row.length > SHEET_PREVIEW_COLUMNS),
  };
}

// ─── Email ──────────────────────────────────────────────────────────────────

export type EmailPreview = { subject: string; from: string; to: string; date: string; body: string };

function dateLabel(value: string | Date | undefined | null): string {
  if (!value) return "";
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return typeof value === "string" ? value : "";
  return date.toLocaleString("en-US", { month: "long", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
}

/** An Outlook .msg or an .eml file's headers and plain body. */
export async function readEmail(data: ArrayBuffer, fileName: string): Promise<EmailPreview> {
  if (fileName.toLowerCase().endsWith(".msg")) {
    const { default: MsgReader } = await import("@kenjiuno/msgreader");
    const message = new MsgReader(data).getFileData() as {
      subject?: string;
      senderName?: string;
      senderEmail?: string;
      recipients?: { name?: string; email?: string }[];
      body?: string;
      messageDeliveryTime?: string;
      clientSubmitTime?: string;
      creationTime?: string;
    };
    return {
      subject: message.subject ?? "",
      from: fmtPerson(message.senderName, message.senderEmail),
      to: (message.recipients ?? []).map((person) => fmtPerson(person.name, person.email)).filter(Boolean).join(", "),
      date: dateLabel(message.messageDeliveryTime ?? message.clientSubmitTime ?? message.creationTime),
      body: (message.body ?? "").replace(/\r\n/g, "\n").trim(),
    };
  }
  const { default: PostalMime } = await import("postal-mime");
  const email = await PostalMime.parse(data);
  return {
    subject: email.subject ?? "",
    from: fmtPerson(email.from?.name, email.from?.address),
    to: (email.to ?? []).map((person) => fmtPerson(person.name, person.address)).filter(Boolean).join(", "),
    date: dateLabel(email.date),
    body: (email.text && email.text.trim() ? email.text : email.html ? htmlToText(email.html) : "").replace(/\r\n/g, "\n").trim(),
  };
}
