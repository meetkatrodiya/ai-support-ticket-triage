# syntax=docker/dockerfile:1

# --- Build: compile TypeScript ----------------------------------------------
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

# --- Runtime: production dependencies, compiled code and migrations only ----
FROM node:24-alpine AS runtime
ENV NODE_ENV=production
ENV APP_VERSION=1.0.0
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY drizzle ./drizzle

# Run as the image's unprivileged user, not root.
USER node
EXPOSE 3000

# The same image runs the api, the worker and migrations; compose picks the command.
CMD ["node", "dist/api/server.js"]
