import { inflateSync } from "node:zlib";

/**
 * The text of a PDF written by PDFKit with its standard fonts: every text
 * operator of every page, in the order it was written, separated by spaces.
 */
export function pdfText(pdf: Buffer): string {
  const source = pdf.toString("latin1"); // one character per byte
  const parts: string[] = [];
  for (const stream of source.matchAll(/<<([^<>]*\/FlateDecode[^<>]*)>>\s*stream\r?\n/g)) {
    // By its length: the last byte of the data can be a line break itself.
    const start = stream.index + stream[0].length;
    const length = Number(/\/Length (\d+)/.exec(stream[1])?.[1]);
    let content: string;
    try {
      content = inflateSync(pdf.subarray(start, start + length)).toString("latin1");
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
