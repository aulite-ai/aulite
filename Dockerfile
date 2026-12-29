FROM node:22-slim AS builder

WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY dashboard/package*.json dashboard/
RUN cd dashboard && npm ci
COPY . .
RUN npm run build

FROM node:22-slim

WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev

COPY --from=builder /app/dist ./dist
COPY --from=builder /app/dashboard/dist ./dashboard/dist

# `docker exec <container> aulite verify`, `aulite certificate request`, ...
RUN chmod +x /app/dist/cli.js && ln -s /app/dist/cli.js /usr/local/bin/aulite

# The audit log and the deployment's signing key are the state of a deployment.
# They live in a volume, so that they outlast the container.
ENV AULITE_DATA_DIR=/app/data
RUN mkdir -p /app/data
VOLUME /app/data

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s \
  CMD node -e "fetch('http://localhost:3000/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"

CMD ["node", "dist/index.js"]
