# syntax=docker/dockerfile:1
# Sentinel dashboard image (Requirements 12.1, 12.6, 12.9, 11.1).
# Stage 1 builds the Vite app. The Clerk publishable key is public by design (it ends up in the
# JS bundle) and is passed as a build argument: compose maps it from the repository .env.
# Stage 2 serves the build with nginx and proxies /api (including the /api/ws WebSocket) to the
# backend on the same origin. No secret is used or stored in either stage.
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
ARG VITE_CLERK_PUBLISHABLE_KEY=""
ENV VITE_CLERK_PUBLISHABLE_KEY=$VITE_CLERK_PUBLISHABLE_KEY
RUN npm run build

FROM nginx:1.27-alpine
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 80
HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 \
    CMD wget -q -O /dev/null http://127.0.0.1/healthz || exit 1
