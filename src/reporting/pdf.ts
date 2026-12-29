import PDFDocument from "pdfkit";

const COLORS = {
  primary: "#1a1a2e" as const,
  accent: "#0066cc" as const,
  danger: "#cc0000" as const,
  warning: "#cc8800" as const,
  success: "#008844" as const,
  muted: "#666666" as const,
};

const LEFT = 50;
const RIGHT = 545;
const WIDTH = RIGHT - LEFT;
/** Text stops here, above the footer: A4 is 842 high and the footer starts at 780. */
const BOTTOM_MARGIN = 72;

export function createDoc(): PDFKit.PDFDocument {
  return new PDFDocument({
    size: "A4",
    margins: { top: 50, bottom: BOTTOM_MARGIN, left: LEFT, right: 50 },
    // Pages are kept until the end, so that footer() can go back to each one
    // once the number of pages is known.
    bufferPages: true,
    info: {
      Title: "Aulite Compliance Report",
      Author: "Aulite — EU AI Act Compliance Proxy",
    },
  });
}

export function header(doc: PDFKit.PDFDocument, title: string, subtitle: string): void {
  doc
    .fontSize(22)
    .fillColor(COLORS.primary)
    .text(title, LEFT, doc.y, { width: WIDTH, align: "left" });

  doc
    .fontSize(10)
    .fillColor(COLORS.muted)
    .text(subtitle, LEFT, doc.y, { width: WIDTH })
    .moveDown(0.5);

  const y = doc.y;
  doc.moveTo(LEFT, y).lineTo(RIGHT, y).strokeColor(COLORS.accent).lineWidth(2).stroke();
  doc.moveDown(1);
  doc.x = LEFT;
}

/** Height left on the page for text. */
function room(doc: PDFKit.PDFDocument): number {
  return doc.page.height - doc.page.margins.bottom - doc.y;
}

export function sectionTitle(doc: PDFKit.PDFDocument, text: string): void {
  // A title is not left at the foot of a page without the text it belongs to.
  if (room(doc) < 80) doc.addPage();
  doc
    .moveDown(0.5)
    .fontSize(14)
    .fillColor(COLORS.primary)
    .text(text, LEFT, doc.y, { width: WIDTH })
    .moveDown(0.3);
  doc.x = LEFT;
}

export function paragraph(doc: PDFKit.PDFDocument, text: string): void {
  doc
    .fontSize(10)
    .fillColor("#333333")
    .text(text, LEFT, doc.y, { width: WIDTH, lineGap: 3 })
    .moveDown(0.3);
  doc.x = LEFT;
}

export function keyValue(doc: PDFKit.PDFDocument, key: string, value: string | number): void {
  doc
    .fontSize(10)
    .fillColor(COLORS.muted)
    .text(`${key}: `, LEFT, doc.y, { continued: true })
    .fillColor(COLORS.primary)
    .text(String(value));
  doc.x = LEFT;
}

export function riskBadge(doc: PDFKit.PDFDocument, score: number, label: string): void {
  const color = score >= 9 ? COLORS.danger : score >= 7 ? COLORS.warning : score >= 4 ? "#cc6600" : COLORS.success;
  doc
    .fontSize(10)
    .fillColor(color)
    .text(`[${score}/10] ${label}`, LEFT, doc.y, { width: WIDTH });
  doc.x = LEFT;
}

/** Longest text printed in a table cell. Longer text is cut and marked. */
const MAX_CELL = 240;
const MIN_ROW = 18;
const CELL_GAP = 6;
/** A table up to this height is moved to the next page rather than split. */
const KEEP_TOGETHER = 220;

/** Rows are as high as their longest cell, so that nothing is cut short or printed over the next row. */
export function table(doc: PDFKit.PDFDocument, headers: string[], rows: string[][], colWidths: number[]): void {
  doc.fontSize(9);
  const cut = (text: string) => (text.length > MAX_CELL ? `${text.slice(0, MAX_CELL - 3)}...` : text);
  const heightOf = (cells: string[]) =>
    Math.max(MIN_ROW, ...cells.map((cell, i) => doc.heightOfString(cell, { width: colWidths[i] - CELL_GAP }) + 7));
  const print = (cells: string[], y: number) => {
    let x = LEFT;
    for (let i = 0; i < cells.length; i++) {
      doc.text(cells[i], x, y, { width: colWidths[i] - CELL_GAP, align: "left" });
      x += colWidths[i];
    }
  };
  const printHeader = (y: number): number => {
    doc.fontSize(9).fillColor(COLORS.primary);
    print(headers, y);
    const below = y + heightOf(headers);
    doc.moveTo(LEFT, below - 4).lineTo(RIGHT, below - 4).strokeColor("#dddddd").lineWidth(0.5).stroke();
    doc.fontSize(9).fillColor("#333333");
    return below;
  };

  const cells = rows.map((row) => row.map(cut));
  const heights = cells.map(heightOf);
  const total = heights.reduce((sum, h) => sum + h, heightOf(headers));

  // A long table starts here if there is room for its header and two rows, and
  // repeats the header on each page.
  const needed = total <= KEEP_TOGETHER ? total : heightOf(headers) + (heights[0] ?? 0) + (heights[1] ?? 0);
  if (needed > room(doc)) doc.addPage();

  let y = printHeader(doc.y);
  cells.forEach((row, i) => {
    if (y + heights[i] > doc.page.height - doc.page.margins.bottom) {
      doc.addPage();
      y = printHeader(doc.y);
    }
    print(row, y);
    y += heights[i];
  });

  doc.x = LEFT;
  doc.y = y + 5;
}

export function footer(doc: PDFKit.PDFDocument, text: string): void {
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    // The footer sits inside the bottom margin, where PDFKit would start a new
    // page for any text. The margin is lifted while the footer is written.
    const bottomMargin = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    doc
      .fontSize(8)
      .fillColor(COLORS.muted)
      .text(text, LEFT, 780, { align: "center", width: WIDTH });
    doc.text(`Page ${i - range.start + 1} of ${range.count}`, LEFT, 790, { align: "center", width: WIDTH });
    doc.page.margins.bottom = bottomMargin;
  }
}
