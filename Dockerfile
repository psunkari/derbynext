FROM node:22-slim

WORKDIR /app
ENV NODE_ENV=production
ENV PORT=8080

COPY package.json package-lock.json ./
COPY apps/server/package.json apps/server/package.json
COPY apps/web/package.json apps/web/package.json
RUN npm ci --omit=dev

COPY tsconfig.json ./
COPY apps ./apps
COPY website ./website
COPY scripts ./scripts

EXPOSE 8080
CMD ["node", "--disable-warning=ExperimentalWarning", "apps/server/src/main.ts"]
