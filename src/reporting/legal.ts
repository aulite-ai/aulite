/**
 * What the reports state about the law, in one place.
 *
 * Checked against the consolidated text of Regulation (EU) 2024/1689 of
 * 27 July 2026, which includes the amendments of Regulation (EU) 2026/1744.
 * Change a sentence here only with the text of the Regulation at hand.
 */

export const REGULATION = "Regulation (EU) 2024/1689, as amended by Regulation (EU) 2026/1744";

/** Printed wherever a report counts or lists what the rules matched. */
export const DETECTION_NOTE =
  "A detection means that the text of a request or a response matched a rule, or that the language-model " +
  "judge gave it a score. It is not a finding that a law was breached: a person has to look at the text " +
  "and its context to decide that. The absence of detections is not proof of compliance either.";

/** Printed with every table of legal references taken from the audit log. */
export const REFERENCE_NOTE =
  "The references are those of the rules that matched, as recorded when each entry was written. They name " +
  "the provision a rule relates to.";

/** Art. 113, third paragraph, point (c); Art. 111(2). */
export const HIGH_RISK_APPLICATION =
  "The requirements and obligations of Chapter III, Sections 1 to 3, apply from 2 December 2027 to high-risk " +
  "AI systems listed in Annex III, and from 2 August 2028 to those covered by Annex I (Art. 113). For systems " +
  "placed on the market or put into service before the applicable date, Art. 111(2) limits them further.";

/** Art. 27(1). */
export const FRIA_WHO = [
  "deployers that are bodies governed by public law, or private entities providing public services, when " +
    "they deploy a high-risk AI system listed in Annex III, except one used as a safety component of " +
    "critical infrastructure (Annex III, point 2)",
  "any deployer of an AI system that evaluates the creditworthiness of natural persons or establishes " +
    "their credit score, except for detecting financial fraud (Annex III, point 5(b))",
  "any deployer of an AI system used for risk assessment and pricing in relation to natural persons in life " +
    "and health insurance (Annex III, point 5(c))",
];

/** Art. 3(49). */
export const SERIOUS_INCIDENT = [
  "the death of a person, or serious harm to a person's health",
  "a serious and irreversible disruption of the management or operation of critical infrastructure",
  "the infringement of obligations under Union law intended to protect fundamental rights",
  "serious harm to property or the environment",
];

/** Art. 26(5) and Art. 73(1). */
export const INCIDENT_WHO = [
  "The deployer of a high-risk AI system that has identified a serious incident immediately informs first " +
    "the provider, and then the importer or distributor and the relevant market surveillance authorities " +
    "(Art. 26(5)). If it cannot reach the provider, Art. 73 applies to the deployer mutatis mutandis.",
  "The provider of the high-risk AI system reports the serious incident to the market surveillance " +
    "authorities of the Member States where it occurred (Art. 73(1)).",
];

/** Art. 73(2) to (5). */
export const INCIDENT_DEADLINES = [
  "Any serious incident: immediately after the provider has established a causal link between the AI system " +
    "and the incident, or the reasonable likelihood of one, and not later than 15 days after the provider or, " +
    "where applicable, the deployer becomes aware of it (Art. 73(2))",
  "A widespread infringement, or a disruption of critical infrastructure: not later than 2 days (Art. 73(3))",
  "The death of a person: not later than 10 days (Art. 73(4))",
  "An initial report that is incomplete may be followed by a complete one (Art. 73(5))",
];

/** Art. 27(5): draft by the AI Office, https://ec.europa.eu/newsroom/dae/redirection/document/135051 */
export const FRIA_TEMPLATE_NOTE =
  "The AI Office published a draft template on 16 November 2026, open for feedback until 15 January 2027. No " +
  "final template was known when this version of Aulite was released.";

/** Art. 73(7): draft guidance and draft reporting template. */
export const INCIDENT_TEMPLATE_NOTE =
  "The Commission published a draft reporting template and draft guidance on serious incidents on 26 September " +
  "2025. No final template was known when this version of Aulite was released.";

/** Arts. 18, 19 and 26(6). */
export const RETENTION =
  "Logs: at least 6 months (Arts. 19 and 26(6)). Technical documentation: 10 years, kept by the provider (Art. 18).";
