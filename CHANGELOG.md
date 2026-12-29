# Changelog

Notable changes to Aulite, newest first. Version numbers and codenames are explained in [RELEASING.md](RELEASING.md).

## Unreleased

## 0.6.0 "Brief" — 2026-12-29

### Added
- **Subscriber certificate.** A certificate issued and signed by Aulite ties an organisation to the signing key of one deployment. Every audit entry records it under the entry hash, and the Art. 12 audit report carries a statement signed by the deployment: a reader can check, without access to the deployment, that the report comes from the deployment Aulite certified for that organisation. A certificate copied elsewhere is not accepted. It unlocks nothing: without one, every feature works the same. See [docs/subscriber-certificate.md](docs/subscriber-certificate.md).
- `aulite certificate show | request | issue`, the `subscriber.certificate` setting and `AULITE_CERTIFICATE`.
- **The Art. 12 audit report verifies the audit chain when it is generated**, compares it with every anchor made of it, and prints both results. Before, the report described the chain without checking it and did not show a chain that no longer matched its anchors. A report names a subscriber only when both checks pass, and states how far anchors made with the deployment's own key and proven in the transparency log cover the chain.
- `GET /health` returns `subscriberCertificate` (the status only).
- `AULITE_DATA_DIR`: one directory for the audit database and the deployment's signing key. The container image sets it to `/app/data` and has the `aulite` command on its path (`docker exec aulite aulite verify`).
- `analysis.llmJudge.failClosed`: when on, a triggered judge that gives no verdict (unreachable, timed out, or an unreadable reply) is scored at the `block` threshold. Off by default.

### Security
- The `from` and `to` parameters of `/api/stats` and `/api/reports/*` accept a date, optionally with a time; anything else is ignored and the default period is used. They were copied into the download file name as given.
- **Anchor verification no longer skips or trusts what it should not.** `aulite verify` and the reports now check signed checkpoints that never reached the transparency log (a record could be hidden from the check by marking it as failed), and reject a log entry made with another key than the anchor it is stored with.
- **The entry hash now covers `domains`, `client_id`, `metadata` and the subscriber record.** The first three columns of an audit entry could be edited without breaking the chain. New entries store the format of their hash in a `hash_version` column, and the version is part of the hash, so an entry cannot be moved back to the older format. Entries written by earlier versions keep their hash and still verify; those columns of theirs stay uncovered.
- **The LLM judge has a time limit of 15 s.** The request to the judge had none, and the proxy waits for the judge before forwarding, so a hanging judge held the request open.
- Text sent to the judge is cut without splitting a character in two, and an error the judged text can cause at the judge API (HTTP 400, 413, 422) counts as an unreadable verdict, not as an outage.

### Changed
- A judge that gives no answer (unreachable, an error reply, a timeout) is recorded in the audit entry as an `llm-judge-unavailable` check with score 0. Before, it left a line in the server log only.
- Startup warns when the LLM judge is enabled without an Anthropic provider.
- `GET /verify` and `aulite verify` report an entry in a hash format they do not know as broken. This is what an older engine will report for a log written by a newer one.

### Fixed
- **The Docker image kept the audit log outside its volume.** It wrote the database to `/app/aulite-audit.db`, while every instruction mounts a volume at `/app/data`: replacing the container, as an upgrade does, deleted the audit log. The image now keeps the database and the deployment's signing key in `/app/data` and declares it a volume. **Before replacing a container made from an older image, copy the log out of it:** see [Upgrading](docs/self-hosting.md#upgrading).
- The server reads `AULITE_DATABASE`. Before, only `aulite verify` and `aulite anchor` did, and could check another database than the one the server wrote.
- **Report footers.** The footer and page number were printed on the last page only, the number read "Page 2 of 1", and every audit, FRIA and monitoring report ended with an extra blank page. Each page now carries the footer and its number.

## 0.5.2 "Annals" — 2026-12-29

### Security
- **0.5.1 ignored some judge scores that 0.5.0 counted.** The validation added in 0.5.1 discarded a score written as a string (`"8"`) and a score that overflowed to infinity. A request that only the judge had scored for blocking was passed. Scores written as plain decimal strings are read again, and anything above the scale counts as 10. Affects 0.5.1 with the LLM judge enabled.
- **A judge reply that cannot be read as a verdict is no longer counted as clean.** When the reply has no JSON, or its score is missing, negative or not a number, the audit entry records an `llm-judge-unusable` check and the request is scored at the `warn` threshold. In 0.5.1 such a reply was dropped and left no trace in the audit record. The judged text can steer the model into such a reply.

### Changed
- A negative judge score is reported as unusable (was: clean).
- The judge's verdict is read from the first text block of the reply, wherever it sits (was: only if it was the first block).

## 0.5.1 "Annals" — 2026-12-29

### Security
- **Blocking could be switched off through the LLM judge.** If the judge model returned a score that was not a number, the overall score became `NaN` and the request passed, even when a keyword or PII check had scored it for blocking. The judged text can steer the model into such a reply. The judge's reply is now validated, and a check with a non-finite score is dropped instead of cancelling the others. Affects every earlier version with the LLM judge enabled in enforcing mode.
- Rule files are validated when loaded: a rule without a pattern or with a non-numeric score stops startup instead of matching everything or poisoning the score.

## 0.5.0 "Annals" — 2026-12-29

### Changed
- **Licence: Apache-2.0** (was BUSL-1.1). Versions up to 0.4.0 stay under the licence they were published with.
- **No licence keys.** The LLM judge, PDF reports and every dashboard page are available to everyone. `AULITE_LICENSE_KEY` is no longer read.
- `GET /health` no longer returns `plan` and `dashboardPages`; it now returns `contentPack`.
- Domain names must be plain directory names (letters, digits, `-`, `_`).
- Upstream requests time out after 120 s (whole request when not streaming, connect phase only when streaming).
- The LLM judge derives the risk level from the clamped score, so level and score always agree.
- The default Anthropic `max_tokens` is 4096 (was 1024).

### Added
- **Signed content packs.** The rules directory carries a manifest with the sha256 of every rule file and a publisher signature (ECDSA P-384). The engine checks both at startup and reports `verified`, `untrusted`, `modified` or `unsigned`. See [docs/content-packs.md](docs/content-packs.md).
- **Rule content in the audit trail.** Every audit entry records the pack name, version, status and digests under the entry hash. Audit logs written by earlier versions still verify.
- The Art. 12 audit report lists which pack versions evaluated the entries of the period.
- `aulite content verify | sign | keygen` and `aulite version`.
- The bundled rules ship as the signed `aulite-community` pack, version `2026.12.0`.
- Release codenames.

### Removed
- The licence-key system: `src/license.ts`, the embedded public key, the key-generation scripts and the dashboard upgrade screen.

### Security
- The rule loader hashes each rule file as it reads it and refuses a file that changed or appeared after the pack was inspected.
- The test suite no longer contains a licence key.
- A `.dockerignore` keeps key files and local databases out of the Docker build context.

## 0.4.0 — 2026-06-15

### Added
- External anchoring of the audit hash chain to the Sigstore Rekor transparency log.
- Anchor status in the Art. 12 audit report.

Earlier versions: see the git history.
