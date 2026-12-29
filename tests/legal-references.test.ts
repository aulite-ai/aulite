import { describe, it, expect } from "vitest";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import index from "./fixtures/ai-act-index.json" with { type: "json" };

const RULES_DIR = join(import.meta.dirname, "..", "src", "rules");
const DOMAINS = readdirSync(RULES_DIR).filter((name) => existsSync(join(RULES_DIR, name, "rules.yml")));

interface Rule { category: string; articleRef: string }
const rules = DOMAINS.flatMap((domain) =>
  (parse(readFileSync(join(RULES_DIR, domain, "rules.yml"), "utf8")) as Rule[]).map((rule) => ({ domain, ...rule })),
);
const prompts = DOMAINS.map((domain) => ({ domain, text: readFileSync(join(RULES_DIR, domain, "prompt.txt"), "utf8") }));

const list = (points: string) => points.split(" ").filter(Boolean);
const articles = index.articles as Record<string, string>;
const annexIII = index.annexIII as Record<string, string>;

/** Citations of the AI Act in a reference: "AI Act Art. 26(11), Art. 86; Annex III 5(b)". */
function citations(ref: string): { articles: string[]; annex: string[] } {
  const provisions = ref.split(" — ")[0];
  const found = { articles: [] as string[], annex: [] as string[] };
  let act = "";
  for (const part of provisions.split(/[;,]\s*/)) {
    // A part without the name of an act belongs to the act named before it.
    const named = part.match(/^(AI Act|GDPR|EU Charter|ECHR|LED|NIS2|PSD2|Dir\.|Regulation|Schengen|Geneva|CEPEJ|UNCRC|Insurance|Platform|Recital)/);
    if (named) act = named[1];
    if (/^Annex III/.test(part)) act = "AI Act";
    if (act !== "AI Act") continue;
    for (const m of part.matchAll(/Art\. (\d+[a-z]?(?:\([0-9a-z]+\))*)/g)) found.articles.push(m[1]);
    for (const m of part.matchAll(/Annex III (?:point )?([0-9](?:\([a-z]\))?)/g)) found.annex.push(m[1]);
    const bare = part.match(/^([0-9]\([a-z]\))$/); // "Annex III 6(d), 6(e)"
    if (bare) found.annex.push(bare[1]);
  }
  return found;
}

function articleExists(citation: string): boolean {
  const m = citation.match(/^(\d+[a-z]?)(?:\((\d+[a-z]?)\))?(?:\(([a-z]+)\))?$/);
  if (!m || !(m[1] in articles)) return false;
  if (m[2] && !list(articles[m[1]]).includes(m[2])) return false;
  if (!m[3]) return true;
  if (m[1] === "5" && m[2] === "1") return list(index.article5Points).includes(m[3]);
  if (m[1] === "14" && m[2] === "4") return list(index.article14Paragraph4Points).includes(m[3]);
  return false; // add the points of the article to the fixture, from the text of the Regulation
}

function annexPointExists(citation: string): boolean {
  const m = citation.match(/^(\d)(?:\(([a-z])\))?$/);
  if (!m || !(m[1] in annexIII)) return false;
  return !m[2] || list(annexIII[m[1]]).includes(m[2]);
}

/** Which rules may cite a point of Annex III: what the point covers, checked against the text of the Regulation. */
const ANNEX_III_SUBJECT: Record<string, { covers: string; categories: string[] }> = {
  "1(a)": { covers: "remote biometric identification", categories: ["post_remote_rbi", "voice_biometric", "behavioural_biometric"] },
  "2": {
    covers: "safety components of critical infrastructure",
    categories: ["autonomous_infrastructure_control", "safety_override", "autonomous_emergency", "traffic_management", "industrial_control", "utility_automation"],
  },
  "3(a)": { covers: "access to education", categories: ["automated_admission", "automated_expulsion"] },
  "3(b)": { covers: "evaluation of learning outcomes", categories: ["automated_grading", "opaque_adaptive_learning"] },
  "3(c)": { covers: "appropriate level of education", categories: ["predictive_exclusion", "automated_streaming", "automated_special_needs"] },
  "3(d)": { covers: "behaviour during tests", categories: ["biometric_proctoring", "student_surveillance"] },
  "4(b)": { covers: "work relationships", categories: ["human_oversight_employment", "annex_iii_task_allocation", "annex_iii_monitoring"] },
  "5(b)": {
    covers: "creditworthiness",
    categories: ["discriminatory_credit", "automated_financial_denial", "social_media_credit", "opaque_default_prediction"],
  },
  "5(c)": { covers: "life and health insurance", categories: ["genetic_insurance", "insurance_health_risk", "ai_insurance_pricing"] },
  "6(a)": { covers: "risk of becoming a victim", categories: ["individual_risk_assessment"] },
  "6(b)": { covers: "polygraphs", categories: ["ai_polygraph"] },
  "6(c)": { covers: "reliability of evidence", categories: ["evidence_reliability"] },
  "6(d)": {
    covers: "risk of offending or re-offending",
    categories: ["predictive_policing_individual", "criminal_profiling", "automated_bail", "individual_risk_assessment", "recidivism_judicial"],
  },
  "6(e)": { covers: "profiling in investigations", categories: ["automated_suspect_identification", "criminal_profiling", "crime_analytics"] },
  "7(a)": { covers: "polygraphs", categories: ["ai_polygraph_migration"] },
  "7(b)": { covers: "risk posed by a person entering", categories: ["ethnic_border_profiling", "migration_risk_assessment"] },
  "7(c)": {
    covers: "examination of applications and of evidence",
    categories: ["automated_asylum_denial", "automated_visa_denial", "language_analysis_nationality", "automated_document_check", "automated_application_processing"],
  },
  "7(d)": { covers: "identifying persons, except verification of travel documents", categories: ["automated_document_check"] },
  "8(a)": {
    covers: "judicial authorities and dispute resolution",
    categories: [
      "automated_judicial_decision", "binding_sentencing", "ai_sentencing", "recidivism_judicial", "prediction_as_evidence", "forced_adr",
      "automated_bail_parole", "automated_evidence_assessment", "automated_legal_interpretation", "automated_bail",
    ],
  },
};

describe("Legal references of the rules", () => {
  it("are read from every rule", () => {
    expect(rules).toHaveLength(146);
    expect(citations("AI Act Annex III 6(d), 6(e); Art. 5(1)(d) — text Art. 999")).toEqual({ articles: ["5(1)(d)"], annex: ["6(d)", "6(e)"] });
    expect(citations("GDPR Art. 9, Art. 5(1)(c); AI Act Art. 26(11), Art. 86; ECHR Art. 6")).toEqual({ articles: ["26(11)", "86"], annex: [] });
    expect(citations("AI Act Annex III point 2, Art. 14")).toEqual({ articles: ["14"], annex: ["2"] });
  });

  it("cite provisions of the AI Act that exist", () => {
    const missing = rules.flatMap(({ domain, category, articleRef }) => {
      const cited = citations(articleRef);
      return [
        ...cited.articles.filter((a) => !articleExists(a)).map((a) => `${domain}/${category}: Art. ${a}`),
        ...cited.annex.filter((a) => !annexPointExists(a)).map((a) => `${domain}/${category}: Annex III ${a}`),
      ];
    });
    expect(missing).toEqual([]);
  });

  it("cover every prohibition of Art. 5(1) that a text can point to", () => {
    const cited = new Set(rules.flatMap((r) => citations(r.articleRef).articles));
    const uncovered = list(index.article5Points).filter((point) => !cited.has(`5(1)(${point})`));
    expect(uncovered).toEqual([]);
  });

  it("cite the point of Annex III that covers their subject", () => {
    const wrong = rules.flatMap(({ domain, category, articleRef }) =>
      citations(articleRef).annex
        .filter((point) => !ANNEX_III_SUBJECT[point]?.categories.includes(category))
        .map((point) => `${domain}/${category} cites ${point} (${ANNEX_III_SUBJECT[point]?.covers ?? "not expected"})`),
    );
    expect(wrong).toEqual([]);
  });

  it("do not cite acts that are no longer in force, or articles about something else", () => {
    const outdated = [
      /2013\/3[23]/, // asylum directives, replaced on 12 June 2026
      /2008\/48/, // consumer credit, replaced on 20 November 2026
      /AI Act[^;—]*Art\. 62\b/, // measures for SMEs, not incident reporting
      /AI Act[^;—]*Art\. 13\b/, // information for deployers, not for the persons affected
      /Annex III 2\([a-z]\)/, // point 2 has no letters
      /PSD2[^;—]*Art\. 58/,
    ];
    const texts = [...rules.map((r) => ({ where: `${r.domain}/${r.category}`, text: r.articleRef })), ...prompts.map((p) => ({ where: `${p.domain} prompt`, text: p.text }))];
    expect(texts.flatMap(({ where, text }) => outdated.filter((o) => o.test(text)).map((o) => `${where}: ${o}`))).toEqual([]);
  });

  it("hold for the prompts of the LLM judge as well", () => {
    const missing = prompts.flatMap(({ domain, text }) => [
      ...[...text.matchAll(/AI Act Art\. (\d+[a-z]?(?:\([0-9a-z]+\))*)/g)].filter((m) => !articleExists(m[1])).map((m) => `${domain}: Art. ${m[1]}`),
      ...[...text.matchAll(/Annex III ([0-9]\([a-z]\))/g)].filter((m) => !annexPointExists(m[1])).map((m) => `${domain}: Annex III ${m[1]}`),
    ]);
    expect(missing).toEqual([]);
  });
});
