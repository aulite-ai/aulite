import { inflateSync } from "node:zlib";

/**
 * The text of a PDF written by PDFKit with its standard fonts: every text
 * operator of every page, in the order it was written, separated by spaces.
 */
export function pdfText(pdf: Buffer): string {
  const source = pdf.toString("latin1");
  const parts: string[] = [];
  for (const stream of source.matchAll(/\/FlateDecode[\s\S]*?stream\r?\n([\s\S]*?)\r?\nendstream/g)) {
    let content: string;
    try {
      content = inflateSync(Buffer.from(stream[1], "latin1")).toString("latin1");
    } catch {
      continue; // an image or a font file, not page content
    }
    for (const shown of content.matchAll(/\[([^\]]*)\]\s*TJ/g)) {
      const hex = [...shown[1].matchAll(/<([0-9a-fA-F]*)>/g)].map((m) => m[1]).join("");
      parts.push(new TextDecoder("windows-1252").decode(Buffer.from(hex, "hex")));
    }
  }
  return parts.join(" ").replace(/\s+/g, " ");
}
