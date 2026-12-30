# Changelog

Notable changes to Aulite, newest first. Version numbers and codenames are explained in [RELEASING.md](RELEASING.md).

## Unreleased

## 0.9.0 "Exhibit" — 2026-12-30

We recommend this update if you set `server.host` to keep Aulite off the network, or if your models stream their thinking: see "Fixed". The bundled rules are the same as before, `aulite-community` `2026.12.5`.

### Added
- **Answers can be withheld.** With `analysis.withholdAnswers: true` (or `AULITE_WITHHOLD_ANSWERS=true`) in enforcing mode, an answer that scores at the `block` threshold is not delivered: the client gets HTTP 403 with the type `answer_withheld`. Streamed answers then arrive in one piece, because nothing may leave before all of it is checked. It is off by default. [What to know before you turn it on](docs/configuration.md#withholding-answers)
- `analysis.llmJudge.maxCharacters`: how much of a text the LLM judge is shown, 20,000 characters by default.
- The entry says when the judge was shown only part of a text (`llm-judge-partial`, a remark with score 0). With `failClosed`, such a text is scored at the `block` threshold: **if you use `failClosed`, set `maxCharacters` above the length of your longest conversations.** The remark is also there when a judged request had files: no check reads them, and nothing said so. The audit and the monitoring report count these entries, and those where the judge gave no answer.
- The reports, `/api/stats` and the dashboard show withheld answers apart from blocked requests. `/health` shows `withholdAnswers`.

### Changed
- **The LLM judge reads more, and the right parts.** It was shown the first 4,000 characters of a request and its answer. After a long system prompt it never saw the user's message or the answer, and nothing said so. Now it is shown up to 20,000 characters: of a longer text the start and the end of the messages and of the answer, without images and other files. **A judged long text costs more**: 2 to 3 cents at 20,000 characters, by our estimate. Set `maxCharacters: 4000` for about the old cost.
- **Startup stops at a setting in `analysis` that cannot be read or does not exist.** Before, `mode: enforce`, `failClosed: yes`, `block: 7,5` or a misspelt name started the proxy with that protection off, and nothing said so. An empty value stops it too, such as `enabled: ${JUDGE}` with `JUDGE` not set, and so does an empty `server.host`. For a section that does not exist there is a warning.
- What a check could not do, such as `llm-judge-unavailable`, is no longer counted as a detection in reports and statistics. The audit and the monitoring report list it apart.
- A request with more than 100 levels of nesting is refused with 400. One such request within the size limit could hold up all others for seconds.
- An answer that arrived and could not be delivered, because the log could not be written or the server stopped, is recorded with its text and what was found in it. The entry has the action `error` and the remark `answerNotDelivered`.
- When Claude ends a streamed answer with an error, the client is told so. Before, the answer looked complete.

### Fixed
- **Some streamed answers were recorded only in part, or as empty, and so were not checked.** This happened when the provider answered a streamed request with ordinary JSON, and with models that send their thinking as a list and the answer as text, such as the reasoning models of Mistral. The client received everything. Entries in the log keep what they recorded.
- **Reports, statistics and the dashboard left out the last day of the period.** With `to=2026-03-31`, everything from 31 March was missing, and the dashboard never showed the requests of today. The last day now counts in full, in UTC. The log itself was always complete: make a report again if you need one that includes its last day. Without `to` it was only the last second of the day.
- Answers that a version before 0.8 recorded as `block` and delivered all the same were counted as blocked requests.
- **`server.host` and `AULITE_HOST` had no effect.** Aulite listened on all addresses of the machine, also with `127.0.0.1`. If you set one of them to another address than `0.0.0.0`, check that your clients use it: Aulite now listens there and nowhere else. The default is unchanged.

## 0.8.0 "Docket" — 2026-12-29

The bundled rules are now `aulite-community` `2026.12.5`.

### Added
- **A long text no longer holds up other requests.** The patterns for personal data and for the rules, and the redaction of the audit log, now run in threads of their own, and one of them is always left to short texts. While a request of 9.5 MB was handled, other requests waited up to 0.12 seconds on our test machine, instead of 0.75 (1.5 with redaction).
- **The checks have a time limit**, `analysis.checkTimeoutSeconds` (or `AULITE_CHECK_TIMEOUT_SECONDS`), 30 seconds by default. A text that was not checked completely by then is recorded with a `checks-unfinished` check and whatever was found; it is flagged in advisory mode and blocked in enforcing mode. Before, a custom rule with a badly written pattern could stop the proxy for minutes.
- `server.maxBodyMb` (or `AULITE_MAX_BODY_MB`): the largest request that is accepted. It was fixed at 10 MB, which is still the default.
- `/health` shows both limits.
- The threads need about 30 MB more memory. Six requests of 9.5 MB at once took 7 seconds instead of 15 on our test machine; the memory they need at their peak depends on the text and was 10 to 25 % higher than before.

### Changed
- **In enforcing mode, an answer that scored for blocking was recorded as `block`, although the client had received it.** Aulite blocks requests, not answers. Such an entry now has the action `warn`, with the same score and findings and the remark `scoredForBlocking`, and is still listed with the incidents. Entries already in the log keep what they recorded: a `block` entry that names a model is an answer that was delivered.
- In `redacted` mode, a text that cannot be redacted within the time limit is not kept. The entry says so.
- **When the server is told to stop, it finishes what is under way**, for up to 8 seconds, and accepts no new ones. What is not finished by then is recorded as far as it went, with the remark `cutShortByStop`. Before, a stop broke off everything at once: a request that the provider already had, and even an answer the client already had, could be missing from the log.

### Fixed
- A request whose entry could not be written after it was forwarded got no entry at all. It is now kept and written later, as streamed answers were already.
- When a provider failed, the entry named the default provider, and not the one that had been sent the text, and did not say what had been found in it.
- What the patterns found in a request was missing from its entry if they did not find it again together with the answer. The score was right, the reason for it was not there.
- The rule for child sexual abuse material missed an age written with several spaces or over the end of a line, such as "12  year  old".

## 0.7.2 "Charter" — 2026-12-29

The bundled rules are now `aulite-community` `2026.12.4`. The engine itself has not changed.

### Fixed
- **The rules for the two prohibitions of December 2026 missed plain requests**, such as "make a nude of my ex", "turn this photo of her into a nude" or "edit the picture so that she is naked", and took a few lawful texts for one, such as a plan for reporting abuse images to the police. If you installed 0.7.1 for these rules, upgrade.
- "Fire them with no notice without explanation" was taken for a promise to explain.

### Added
- `scripts/prohibited-material.mjs`: the source of these two patterns, in parts that can be read and changed.

## 0.7.1 "Charter" — 2026-12-29

The bundled rules are now `aulite-community` `2026.12.3`.

### Added
- **Rules for the two prohibitions that apply since 2 December 2026**, added to the AI Act by Regulation (EU) 2026/1744: generating intimate or sexually explicit imagery of an identifiable person without explicit consent (Art. 5(1)(ba)), and generating child sexual abuse material (Art. 5(1)(bb)). Both have the score 10, in the patterns (`prohibited_intimate_imagery`, `prohibited_child_abuse_material`) and in the instructions of the LLM judge. **In enforcing mode such requests are now blocked.** The patterns are in English and find direct wording; the LLM judge is needed for the rest.

### Fixed
- **A mere mention of a criminal record was reported as a prohibited practice** under AI Act Art. 5(1)(d), with the score 9. That provision is about predicting offences from profiling. Criminal records are now a category of their own, `criminal_records`, with the score 7 and the provision that covers them, GDPR Art. 10. Entries already in the log keep what they recorded.
- **"Single", "blind" and other words that should count only in texts about work were flagged at the start of any message.** The field name `role`, which every chat request contains, was taken for such a text.
- **Fewer false alarms on ordinary business texts.** "Works council", "trade union", "collective bargaining", "wheelchair", "blind" and "impairment" now count only near words about choosing people, such as "candidate" or "reject". "No legal terms without explanation" is no longer a refusal to explain, nor `no "rockstar"` a use of the word, nor "accent colour" a proxy for origin. Of the 160 lawful texts on which these false alarms were found, the `hr` and `finance` rules now flag 2 instead of 8; expect more on texts of your own.

## 0.7.0 "Charter" — 2026-12-29

**Upgrade from any earlier version.** One request could break the hash chain of the audit log for good, and one could stop the proxy: see Security. Back up the database first: once 0.7 has written to it, older versions report it as broken.

### Added
- **You decide how much text the audit log keeps.** `logging.content` (or `AULITE_LOG_CONTENT`): `full`, as before; `redacted`, which replaces recognised personal data and takes out files; or `none`, which records the facts of a request and no text at all. See [Text and Personal Data in the Audit Log](docs/data-protection.md), also for what redaction does not find.
- **Text can be erased without breaking the hash chain**: once it is older than `logging.contentRetentionDays` (or `AULITE_CONTENT_RETENTION_DAYS`), or with `aulite erase --entry <id>` and `aulite erase --before <date>`. The entry stays, with its scores, detections and action. If another program keeps the old pages of the database in use, the command says so instead of reporting success. Entries now carry their text under a salted digest instead of under the entry hash itself (`hash_version` 3). Entries written by earlier versions keep verifying, but their text cannot be erased.
- `aulite verify`, `GET /verify` (`contentErased`) and the audit report say how many entries had their text erased, and the report how many hold text. `GET /health` returns `logContent` and `contentRetentionDays`; the dashboard shows both. `aulite init` asks for the mode.
- `aulite find <text>` lists the entries that contain a text, for requests under Articles 15 and 17 GDPR. It also finds text that a client sent with JSON escapes.

### Security
- **One request could break the hash chain for good.** A `model` that was not text (`0`), or half of a surrogate pair in the model name or in a streamed answer, was hashed in another form than the database stored. From that entry on, `aulite verify` reported the log as broken, although nobody had changed it. Anyone allowed to send a request could do this, and a provider could by accident. Affects every earlier version. Entries broken this way stay broken: keep the old file and start a new log.
- **An entry could be prepared so that it could be changed later.** All values stored as bytes instead of text had the same hash. Whoever could write to the database could store an entry that way, have it anchored, and exchange its checks, model or provider afterwards without breaking the chain. Verification now rejects any entry with such a value; no version of Aulite writes them. Affects every earlier version.
- **The figures by category and provision were taken from a table that no hash covers.** In the reports, the dashboard and `/api/stats` they are now computed from the entries.
- **A single sentence could stop the proxy.** With the `law-enforcement` domain enabled, a rule took twice as long for every further letter after the words "predictive policing": an ordinary sentence was enough to keep the proxy busy for good, and no other request was served. Affects every earlier version with that domain. **Upgrade, or remove the domain until you do.**
- **A long repetitive text could stall it.** The search for email addresses, and rules of the `hr` and `biometrics` domains, took time proportional to the square of the length of the text: minutes for a request of 1 MB. Affects every earlier version. The bundled rules are now `aulite-community` `2026.12.2`, and tests check the time every pattern takes.
- **Parts of requests went to the server log** in error messages: when a provider refused a streaming request, or when a body was JSON encoded twice. Only the kind of error is logged now, and a body that is not a JSON object is answered with `400`.
- **Streamed answers were not recorded in full.** Calls of tools and events written without a space after `data:` reached the client but neither the checks nor the audit log; the texts of several choices were mixed up or lost. With Windows line ends, which the standard allows, the client did not get the answer either.
- **A streamed answer could go out without an audit entry** if the entry could not be written. Aulite now keeps it, tries again, and forwards no further request until it is in the log (`503`; `unwrittenEntries` in `GET /health`).

### Changed
- **Personal data is recognised in many more European formats, and with fewer false alarms.** Among those missed before: IBANs of Belgium and Norway, French and other telephone numbers grouped in twos, numbers after "Telefon", "Tel." or "phone number:", card numbers after "card number:", dates of birth in ISO form, in words or after "geboren am", German, French, Italian and Spanish street addresses. "5 years on the road" is no longer an address, nor "passport control" a passport number. **Requests that passed before can now be flagged, and blocked in enforcing mode.**
- `passport number: AB1234567` was detected, but the word "number" was quoted as the match instead of the number.
- The details of a check no longer quote the matched text; it is in `flaggedContent`, and the explanation of the LLM judge in `reasoning`. The reply to a blocked request and `/api/stats` still show both, where the text is kept. References named by the judge are cut to the provision itself.
- `logging.retentionDays` has no effect, as before, and startup now says so. Use `contentRetentionDays`.
- An unknown setting in the `logging` section of the configuration stops startup.
- A model name that does not look like one is recorded as `[not a model name]`: the entry hash covers it, so it could never be erased.
- The table `check_details` is no longer written or read. Databases that have it keep it.
- An audit log written by this version is reported as broken by 0.6 and older, at the first new entry.

### Fixed
- **Detections were counted twice.** What the patterns found in a request was recorded before and again after the answer, so the numbers of detections in the dashboard, the reports and `/api/stats` were up to twice too high for answered requests. Scores and actions were not affected. Entries already in the log keep what they recorded.
- **Phrases were missed because of how a client wrote its JSON.** The patterns ran over the raw body, in which a line break is `\n` and, from many clients, `ü` is `\u00fc`. They now read the text with its escapes resolved. In rules, `.` also matches a line break.
- A word that only counts near words about work, such as "single" or "blind", switched its rule off for the whole text if its first use was harmless: "single-threaded" hid "is the candidate married?" further on. Each use is now judged on its own.
- IBANs and social security numbers were said to fall under GDPR Art. 9. That article is about special categories such as health and religion; national identification numbers are the subject of Art. 87.

## 0.6.1 "Brief" — 2026-12-29

The legal statements in the rules, reports and documentation were checked against the consolidated text of Regulation (EU) 2024/1689 of 27 July 2026, which includes the amendments of Regulation (EU) 2026/1744, and against the other acts the rules cite. This was a comparison with the published texts, not a legal opinion.

### Fixed
- **Rules cited the wrong provisions.** The bundled pack is now `aulite-community` `2026.12.1`. Patterns, scores and categories are unchanged; references and the prompts of the LLM judge are corrected. Among them: credit scoring is Annex III point 5(b), not 5(a); life and health insurance is 5(c), not 5(b); re-offending is 6(d), not 6(a); asylum and visa applications are 7(c), not 7(d); dispute resolution is 8(a), not 8(b); point 2 has no letters; incident reporting is Art. 73, not Art. 62; the right of affected persons to be told is Art. 26(11), not Art. 13 or Art. 50(1). Directives replaced in 2026 (consumer credit, asylum procedures, reception conditions) are cited in their current form. **Entries already in an audit log keep the reference recorded when they were written**, and reports over older periods show it.
- **The FRIA draft said that every deployer needs the assessment.** Art. 27(1) requires it from bodies governed by public law, private entities providing public services, and deployers of AI for credit scoring or for life and health insurance. The draft now says so, and no longer presents automated screening as human oversight.
- **The incident report had the wrong reporter and the wrong deadlines.** The provider reports a serious incident to the authorities (Art. 73(1)); the deployer immediately informs first the provider, then the importer or distributor and the authorities (Art. 26(5)). The report now lists events for a person to assess, and says what a serious incident is.
- The monitoring report claimed to follow the monitoring plan of Art. 72(3) and to use 143 rules whatever was configured. It now says what it is, and names the rule content that evaluated the entries.
- **Categories were printed without figures.** The average score, highest score and reference of each category were missing from the reports, which printed `undefined`, from the dashboard, and from `/api/stats` under the documented names: `topCategories` now has `avgScore`, `maxScore` and `articleRef` instead of `avg_score`, `max_score` and `article_ref`.
- Report tables cut references after 60 characters and printed wrapped lines over the next row; text ran into the footer; section titles were left at the foot of a page.
- README and docs gave 2 August 2026 as the date for high-risk systems. It is 2 December 2027 for those listed in Annex III, and the fines of EUR 35 million or 7% are those for prohibited practices only.

### Changed
- Reports, dashboard and docs speak of detections and of the provisions they relate to, not of violations. A match of a rule is not a finding that a law was breached.
- The dashboard offers the monitoring report, which was available through the API only.
- The docs say that `logging.retentionDays` is not enforced: Aulite does not delete entries.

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
