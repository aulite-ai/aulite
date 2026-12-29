# Configuration

Aulite is configured via `aulite.config.yml` and/or environment variables. Environment variables take precedence.

## Config File

Create `aulite.config.yml` in the working directory, or run `aulite init` to generate one interactively.

```yaml
server:
  port: 3000
  host: "0.0.0.0"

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
  llmJudge:
    enabled: false
    model: claude-sonnet-4-6
    sampleRate: 0.1
    failClosed: false     # true: no verdict from a triggered judge is scored for blocking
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
| `AULITE_HOST` | Server host | `0.0.0.0` |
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

## Thresholds

| Score | Risk Level | Default Action |
|---|---|---|
| 0 | None | Pass |
| 1-3 | Low | Pass |
| 4-6 | Medium | Warn (logged) |
| 7-8 | High | Warn / Block (enforcing) |
| 9-10 | Critical | Warn / Block (enforcing) |

## LLM Judge

The LLM Judge is a secondary analysis layer that uses Claude to semantically evaluate requests for compliance risks that keyword matching might miss.

- Triggers automatically when Level 1 (keywords + PII) flags something
- Random sampling at `sampleRate` for clean requests
- Adds 200-500ms latency when triggered (async in streaming mode); the judge is given 15 s, after which the request goes on without it
- Requires `ANTHROPIC_API_KEY`
- Cost: ~$0.003 per evaluation

The judge's reply is treated as untrusted, because the text it evaluates can steer what it writes.

- A score is a number from 0 to 10. A score written as a plain decimal string (`"8"`) is accepted, and anything above the scale counts as 10.
- **A reply that cannot be read as a verdict is not a clean verdict.** If the reply has no JSON, the score is missing, negative or not a number, or the judge API rejects the request itself (HTTP 400, 413, 422), the audit entry records an `llm-judge-unusable` check and the request is scored at the `warn` threshold: flagged for review, and blocked only if `block` is set at or below `warn`.
- **A judge that gives no answer is recorded.** If the judge cannot be reached, answers with an error or does not answer within 15 s, the audit entry records an `llm-judge-unavailable` check with score 0. The request keeps its Level 1 score, and the record shows that the second-level check did not run.
- **`failClosed: true`** scores both cases at the `block` threshold instead: in enforcing mode a request the judge was asked about and gave no verdict on is rejected. Use it when letting a request through unjudged is worse than rejecting it during a judge outage.
