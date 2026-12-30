# Getting Started

Aulite is a transparent HTTP proxy that sits between your application and any AI provider. It screens every request and response for wording that points to EU AI Act risks, logs everything into a tamper-evident audit trail, and generates reports from it.

## Quick Start (Docker)

```bash
docker run -d \
  -p 3000:3000 \
  -e ANTHROPIC_API_KEY=sk-ant-... \
  -v aulite-data:/app/data \
  el1ght/aulite
```

## Quick Start (from source)

Aulite is not published on npm. [Build it from source](./installation.md#build-from-source), then:

```bash
node dist/cli.js init    # interactive setup
node dist/cli.js start   # start the proxy
```

## Connect Your Application

Change your AI client's base URL to point to Aulite:

```python
from openai import OpenAI

client = OpenAI(
    api_key="your-aulite-key",       # optional, if auth is enabled
    base_url="http://localhost:3000/v1"
)

response = client.chat.completions.create(
    model="claude-sonnet-4-6",       # auto-routes to Anthropic
    messages=[{"role": "user", "content": "Hello"}]
)
```

That's it. Your application works exactly as before — Aulite transparently proxies all requests while analyzing them for compliance.

## What You Get

- **Dashboard** at `http://localhost:3000` — real-time compliance overview
- **Audit trail** — every request logged with SHA-256 hash chain
- **PDF reports** — Art. 12 audit report, Art. 27 FRIA draft, Art. 72 monitoring data, Art. 73 events to assess
- **Risk scoring** — 0-10 scale, with the provision each detection relates to

## Next Steps

- [Installation](./installation.md) — Docker and build from source
- [Configuration](./configuration.md) — all config options
- [Providers](./providers.md) — OpenAI, Anthropic, Azure, Ollama setup
- [Domains](./domains.md) — 8 compliance domains explained
