# Text and Personal Data in the Audit Log

The audit log records two things about every request: **facts** (when, which provider and model, what was detected, the score, what was done) and **text** (the request, the response, and the passages the checks quote). You decide how much of the text is kept and for how long. The facts always stay, and so does the proof that they were not changed.

These settings are about Aulite's own log only. The checks always run on the full text, and the AI provider receives the request unchanged. So does the LLM judge, if you enable it.

## How much text is kept

```yaml
logging:
  content: redacted   # full (default), redacted or none
```

or `AULITE_LOG_CONTENT=redacted`.

| Mode | Requests and responses | What the checks quote |
|---|---|---|
| `full` | as sent | kept |
| `redacted` | recognised personal data replaced with a note such as `[redacted: IBAN]`, files taken out | the same, and the personal data that was detected is not quoted |
| `none` | not kept | not kept |

A mode applies to entries written from then on. An unknown value stops startup, so that a typing error cannot turn into a full record. `GET /health` and the dashboard show the mode in use, and the Art. 12 audit report states how many entries of the period hold text.

### What redaction does not find

Redaction removes what 11 patterns recognise: email and postal addresses, telephone numbers, IBANs, card numbers, dates of birth, passport numbers, US social security numbers, German identity card numbers, the Dutch BSN and the French NIR. It does **not** recognise:

- **names**, and descriptions that identify someone without a number or an address;
- health, religion, origin and other special categories of data written in plain words;
- national identity numbers of countries not listed above, and postal addresses in unusual forms;
- values that only their field name explains (`"phone": "0301234567"`), and identifiers of end users in fields such as `user`.

Redacted text can therefore still be personal data. If the log must not hold any, use `none`.

## How long it is kept

```yaml
logging:
  contentRetentionDays: 200
```

or `AULITE_CONTENT_RETENTION_DAYS=200`. Once an entry is older than that, its text is erased for good. Aulite checks at startup and every hour. The entry stays, with all its facts. Without the setting, text is kept until you erase it.

> For high-risk AI systems, Articles 19 and 26(6) of the AI Act require the logs the system generates to be kept for at least six months, unless other Union or national law, in particular on data protection, provides otherwise. Whether your logs in this sense include the text of the interactions is a question for your legal counsel. Decide it before you set `none` or a shorter period.

Earlier versions had a `logging.retentionDays` setting that did nothing. It still does nothing, and startup says so: nothing is deleted because of an old configuration file.

## Erasing text by hand

For a request under Article 17 GDPR, or to clean up:

```bash
aulite erase --entry 6f1c…               # says what it would erase
aulite erase --entry 6f1c… --confirm yes
aulite erase --before 2027-01-01 --confirm yes
```

To find the entries that mention someone, search the log:

```bash
sqlite3 aulite-audit.db "SELECT id, timestamp FROM audit_entries
  WHERE request_body || ifnull(response_body, '') || ifnull(check_texts, '') LIKE '%jane.doe@example.com%'"
```

Characters outside ASCII may be stored as JSON escapes (`ü` as `\u00fc`), depending on the client that sent them.

Aulite overwrites the erased text in the database file. **It cannot reach copies**: backups, snapshots of the volume, or the logs of your AI provider.

## Why the chain still verifies

An entry does not carry its text under its hash. It carries a digest of the text, made with a random value (a salt) that is stored beside the text:

```
content_digest = sha256(salt, request, response, quoted passages)
entry_hash     = sha256(facts, content_digest, prev_hash)
```

- While the text is there, changing any of it breaks the chain, as before.
- Erasing removes the text and the salt. The digest stays, the entry hash still matches, and the chain verifies. Without the salt the digest cannot be used to test a guess of what the text was.
- An entry whose text is gone but not marked as erased fails verification, and so does an entry that says it has no text and has some.

`aulite verify`, `GET /verify` and the audit report say how many entries had their text erased. The time of the erasure is not covered by the hash: what the log proves is that text was there and is gone, not when it went.

## Entries written before 0.7

Their text is part of the entry hash and cannot be erased without breaking the chain. Neither the retention period nor `aulite erase` touches them. If the text of old entries has to go, archive or delete the old database file and start a new one; the anchors and reports made from it keep what they state.
