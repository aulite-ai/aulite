# Architecture

## Request Flow

1. Client sends OpenAI-format request to `/v1/chat/completions`
2. **Auth check** — validates API key (if configured)
3. **Rate limit check** — sliding window per client key
4. **Pre-analysis** — PII detection + keyword matching, in a thread of its own (<2ms for a message of ordinary length)
5. If score >= block threshold (enforcing mode) → return 403
6. **Provider routing** — auto-detect provider from model name
7. **Forward** to upstream AI provider (with format conversion if Anthropic)
8. **Post-analysis** — analyze full request + response. An answer is recorded and delivered, or withheld with 403 if [`withholdAnswers`](configuration.md#withholding-answers) is on
9. **Audit log** — write to SQLite with hash chain
10. Return response to client

For streaming requests, steps 8-9 run asynchronously after the stream completes. With `withholdAnswers` they run first, and the stream is passed on in one piece. When the server is told to stop, it forwards nothing more and waits up to 8 seconds for the requests under way. What is not finished by then is recorded as far as it went.

An answer is recorded even if nobody was sent it: when the stream breaks off while it is held, when the log cannot be written, or when the server stops first. Such an entry has the action `error`, the text as far as it had arrived, and what was found in it, unless the server stopped before it was analysed.

## Analysis Pipeline

Two-layer system:

**Level 1 — Deterministic (<2ms for a message of ordinary length):**
- PII detection: 11 patterns (email, phone, IBAN, cards, postal addresses, dates of birth, passports, national IDs)
- Keyword matching: regex patterns from active domain rule packs
- Context-aware: common words require HR-context nearby to trigger
- Runs in worker threads with a time limit. A slow pattern or a long text does not hold up other requests, and a text that was not checked completely is flagged: see [Long Texts and Slow Rules](configuration.md#long-texts-and-slow-rules)

**Level 2 — LLM Judge (optional, as long as one call to the model takes):**
- Triggers when Level 1 flags something, or on random sample
- Uses Claude with domain-specific system prompt
- Returns structured JSON: score, reasoning, article references, verdict
- Reads up to 20,000 characters by default. Of a longer text it gets the start and the end, and the entry says so
- Runs before the request is forwarded, and again with the answer

## Audit Trail

SQLite with a SHA-256 hash chain. Aulite only ever adds entries; the one thing it can take away again is the text of an interaction:

```
Entry 1: prev_hash = "0",          entry_hash = sha256(...)
Entry 2: prev_hash = entry_hash₁,  entry_hash = sha256(...)
Entry 3: prev_hash = entry_hash₂,  entry_hash = sha256(...)
```

If any entry is modified, the chain breaks. Verification: `GET /verify`.

Every request that Aulite accepts gets an entry. An answer is not delivered without one: if the log cannot be written, the request fails. A streamed answer has left before its entry can be complete. An entry that cannot be written is kept, and Aulite accepts no further request (`503`) until it is in the log. It can be lost only in a crash, or if Aulite is stopped while the database cannot be written: then the server log says how many are missing, and the exit code is 1.

Where an entry needs a remark, it is in `metadata`: `cutShortByStop` (the server stopped before the request was finished), `notForwarded` (the server was told to stop, or the log failed, while the request was checked), `answerNotAnalysed`, `scoredForBlocking` (a request with the score of the answer would have been blocked; the answer was delivered, unless `answerNotDelivered` says otherwise), `answerWithheld` (the answer had such a score and was not delivered for that reason), `answerNotDelivered` (it was not delivered because the request failed), `answeredAt` or `failedAt` (the entry was written later than that) and `textNotWritten`.

The entry hash covers the entry's id, sequence, timestamp, previous hash, provider, model, risk score, risk level, action, check results, content pack, domains, client id, metadata, subscriber certificate, and a salted digest of the text: the request, the response and the passages the checks quote. The text itself can be left out, redacted, or erased later without breaking the chain: see [Text and Personal Data in the Audit Log](data-protection.md).

Each entry stores the format of its hash in `hash_version`, and keeps the one it was written with. Entries written by 0.6 (format 2) cover the text directly instead of through a digest. Entries written before 0.6 have no format number, and their hash does not cover `domains`, `client_id` or `metadata` (and, before 0.5, the content pack), so those columns of older entries can be changed without breaking the chain. Older entries were never written with a subscriber record: one that carries a record fails verification, and reports ignore it. An entry cannot be moved to another format, because the version is itself part of the hash.

Entries are in the table `audit_entries`, one row per request: scores, checks, metadata, and the text as far as it is kept. Statistics and reports are computed from these rows. (Databases from before 0.7 also have a table `check_details`, a copy of the checks that no hash covers. It is no longer read or written.)

## Rule Pack System

```
src/rules/
├── base/           # always loaded (Art. 5, GDPR Art. 9)
├── hr/             # Annex III Point 4
├── finance/        # Annex III Point 5
├── biometrics/     # Annex III Point 1
└── ...
```

Each domain has:
- `rules.yml` — keyword patterns with scores and article references
- `prompt.txt` — system prompt section for the LLM Judge

Adding a new domain = creating a directory with these two files. No code changes.

## Provider Abstraction

Two API formats:
- `openai` — de facto standard (OpenAI, Azure, Ollama, vLLM, any compatible server)
- `anthropic` — Anthropic's Messages API

Auto-routing by model prefix: `claude-*` → Anthropic, `gpt-*` → OpenAI, everything else → default.

Request/response transformation happens transparently. Clients always send and receive OpenAI format.

## Tech Stack

| Component | Technology |
|---|---|
| Runtime | Node.js 22+ |
| HTTP framework | Hono |
| Database | SQLite (better-sqlite3, WAL mode) |
| Dashboard | React 19, Vite, Tailwind, Recharts |
| PDF generation | pdfkit |
| Config | YAML + env vars |
| Build | tsup (backend), Vite (frontend) |
| Tests | Vitest |
