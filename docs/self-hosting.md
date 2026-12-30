# Self-Hosting

Aulite runs entirely on your infrastructure. Requests leave your network only to the AI provider you configure, and to Anthropic if you enable the LLM judge.

## Docker

```bash
docker run -d \
  --name aulite \
  -p 3000:3000 \
  -e ANTHROPIC_API_KEY=sk-ant-... \
  -e AULITE_DOMAINS=hr \
  -e AULITE_API_KEYS=your-secret-key \
  -v aulite-data:/app/data \
  --restart unless-stopped \
  el1ght/aulite
```

## Docker Compose

```yaml
services:
  aulite:
    image: el1ght/aulite
    ports:
      - "3000:3000"
    environment:
      - ANTHROPIC_API_KEY=${ANTHROPIC_API_KEY}
      - AULITE_DOMAINS=hr,finance
      - AULITE_API_KEYS=${AULITE_API_KEYS}
      - AULITE_RATE_LIMIT=120
    volumes:
      - aulite-data:/app/data
      - ./aulite.config.yml:/app/aulite.config.yml:ro
    restart: unless-stopped

volumes:
  aulite-data:
```

The image has its own health check; none is needed in the compose file.

### What the volume holds

`/app/data` holds the state of a deployment: the audit log (`aulite-audit.db`) and the deployment's signing key (`aulite-signing-key.pem`). Both must outlast the container: the log is the evidence, and a [subscriber certificate](subscriber-certificate.md) is issued for that one key. Always mount a named volume or a host directory there, and back it up.

The `aulite` command is available inside the container:

```bash
docker exec aulite aulite verify
docker exec aulite aulite certificate request
```

### Upgrading

```bash
docker pull el1ght/aulite
docker stop aulite && docker rm aulite
docker run -d --name aulite ... -v aulite-data:/app/data el1ght/aulite   # the same options as before
```

**From an image older than 0.6, copy the audit log out of the old container first.** Those images wrote the log to `/app/aulite-audit.db`, outside the volume, so it is deleted together with the container:

```bash
docker stop aulite
mkdir aulite-backup
for f in aulite-audit.db aulite-audit.db-wal aulite-audit.db-shm; do
  docker cp "aulite:/app/$f" aulite-backup/ 2>/dev/null
done
docker rm aulite

docker pull el1ght/aulite
docker create --name aulite ... -v aulite-data:/app/data el1ght/aulite   # the same options as before
docker cp aulite-backup/. aulite:/app/data/
docker start aulite
docker exec aulite aulite verify      # the entries of the old log, chain VALID
```

A deployment whose config file sets `logging.database` keeps the path it set.

## Behind a Reverse Proxy

Nginx example:

```nginx
server {
    listen 443 ssl;
    server_name ai-compliance.company.com;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_buffering off;              # required for SSE streaming
        proxy_read_timeout 300s;          # AI responses can take time
    }
}
```

If Aulite runs on the same machine without a container, set `AULITE_HOST=127.0.0.1`, so that it can be reached through the reverse proxy only. With a container, publish the port to this machine only: `-p 127.0.0.1:3000:3000`.

## Database

Aulite uses SQLite — no external database required.

- **Location:** `./aulite-audit.db`; in the container image, `/app/data/aulite-audit.db` (configurable via `logging.database` or `AULITE_DATABASE`)
- **Mode:** WAL (concurrent reads/writes)
- **Integrity:** SHA-256 hash chain — each entry contains the hash of the previous entry
- **Verify:** `GET /verify` or `curl http://localhost:3000/verify`

### Backup

```bash
sqlite3 aulite-audit.db ".backup backup.db"
```

Back up the deployment's signing key (`aulite-signing-key.pem`) with it. A subscriber certificate is issued for that key and cannot be moved to another.

SQLite in WAL mode supports online backups. The backup is crash-safe.

## Data Residency

All data stays on your infrastructure:

- Audit logs → local SQLite file
- Dashboard → served from the same container
- Reports → generated on-demand from local data

How much of the requests and responses the audit log keeps is up to you: see [Text and Personal Data in the Audit Log](data-protection.md).

The only external network calls are to the AI provider you configure, to Anthropic if you enable the LLM judge, and to the transparency log if you enable anchoring (which sends a hash and a signature, never text). No telemetry, no phone-home.

## Monitoring

- `GET /health` — system status, rule count, audit entry count
- `GET /verify` — hash chain integrity check
- Console logs — structured JSON when piped, human-readable in TTY

Docker healthcheck is included in the Dockerfile.

## Scaling

Aulite is designed for single-instance deployment. For most use cases (up to ~1M requests), a single instance is sufficient.

For higher throughput:
- Run multiple Aulite instances behind a load balancer
- Each instance writes to its own SQLite database
- Aggregate stats across instances via the `/api/stats` endpoint
