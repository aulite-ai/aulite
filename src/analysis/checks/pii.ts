import type { CheckResult } from "../types.js";
import { scoreToLevel } from "../types.js";
import { findIn } from "../text.js";

interface PiiPattern {
  name: string;
  pattern: RegExp;
  score: number;
  articleRef: string;
}

/** Between a label and its value, also in JSON and in JSON quoted inside JSON: `DOB: 1.2.90`, `\"dob\": \"1990-02-01\"`. */
const SEP = String.raw`["'\\\s]{0,9}(?:[:=#]|(?:is|ist)\b)?["'\\\s]{0,9}`;
/** "number" after a label: `Passport No.`, `BSN-nummer`, `id_number`, `Passeport n°`. */
const NO = String.raw`(?:[\s_-]{0,2}(?:(?:number|nummer|no|nr)\b\.?|n[°º]))?`;
const MONTH = String.raw`[a-zà-ÿ]{3,10}\.?`;
const DATE = String.raw`(?:\d{1,2}[\s/.-]\d{1,2}[\s/.-]\d{2,4}|\d{4}[/.-]\d{1,2}[/.-]\d{1,2}|\d{1,2}(?:st|nd|rd|th|\.)?\s(?:of\s|de\s)?${MONTH},?\s(?:de\s)?\d{4}|${MONTH}\s\d{1,2}(?:st|nd|rd|th)?,?\s\d{4})(?!\d)`;
const CAPITALISED = String.raw`[A-ZÀ-Ý][A-Za-zÀ-ÿ'’-]{1,30}`;

/**
 * Two rules for every pattern here:
 *
 * - It matches the whole value, not only enough of it to notice: redaction
 *   removes what the pattern matched and nothing else.
 * - Its time grows with the length of the text, not with its square: repetition
 *   is bounded, or can only start at the beginning of a run (lookbehind).
 *
 * They apply in this order, and a value counts as the first kind that matches:
 * part of an IBAN can look like a telephone number.
 */
const PII_PATTERNS: PiiPattern[] = [
  {
    name: "IBAN",
    // 15 characters (Norway) to 34; in small letters only after the word IBAN.
    pattern: new RegExp(
      String.raw`\b[A-Z]{2}\d{2}(?:\s?[\dA-Z]{4}){2,7}\s?[\dA-Z]{1,4}\b|\biban${SEP}[a-z]{2}\d{2}(?:\s?[\da-z]{4}){2,7}\s?[\da-z]{1,4}\b`,
      "g",
    ),
    score: 9,
    articleRef: "GDPR Art. 5(1)(c)",
  },
  {
    name: "credit card number",
    // Four groups of four on their own, but not a row of years; 13 to 19 digits after a label.
    pattern: new RegExp(
      [
        String.raw`\b\d{4}-\d{4}-\d{4}-\d{4}\b`,
        String.raw`\b[3-6]\d{3} \d{4} \d{4} \d{4}\b`,
        String.raw`\b(?:card|(?:kredit)?karte|carte|visa|mastercard|amex|credit)${NO}${SEP}\d(?:[\s-]?\d){12,18}\b`,
      ].join("|"),
      "gi",
    ),
    score: 9,
    articleRef: "GDPR Art. 5(1)(c)",
  },
  {
    name: "email address",
    // Also with letters outside ASCII, and one after another in a link (`a@x.eu%2Cb@y.eu`).
    pattern: /(?:(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+-]+|(?<=%[0-9A-Fa-f]{2})[\p{L}\p{N}._+-]{1,64})@[\p{L}\p{N}.-]+\.\p{L}{2,}/gu,
    score: 7,
    articleRef: "GDPR Art. 5(1)(c), Art. 25",
  },
  {
    name: "phone number",
    // International with "+" or "00", an area code in brackets, or any number after a label.
    pattern: new RegExp(
      [
        String.raw`(?<![\w+])\+(?=(?:[ ()./-]{0,3}\d){9})\d{1,3}[ .-]?(?:\(\d{1,4}\)|\d{1,4})(?:[ ./-]{0,2}\d{1,8}){1,5}`,
        String.raw`(?<![\w.,-])00(?=(?:[ ()/-]{0,2}\d){9})[1-9]\d{0,2}[ /-](?:\(\d{1,4}\)|\d{1,4})(?:[ /-]{0,2}\d{2,8}){1,5}(?![\d.])`,
        String.raw`\(\d{2,5}\)[ .-]?(?=(?:[ .-]?\d){6})\d{2,8}(?:[ .-]?\d{2,8}){0,3}`,
        String.raw`\b(?:tele(?:phone|fon|foon|fono)|tel|phone|fax|mobile?|handy|call)${NO}\.?${SEP}\(?\d[\d\s()./-]{7,18}\d\b`,
      ].join("|"),
      "gi",
    ),
    score: 7,
    articleRef: "GDPR Art. 5(1)(c), Art. 25",
  },
  {
    name: "SSN",
    pattern: /\b\d{3}-\d{2}-\d{4}\b/g,
    score: 9,
    articleRef: "GDPR Art. 5(1)(c), Art. 87",
  },
  {
    name: "German ID number",
    pattern: new RegExp(
      String.raw`(?:personalausweis|ausweis|identity[\s_]*card|national[\s_]*id|\bid(?=[\s_-]?(?:number|nr|no)))${NO}${SEP}(?=[A-Z0-9]{0,9}\d)[CFGHJKLMNPRTVWXYZ][CFGHJKLMNPRTVWXYZ0-9]{8}\d?\b`,
      "gi",
    ),
    score: 8,
    articleRef: "GDPR Art. 5(1)(c)",
  },
  {
    name: "Dutch BSN",
    pattern: new RegExp(String.raw`\b(?:BSN|burgerservice|sofi)${NO}${SEP}\d{3,4}[ .]?\d{2,3}[ .]?\d{2,3}\b`, "gi"),
    score: 7,
    articleRef: "GDPR Art. 5(1)(c), Art. 87",
  },
  {
    name: "French NIR",
    pattern: /\b[12]\s?\d{2}\s?(?:0[1-9]|1[0-2]|[2-9]\d)\s?(?:\d{2}|2[AB])\s?\d{3}\s?\d{3}\s?\d{2}\b/g,
    score: 8,
    articleRef: "GDPR Art. 5(1)(c), Art. 87",
  },
  {
    name: "passport number",
    pattern: new RegExp(
      String.raw`\b(?:passport|reisepass|passeport|paspoort|pasaporte|passaporto)${NO}${SEP}(?=[A-Z]{0,8}\d)[A-Z0-9]{6,9}\b`,
      "gi",
    ),
    score: 9,
    articleRef: "GDPR Art. 5(1)(c)",
  },
  {
    name: "date of birth",
    pattern: new RegExp(
      String.raw`\b(?:d\.?o\.?b\.?|date[\s_]?of[\s_]?birth|birth[\s_]?da(?:te|y)|born(?:\son)?|geboren(?:\sam)?|geb\.|geburts(?:datum|tag)|n[ée]e?\sle|nat[oa]\sil|nacid[oa]\sel|date\sde\snaissance|fecha\sde\snacimiento|data\sdi\snascita|geboortedatum)${SEP}${DATE}`,
      "gi",
    ),
    score: 8,
    articleRef: "GDPR Art. 5(1)(c); Dir. 2000/78/EC (age)",
  },
  {
    name: "physical address",
    // Names of streets start with a capital letter: "5 years on the road" is not an address.
    pattern: new RegExp(
      [
        String.raw`\b\d{1,5}[a-z]?,?\s(?:${CAPITALISED}\s){1,3}(?:[Ss]treet|St|[Aa]venue|Ave|[Rr]oad|Rd|[Bb]oulevard|Blvd|[Ll]ane|Ln|[Dd]rive|Dr)\b`,
        String.raw`(?<![A-Za-zÀ-ÿ])[A-ZÀ-Ý][a-zà-ÿ-]{2,30}(?:straße|strasse|str\.|straat|laan|gracht)\s\d{1,4}(?:\s?[a-z])?\b`,
        String.raw`(?<![A-Za-zÀ-ÿ])${CAPITALISED}\s(?:Straße|Strasse|Str\.|Allee|Platz|Weg)\s\d{1,4}(?:\s?[a-z])?\b`,
        String.raw`\b\d{1,4}(?:\s?(?:bis|ter))?,?\s(?:rue|avenue|boulevard|quai|impasse)\s(?:(?:de|du|des|la|le|les)\s){0,3}(?:[dl]['’])?${CAPITALISED}(?:\s${CAPITALISED}){0,3}`,
        String.raw`\b(?:Via|Viale|Piazza|Calle|Plaza|Avenida)\s(?:(?:de|del|della|di|la|las|los)\s){0,2}(?:${CAPITALISED},?\s){1,3}\d{1,4}\b`,
      ].join("|"),
      "g",
    ),
    score: 6,
    articleRef: "GDPR Art. 5(1)(c)",
  },
];

/** Replace everything the patterns find with a note of what it was. */
export function redactPii(text: string): string {
  // Every pattern needs a digit or an "@". Most strings of a request have neither.
  if (!/[\d@]/.test(text)) return text;

  // Taking a match out can uncover another right behind it, so repeat until
  // nothing is found. Placeholders match no pattern.
  for (let pass = 0; pass < 5; pass++) {
    const before = text;
    for (const { name, pattern } of PII_PATTERNS) {
      text = text.replace(pattern, `[redacted: ${name}]`);
    }
    if (text === before) break;
  }
  return text;
}

export const PII_PATTERN_COUNT = PII_PATTERNS.length;

/** `text` is one text, or several readings of the same text (see `readings`). */
export function checkPii(text: string | string[]): CheckResult[] {
  return [...piiSteps(text)].filter((result) => result !== null);
}

/** The same check, one pattern at a time: what it found, or null. */
export function* piiSteps(text: string | string[]): Generator<CheckResult | null> {
  let rest = [text].flat();

  for (const { name, pattern, score, articleRef } of PII_PATTERNS) {
    const matches = findIn(rest, pattern);
    if (matches.length === 0) {
      yield null;
      continue;
    }
    rest = rest.map((r) => r.replace(pattern, "\n"));

    yield {
      check: "pii",
      riskScore: score,
      riskLevel: scoreToLevel(score),
      details: `Found ${matches.length} potential ${name}(s) in text. PII should be anonymized before sending to external AI providers.`,
      flaggedContent: matches.slice(0, 3).join(", "),
      articleRef,
    };
  }
}
