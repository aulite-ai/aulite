# Compliance Reports

Aulite generates four PDF reports from its audit log. Each relates to an article of the EU AI Act, in the version amended by Regulation (EU) 2026/1744.

What all of them have in common:

- **A detection is not a violation.** It means that text matched a rule, or that the LLM judge gave it a score. Whether a law was breached is for a person to decide.
- **They are not official forms.** The Commission has published drafts of a template for the fundamental rights impact assessment (16 November 2026) and for serious incident reports (26 September 2025), but no final ones as of 29 December 2026.
- The obligations for high-risk systems listed in Annex III apply from 2 December 2027 (Art. 113).

## Audit Report (Art. 12)

**Endpoint:** `GET /api/reports/audit?from=2026-01-01&to=2026-03-31`

A summary of the log for the period, with the checks of its integrity. Art. 12 requires high-risk AI systems to allow for the automatic recording of events. Contents:

1. Monitoring overview — total requests, flagged, blocked, answers withheld, detection rate
2. Risk distribution — breakdown by risk level
3. Detections by category — with counts and the provision each category relates to, and in how many entries a check was limited (the LLM judge gave no answer or was shown only part of what was sent, or the patterns did not finish). These are not counted as detections, also where they gave the entry its score
4. Detections by related provision
5. Activity timeline — requests and risk scores over time
6. Provider and model usage breakdown
7. Audit trail integrity — the hash chain is verified when the report is generated, and the result is printed
8. External transparency-log anchoring — anchors of the chain head published to Sigstore Rekor, if enabled
9. Rule content provenance — which content pack, in which version and with which digest, evaluated the traffic
10. Evidence holder — the [subscriber certificate](subscriber-certificate.md) the entries were recorded under, checked again for the report

A report that names a subscriber ends with an appendix: the certificate, a statement signed by the deployment, and both signatures, for checking the report without access to the deployment.

Use case: show auditors what was logged, and that the log is intact.

## FRIA Draft (Art. 27)

**Endpoint:** `GET /api/reports/fria?from=2026-01-01&to=2026-03-31`

A draft of a fundamental rights impact assessment. **Not every deployer has to make one.** Art. 27(1) requires it from:

- bodies governed by public law, and private entities providing public services, that deploy a high-risk system listed in Annex III (except critical infrastructure, point 2);
- any deployer of AI for creditworthiness assessment or credit scoring (Annex III, point 5(b));
- any deployer of AI for risk assessment and pricing in life and health insurance (Annex III, point 5(c)).

A private company that uses AI for hiring, for example, is not on this list. It may still need a data protection impact assessment (GDPR Art. 35).

The draft follows the six elements of Art. 27(1)(a) to (f):

- **(a)** Deployer's processes — [ACTION REQUIRED], or filled in from the `description` parameter
- **(b)** Period and frequency — observed figures from the log
- **(c)** Categories of affected persons — [ACTION REQUIRED], with the discrimination categories that were detected
- **(d)** Specific risks of harm — [ACTION REQUIRED], with the detections of the period as input
- **(e)** Human oversight — [ACTION REQUIRED]; Aulite supplies material for oversight, it does not replace it
- **(f)** Measures if risks materialise — [ACTION REQUIRED], with the technical measures Aulite offers

The assessment is made before the first use and updated when one of its elements changes (Art. 27(2)). Its results are notified to the market surveillance authority with the template of the AI Office (Art. 27(3)); this draft is not that template.

## Monitoring Data (Art. 72)

**Endpoint:** `GET /api/reports/monitoring?from=2026-01-01&to=2026-03-31`

Requests, scores, detections, providers and models over time, and the rule content that evaluated them. The provider of a high-risk system runs post-market monitoring (Art. 72); the deployer monitors the system in use and informs the provider (Art. 26(5)). The report gives data to either. It is not the post-market monitoring plan of Art. 72(3).

## Events to Assess as Incidents (Art. 73)

**Endpoint:** `GET /api/reports/incidents?from=2026-01-01&to=2026-03-31`

Lists the requests that were blocked, had their answer withheld or scored 7 or higher, with time, score, action, checks and related provisions. **Such a request is not a serious incident by itself.** A serious incident is one that leads to death or serious harm to health, a serious and irreversible disruption of critical infrastructure, an infringement of obligations protecting fundamental rights, or serious harm to property or the environment (Art. 3(49)).

Who reports a serious incident:

1. **The deployer** immediately informs first the provider, then the importer or distributor and the market surveillance authorities (Art. 26(5)). If the provider cannot be reached, Art. 73 applies to the deployer.
2. **The provider** reports it to the market surveillance authorities of the Member States where it occurred (Art. 73(1)).

| Case | Latest, after becoming aware | Source |
|---|---|---|
| Any serious incident | 15 days | Art. 73(2) |
| Widespread infringement, or disruption of critical infrastructure | 2 days | Art. 73(3) |
| Death of a person | 10 days | Art. 73(4) |

An incomplete initial report may be followed by a complete one (Art. 73(5)).

## Retention

| What | How long | Source |
|---|---|---|
| Automatically generated logs | At least 6 months | Arts. 19 and 26(6) |
| Technical documentation | 10 years, kept by the provider | Art. 18 |

Aulite does not delete entries on its own. Personal data in the log is subject to the GDPR, including its limits on storage.
