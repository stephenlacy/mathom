# syntax=docker.io/docker/dockerfile:1
# build context: repo root (pnpm workspace with a single root lockfile)

FROM node:26-alpine

RUN npm install -g pnpm@10.28.1

WORKDIR /app

COPY pnpm-workspace.yaml pnpm-lock.yaml ./
COPY dashboard/package.json ./dashboard/
COPY mcx/package.json ./mcx/
RUN pnpm install --frozen-lockfile --filter web

WORKDIR /app/dashboard

COPY dashboard/src ./src
COPY dashboard/migrations ./migrations
COPY dashboard/public ./public
COPY dashboard/drizzle.config.ts .
COPY dashboard/next.config.ts .
COPY dashboard/tsconfig.json .
COPY dashboard/postcss.config.mjs .

ENV NEXT_TELEMETRY_DISABLED=1
