# API Reference

All endpoints are served on a single port (default: 3000).

## Proxy

### POST /v1/chat/completions

OpenAI-compatible chat completions endpoint. Forwards requests to the configured AI provider with compliance analysis.

**Headers:**
- `Content-Type: application/json`
- `x-api-key: <key>` or `Authorization: Bearer <key>` (if auth enabled)

**Request body:** Standard OpenAI chat completions format.

**Streaming:** Set `"stream": true` in the request body for SSE streaming. Response uses OpenAI SSE format regardless of upstream provider.

**Responses:**
- `200` — proxied successfully
- `400` — the request body is not a JSON object, or has more than 100 levels of nesting; it is recorded and not forwarded
- `403` — the request was blocked (`compliance_violation`), or its answer was withheld (`answer_withheld`); enforcing mode only
- `401` — invalid or missing API key
- `413` — the request body is larger than `server.maxBodyMb`; it is neither recorded nor forwarded
- `429` — rate limit exceeded
- `502` — upstream provider error
- `503` — nothing is forwarded, because the audit log cannot be written (`audit_unavailable`) or the server is about to stop (`server_stopping`)

### Blocked Response (403)

```json
{
  "error": {
    "message": "Request blocked by Aulite compliance proxy",
    "type": "compliance_violation",
    "details": [
      {
        "check": "keywords",
        "score": 10,
        "details": "[prohibited_emotion] Matched 1 passage(s). AI Act Art. 5(1)(f) Matched text: \"facial expression analysis\".",
        "articleRef": "AI Act Art. 5(1)(f)"
      }
    ]
  }
}
```

### Withheld Answer (403)

Only with [`analysis.withholdAnswers`](configuration.md#withholding-answers). The provider has answered, and the answer scored at the `block` threshold. The details name the findings and do not quote the text they were found in. The reply is JSON for streamed requests as well. An error of the provider is no answer: it is passed on with its own status.

```json
{
  "error": {
    "message": "Answer withheld by Aulite compliance proxy",
    "type": "answer_withheld",
    "details": [
      {
        "check": "keywords",
        "score": 8,
        "details": "[discrimination_age] Matched 1 passage(s). Dir. 2000/78/EC; EU Charter Art. 21 — Age discrimination",
        "articleRef": "Dir. 2000/78/EC; EU Charter Art. 21 — Age discrimination"
      }
    ]
  }
}
```

## Monitoring

### GET /health

Returns system status.

```json
{
  "status": "ok",
  "version": "0.8.0",
  "mode": "advisory",
  "domains": ["hr", "finance"],
  "rulesLoaded": 65,
  "contentPack": {
    "name": "aulite-community",
    "version": "2026.12.5",
    "status": "verified",
    "digest": "9f2c…",
    "manifestDigest": "6e0808fee3cc3200…",
    "reviewedAt": "2026-12-29"
  },
  "subscriberCertificate": "none",
  "auditEntries": 1247,
  "unwrittenEntries": 0,
  "logContent": "full",
  "contentRetentionDays": null,
  "checkTimeoutSeconds": 30,
  "maxBodyMb": 10,
  "withholdAnswers": false,
  "auth": true,
  "rateLimit": 60
}
```

`unwrittenEntries` above 0 means that the audit log cannot be written (a full disk, a locked file) and that no request is forwarded until it can.

### GET /verify

Verifies the integrity of the hash-chained audit trail.

```json
{
  "valid": true,
  "entriesChecked": 1247
}
```

## Statistics

### GET /api/stats

Returns compliance statistics for the dashboard.

**Query parameters:**
- `from` — start date, `YYYY-MM-DD`, optionally with a time (`2027-01-31T12:00:00Z`); default: 30 days ago
- `to` — end date, same form; the whole day is included; default: today

Days and times are in UTC.

A value in any other form is ignored and the default is used.

**Response:** JSON with `overview`, `topCategories`, `topArticles`, `timeSeries`, `providers`, `incidents`. In `overview`, `blockedRequests` counts requests that were refused and `withheldAnswers` those whose answer was held back. An answer that a version before 0.8 recorded as `block` and delivered all the same is in neither, unless the log keeps no text and the request named no model: then nothing tells it from a refused request.

## Reports

All report endpoints accept `from` and `to` query parameters.

### GET /api/reports/audit

Generates an Art. 12 Compliance Audit Report (PDF).

### GET /api/reports/fria

Generates an Art. 27 Fundamental Rights Impact Assessment draft (PDF).

**Additional parameter:** `description` — optional system description to pre-fill Section (a).

### GET /api/reports/incidents

Generates a list of the requests that were blocked, had their answer withheld or scored 7 or higher (PDF), for a person to assess as possible serious incidents (Art. 73).

### GET /api/reports/monitoring

Generates a summary of the monitoring data of the period (PDF), for post-market monitoring (Art. 72).

## Dashboard

### GET /

Serves the embedded compliance dashboard (React SPA). Available when the dashboard is built.

Pages: Overview, Requests, Compliance, Reports, Settings.
