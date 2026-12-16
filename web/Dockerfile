# DocQA web app image.
#
# Two stages:
#   build  - Node type-checks the app and builds static files into dist/
#   final  - nginx serves those files and passes /api to the API (nginx.conf)
#
# Build:  docker build -t docqa-web ./web

ARG NODE_IMAGE=node:22-bookworm-slim

FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci
COPY index.html tsconfig.json tsconfig.node.json vite.config.ts ./
COPY src ./src
RUN npm run build

# This nginx image runs as a normal user, not root, so it listens on 8080 (not 80).
FROM nginxinc/nginx-unprivileged:1.28-alpine
# --chmod=644: nginx's user must be able to read the file, even if it is
# private (rw-------) on the computer that builds the image.
COPY --chmod=644 nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 8080
