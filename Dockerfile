# syntax=docker/dockerfile:1

#############################################
# Base: shared setup for every stage
#############################################
FROM node:22-alpine AS base

WORKDIR /app

COPY package.json package-lock.json ./


#############################################
# deps-dev: full dependency set (incl. devDependencies)
# Used by the "development" stage, so tools like ESLint and Jest work inside
# the dev container too
# A separate stage, so npm's download cache stays out of the development image
#############################################
FROM base AS deps-dev
RUN npm ci


#############################################
# deps-prod: production-only dependencies
# Used by the "production" stage to keep the final image small
#############################################
FROM base AS deps-prod
RUN npm ci --omit=dev


#############################################
# development: hot-reloading dev server
# This is the target docker-compose.dev.yml builds and runs.
#############################################
FROM base AS development

ENV NODE_ENV=development

COPY --from=deps-dev /app/node_modules ./node_modules
COPY . .

EXPOSE 3000

# `node --watch` restarts the process on file changes; Compose Watch in
# docker-compose.dev.yml copies your edits into the container, which gives you
# live reload.
CMD ["npm", "run", "dev"]


#############################################
# production: minimal, non-root runtime image
# This is the image the deploy pipeline runs on EC2.
#############################################
FROM base AS production

ENV NODE_ENV=production

# Alpine publishes fixes for its system packages, like busybox, before the
# official Node image is rebuilt with them. Upgrading them here keeps a fixed
# vulnerability from blocking the deploy until the base image catches up.
# --no-cache leaves no package index behind in the image.
RUN apk upgrade --no-cache

# The app is started with node directly, so npm, npx, corepack and yarn from
# the base image aren't needed at runtime. Removing them takes their bundled
# dependencies out of the image, which is where every Trivy finding came from.
RUN rm -rf /usr/local/lib/node_modules \
  /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
  /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-*

RUN addgroup -S appgroup && adduser -S appuser -G appgroup

# Only what the app needs at runtime: its dependencies and its code.
# package.json is already here from the base stage. The files stay owned by
# root, so the app can read them but not change them.
COPY --from=deps-prod /app/node_modules ./node_modules
COPY src ./src

USER appuser

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "require('http').get('http://localhost:' + (process.env.PORT || 3000) + '/health', r => process.exit(r.statusCode === 200 ? 0 : 1)).on('error', () => process.exit(1))"

CMD ["node", "src/index.js"]
