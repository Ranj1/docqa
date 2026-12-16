# DocQA API image.
#
# Three stages, so the final image holds only what runs:
#   build  - all dependencies + TypeScript, compiles src/ to dist/
#   deps   - production dependencies only (no TypeScript, vitest, tsx)
#   final  - Node, those dependencies, dist/ and the SQL migrations
#
# Build:  docker build -t docqa-api ./api
# Run:    the API (default)          node dist/server.js
#         migrations, once           node dist/db/migrate.js
#         cleanup jobs, once         node dist/jobs/cli.js --once

ARG NODE_IMAGE=node:22-bookworm-slim

FROM ${NODE_IMAGE} AS build
WORKDIR /app
# Dependencies first: this layer is reused until package-lock.json changes,
# so a code change doesn't download every package again.
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

FROM ${NODE_IMAGE} AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev

FROM ${NODE_IMAGE}
ENV NODE_ENV=production
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY migrations ./migrations
COPY package.json ./
# Copied files keep the permissions they have on the computer that builds
# the image. If they are private there (rw-------), the "node" user can't
# read them. So make them readable by everyone (X: folders can be opened).
RUN chmod -R a+rX migrations package.json
# Run as the unprivileged "node" user that the base image provides,
# not as root: a bug in the app then can't change the container.
USER node
EXPOSE 4000
# node directly, not "npm start": npm doesn't pass SIGTERM on, so the
# graceful shutdown in server.ts would never run.
CMD ["node", "--enable-source-maps", "dist/server.js"]
