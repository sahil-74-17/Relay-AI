# Relay backend (Express API + in-process BullMQ workers) for Render.
# Two stages keep TypeScript/tsup out of the runtime image, while retaining the
# Prisma CLI and tsx in node_modules for `prisma migrate deploy` and db:bootstrap.
FROM node:20-bookworm-slim AS build

WORKDIR /app
ENV NODE_ENV=development

RUN apt-get update \
  && apt-get install -y --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/*

# Copy the Prisma schema/config before `npm ci` because the package's
# postinstall script runs `prisma generate`.
COPY package.json package-lock.json ./
COPY prisma.config.ts tsconfig.json ./
COPY prisma ./prisma
RUN npm ci

COPY . .
RUN npm run build

FROM node:20-bookworm-slim AS runner

WORKDIR /app
ENV NODE_ENV=production

RUN apt-get update \
  && apt-get install -y --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/*

COPY --chown=node:node --from=build /app/package.json /app/package-lock.json ./
COPY --chown=node:node --from=build /app/node_modules ./node_modules
COPY --chown=node:node --from=build /app/dist ./dist
COPY --chown=node:node --from=build /app/prisma ./prisma
COPY --chown=node:node --from=build /app/prisma.config.ts ./
COPY --chown=node:node --from=build /app/tsconfig.json ./
# Needed by `npm run db:bootstrap` (tsx prisma/bootstrap.ts imports the generated client).
COPY --chown=node:node --from=build /app/src/generated ./src/generated

RUN mkdir -p /app/uploads && chown node:node /app/uploads
USER node

# Render injects PORT (default 10000); locally the app falls back to 4000.
EXPOSE 4000

# Apply pending migrations on every start, then run the API/worker process.
# Prisma's migrate deploy is idempotent and safe when several instances boot.
CMD ["sh", "-c", "npx prisma migrate deploy && exec node dist/server.js"]
