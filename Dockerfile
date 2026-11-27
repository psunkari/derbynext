FROM node:22-slim AS builder

WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/server/package.json apps/server/package.json
RUN npm ci

COPY apps ./apps
COPY website ./website
COPY scripts/generate.ts ./scripts/generate.ts
RUN node --disable-warning=ExperimentalWarning scripts/generate.ts && test -s website/assets/derbynext.js

FROM node:22-slim

WORKDIR /app
ENV NODE_ENV=production
ENV PORT=8080

COPY package.json package-lock.json ./
COPY apps/server/package.json apps/server/package.json
RUN npm ci --omit=dev

COPY tsconfig.json ./
COPY apps ./apps
COPY website ./website
COPY --from=builder /app/website/assets ./website/assets
COPY scripts ./scripts

EXPOSE 8080
CMD ["node", "--disable-warning=ExperimentalWarning", "apps/server/src/main.ts"]
