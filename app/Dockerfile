FROM node:24-alpine
# pg_dump für Datenbank-Backups (Version muss mindestens die des Datenbankservers sein: postgres:17)
RUN apk add --no-cache postgresql17-client && mkdir -p /data/backups && chown node:node /data/backups
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY . .
# Meshtastic-Protobufs (GPL-3.0) beim Bauen laden und in mesh.json umwandeln; sie liegen nicht im Repo
ARG PROTOBUFS_VERSION=v2.8.2
RUN sh tools/fetch-protos.sh "$PROTOBUFS_VERSION"
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:8080/api/health >/dev/null || exit 1
CMD ["node", "server.js"]
