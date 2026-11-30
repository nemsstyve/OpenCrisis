# ─── Stage 1 : Build TypeScript ───────────────────────────────────────────────
FROM node:24-alpine AS builder
WORKDIR /app

# OpenSSL requis pour que Prisma génère le bon binary (linux-musl-openssl-3.0.x)
RUN apk add --no-cache openssl

COPY package*.json ./
COPY scripts/apply-ioredis-2099.cjs ./scripts/
RUN npm ci
RUN node scripts/apply-ioredis-2099.cjs --check

COPY tsconfig.json ./
COPY src/ ./src/
COPY prisma/ ./prisma/

# Générer le client Prisma
RUN npx prisma generate

# Compiler TypeScript → JavaScript
RUN npm run build

# ─── Stage 2 : Image de production ────────────────────────────────────────────
FROM node:24-alpine AS runner
WORKDIR /app

# OpenSSL requis au runtime par le Prisma Client
RUN apk add --no-cache openssl

# Dépendances de production uniquement
COPY package*.json ./
COPY scripts/apply-ioredis-2099.cjs ./scripts/
RUN npm ci --omit=dev
RUN node scripts/apply-ioredis-2099.cjs --check

# Client Prisma généré
COPY --from=builder /app/node_modules/.prisma ./node_modules/.prisma
COPY --from=builder /app/node_modules/@prisma ./node_modules/@prisma

# Code compilé
COPY --from=builder /app/dist ./dist

# Schéma Prisma + tsconfig (ts-node en a besoin pour le seed)
COPY prisma/ ./prisma/
COPY tsconfig.json ./

# Répertoire des fichiers uploadés + exécution en utilisateur non privilégié
# (l'utilisateur "node" est fourni par l'image officielle)
# Code et migrations non modifiables par le service.
RUN find /app/prisma -type d -exec chmod 0755 {} + \
    && find /app/prisma -type f -exec chmod 0644 {} + \
    && mkdir -p /app/uploads \
    && chown node:node /app/uploads \
    && chmod 0750 /app/uploads
USER node

EXPOSE 4000

HEALTHCHECK --interval=10s --timeout=5s --retries=3 \
  CMD wget -qO- http://localhost:4000/health || exit 1

CMD ["sh", "-c", "npx prisma migrate deploy && node dist/server.js"]
