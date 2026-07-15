FROM node:24.17.0-bookworm-slim AS base

WORKDIR /app

FROM base AS development-dependencies

COPY package.json package-lock.json ./
RUN npm ci

FROM development-dependencies AS build

COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

FROM base AS production-dependencies

ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

FROM base AS runtime

ENV NODE_ENV=production

COPY --from=production-dependencies --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json ./package.json
COPY --chown=node:node drizzle ./drizzle
COPY --chown=node:node content ./content
COPY --chown=node:node schemas ./schemas

USER node

CMD ["node", "dist/processes/web/main.js"]
