# Configuration

Aulite is configured via `aulite.config.yml` and/or environment variables. Environment variables take precedence.

## Config File

Create `aulite.config.yml` in the working directory, or run `aulite init` to generate one interactively.

```yaml
server:
  port: 3000
  host: "0.0.0.0"         # all addresses; 127.0.0.1 for this machine only
  maxBodyMb: 10           # larger requests are refused with 413

provider:
  default: anthropic
  anthropic:
    baseUrl: https://api.anthropic.com
    apiKey: ${ANTHROPIC_API_KEY}
  openai:
    baseUrl: https://api.openai.com
    apiKey: ${OPENAI_API_KEY}

analysis:
  mode: advisory          # "advisory" or "enforcing"
  domains:
    - hr
    - finance
  checkTimeoutSeconds: 30 # time the patterns may take with one text
  llmJudge:
    enabled: false
    model: claude-sonnet-4-6
    sampleRate: 0.1
    failClosed: false     # true: no verdict from a triggered judge, or one on part of a text, is scored for blocking
    maxCharacters: 20000  # how much of a text the judge is shown
  withholdAnswers: false  # true, in enforcing mode: hold back answers at the block threshold too
  thresholds:
    warn: 4
    block: 7

subscriber:
  certificate: ./aulite-certificate.json   # optional, see subscriber-certificate.md

auth:
  apiKeys:
    - "your-secret-key"

rateLimit:
  requestsPerMinute: 60

logging:
  database: "./aulite-audit.db"
  content: full           # text kept in the log: "full", "redacted" or "none"
  # contentRetentionDays: 200   # erase the text of older entries; the entries stay
```

A value that cannot be read, and in `analysis` and `logging` also a setting that does not exist, stops startup with a message: a typing error must not turn a protection off.

How much text the log keeps, and for how long, is described in [Text and Personal Data in the Audit Log](data-protection.md).

## Environment Variables

| Variable | Description | Default |
|---|---|---|
| `ANTHROPIC_API_KEY` | Anthropic API key | — |
| `OPENAI_API_KEY` | OpenAI API key | — |
| `AZURE_OPENAI_API_KEY` | Azure OpenAI API key | — |
| `AZURE_OPENAI_ENDPOINT` | Azure OpenAI endpoint URL | — |
| `AZURE_OPENAI_DEPLOYMENT` | Azure deployment name | `gpt-4` |
| `AULITE_PORT` | Server port | `3000` |
| `AULITE_HOST` | Address to listen on: `0.0.0.0` for all, `127.0.0.1` or `localhost` for this machine only | `0.0.0.0` |
| `AULITE_MAX_BODY_MB` | Largest request body in megabytes, up to 200 | `10` |
| `AULITE_CHECK_TIMEOUT_SECONDS` | Time the patterns may take with one text, up to 600 | `30` |
| `AULITE_WITHHOLD_ANSWERS` | `true` to [withhold answers](#withholding-answers) at the `block` threshold in enforcing mode | `false` |
| `AULITE_DOMAINS` | Comma-separated compliance domains | `hr` |
| `AULITE_API_KEYS` | Comma-separated proxy API keys | — (auth disabled) |
| `AULITE_RATE_LIMIT` | Max requests per minute | — (unlimited) |
| `AULITE_RULES_DIR` | Custom rules directory path | auto-detected |
| `AULITE_CERTIFICATE` | Path to the [subscriber certificate](subscriber-certificate.md) file | — (none) |
| `AULITE_DATA_DIR` | Directory for the audit database and the deployment's signing key, when their paths are not set otherwise | — (working directory); `/app/data` in the container image |
| `AULITE_DATABASE` | Path to the audit database; overrides `logging.database` | `./aulite-audit.db` |
| `AULITE_LOG_CONTENT` | Text kept in the audit log: `full`, `redacted` or `none` | `full` |
| `AULITE_CONTENT_RETENTION_DAYS` | Erase the text of entries older than this | — (kept) |
| `AULITE_SIGNING_KEY_PATH` | Path to the deployment's signing key; overrides `anchor.keyPath` | `./aulite-signing-key.pem` |
| `AULITE_ANCHOR_ENABLED` | `true` to anchor the audit chain to the transparency log | `false` |
| `AULITE_ANCHOR_INTERVAL` | Minutes between anchors | `60` |
| `AULITE_REKOR_URL` | Transparency log to anchor to | `https://rekor.sigstore.dev` |
| `AULITE_LOG_LEVEL` | Log level (debug, info, warn, error) | `info` |
| `AZURE_OPENAI_API_VERSION` | Azure API version | `2024-02-01` |

## Analysis Modes

**Advisory** (default) — all requests are proxied, compliance risks are logged and flagged but never blocked. Recommended for initial deployment.

**Enforcing** — requests with risk score >= `block` threshold are rejected with HTTP 403 before reaching the AI provider. Use after tuning thresholds.

Any other value stops startup, so that a typing error cannot turn blocking off.

By default only requests are blocked. An answer is checked after the provider has sent it and is delivered: an answer that scores at or above `block` is recorded with its score and the action `warn`, and is listed with the incidents.

### Withholding Answers

```yaml
analysis:
  mode: enforcing
  withholdAnswers: true
```

or `AULITE_WITHHOLD_ANSWERS=true`. An answer that scores at or above `block`, together with its request, is then not delivered. The client gets HTTP 403 with the type [`answer_withheld`](api-reference.md#withheld-answer-403), and the entry has the action `block` and the remark `answerWithheld`.

What to know before you turn it on:

- **Streamed answers arrive in one piece.** What has been sent cannot be taken back, so Aulite waits until the answer is complete and checked. Your users see nothing until then. A reverse proxy or a client that gives up after a time without data needs a limit longer than your longest answer takes.
- **The answer was generated and is billed** by the provider all the same.
- **An answer that could not be checked is withheld too**: when the patterns did not finish in time, and with `failClosed` when the judge gave no verdict or did not see all of the text.
- The text of a withheld answer is in the audit log, as far as `logging.content` keeps text. The reply to the client does not quote it.
- It has no effect in advisory mode. Startup says so.

## Thresholds

| Score | Risk Level | Default Action |
|---|---|---|
| 0 | None | Pass |
| 1-3 | Low | Pass |
| 4-6 | Medium | Warn (logged) |
| 7-8 | High | Warn / Block (enforcing) |
| 9-10 | Critical | Warn / Block (enforcing) |

## Long Texts and Slow Rules

The patterns for personal data and for the rules run in threads of their own, two or three depending on the processor. Other requests are served meanwhile. One thread is always left to short texts: a text of 50,000 characters or more does not get it, and a shorter one that takes longer than a quarter of a second has to give it back and wait its turn.

`checkTimeoutSeconds` limits how long the patterns may take with one text, including the time it waits for a free thread. A text of 10 MB usually takes one to two seconds. A rule of your own can take far longer if it [repeats a repetition](domains.md#adding-custom-rules).

**A text that was not checked completely does not count as clean.** When the time is over, the thread is stopped, and the audit entry records a `checks-unfinished` check together with everything found until then. In enforcing mode the request is scored at the `block` threshold, in advisory mode at `warn`. The server log names the rule that was running.

## LLM Judge

The LLM Judge is a secondary analysis layer that uses Claude to semantically evaluate requests for compliance risks that keyword matching might miss.

- Triggers automatically when Level 1 (keywords + PII) flags something
- Random sampling at `sampleRate` for clean requests
- Can run twice for a request: before it is forwarded, and again together with the answer. A streamed answer does not wait for the second time, unless answers are withheld
- Adds the time of one call to the model, up to 15 s. After that the request goes on without it
- Reads up to `maxCharacters` of the request and the answer, 20,000 by default (see below)
- Requires `ANTHROPIC_API_KEY`
- Cost: under 1 cent per evaluation for a short text and 2 to 3 cents for one of 20,000 characters. This is an estimate for one or two domains, with 4 characters per token and the price of Claude Sonnet 4.6 in December 2026 ($3 per million tokens in, $15 out)

**Long texts.** Images and other files that are part of a message are always left out. Of what is still over `maxCharacters`, the judge gets the parts that say most, with a note where something is missing:

- The answer may take half of the room, or more if the request is short.
- Of the request, the messages come before the definitions of tools and the parameters.
- Of what is still too long, it gets the start, with the instructions, and the end, with what is asked now.

When words or files were left out, the audit entry has an `llm-judge-partial` check: a remark with score 0, which changes neither the score nor the action. The reports count these entries. If many of them are about long texts, raise `maxCharacters`. The patterns always read all of the text.

**No check reads files**, neither the patterns nor the judge, also with `failClosed`: an attached PDF, a picture of a text or a sound goes to the provider with nothing but that remark, and without the judge not even that. If you send CVs or other documents and want them checked, send their text.

Whoever writes a long text can put something in the middle of it, where the judge does not look. With `failClosed`, a text the judge was asked about and did not see completely is therefore scored at the `block` threshold. Files alone do not have this effect. **If you use `failClosed`, set `maxCharacters` above the length of your longest conversations**, or they are rejected in enforcing mode when the judge is asked about them.

The judge's reply is treated as untrusted, because the text it evaluates can steer what it writes.

- A score is a number from 0 to 10. A score written as a plain decimal string (`"8"`) is accepted, and anything above the scale counts as 10.
- **A reply that cannot be read as a verdict is not a clean verdict.** If the reply has no JSON, the score is missing, negative or not a number, or the judge API rejects the request itself (HTTP 400, 413, 422), the audit entry records an `llm-judge-unusable` check and the request is scored at the `warn` threshold: flagged for review, and blocked only if `block` is set at or below `warn`.
- **A judge that gives no answer is recorded.** If the judge cannot be reached, answers with an error or does not answer within 15 s, the audit entry records an `llm-judge-unavailable` check with score 0. The request keeps its Level 1 score, and the record shows that the second-level check did not run.
- **`failClosed: true`** scores both cases at the `block` threshold instead: in enforcing mode a request the judge was asked about and gave no verdict on is rejected. The same goes for a [text it did not see completely](#llm-judge). Use it when letting a request through unjudged is worse than rejecting it during a judge outage.
