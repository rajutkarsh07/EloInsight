# Architecture Overview

## Table of Contents
- [Introduction](#introduction)
- [System Architecture](#system-architecture)
- [Services](#services)
- [Data Flow](#data-flow)
- [Cross-Cutting Concerns](#cross-cutting-concerns)
- [Scalability Considerations](#scalability-considerations)

## Introduction

EloInsight is a small set of services behind a single API gateway: two
React single-page apps, two NestJS services, one Go analysis service, and
PostgreSQL + Redis. This document describes what is in the repository today.

| Component | Tech | Port (host) | Source |
|---|---|---|---|
| Frontend | React 19, Vite 7, TailwindCSS, React Router 7 | `13000` | `frontend/` |
| Admin panel | React 19, Vite 7, TailwindCSS | `13001` | `admin/` |
| API Gateway | NestJS (TypeScript), Prisma | `14000` (prefix `/api/v1`) | `backend/api-gateway/` |
| Game Sync Service | NestJS (TypeScript), Prisma, `@nestjs/schedule` | `14002` | `backend/game-sync-service/` |
| Analysis Service | Go, gRPC, Stockfish | `50051` (gRPC) | `backend/analysis-service/` |
| Database | PostgreSQL 16, schema managed with Prisma | `5432` (`15432` in the dev stack) | `backend/database/` |
| Cache / queues | Redis 7 (BullMQ) | `6379` (`16379` in the dev stack) | n/a |

There is no separate user service, metadata service, message broker
(RabbitMQ) or WebSocket server. Authentication and users live in the API
gateway, background analysis runs on a BullMQ queue stored in Redis, and live
progress is streamed to the browser with Server-Sent Events (SSE).

## System Architecture

```
          ┌───────────────────────┐        ┌───────────────────────┐
          │  Frontend (React 19)  │        │  Admin panel (React)  │
          │  :13000               │        │  :13001               │
          └───────────┬───────────┘        └───────────┬───────────┘
                      │     REST + SSE (JSON, JWT)      │
                      └────────────────┬────────────────┘
                                       ▼
                    ┌─────────────────────────────────────┐
                    │        API Gateway (NestJS)         │
                    │        :14000  /api/v1              │
                    │  auth (JWT, Lichess/Google OAuth)   │
                    │  users · games · analysis queue +   │
                    │  worker · AI coach · admin          │
                    └──────┬──────────────────┬───────────┘
        HTTP + internal    │                  │ gRPC
        API key            ▼                  ▼
          ┌─────────────────────────┐  ┌─────────────────────────┐
          │  Game Sync (NestJS)     │  │  Analysis Service (Go)  │
          │  :14002                 │  │  :50051                 │
          │  cron + on-demand sync  │  │  Stockfish engine pool  │
          └───────┬─────────────────┘  └─────────────────────────┘
                  │  Chess.com / Lichess APIs
                  ▼
          ┌─────────────────────────┐  ┌─────────────────────────┐
          │  PostgreSQL             │  │  Redis                  │
          │  users, linked accounts,│  │  BullMQ analysis queue, │
          │  games, analyses, jobs  │  │  OAuth state, one-time  │
          │  (gateway + game sync)  │  │  login codes, coach     │
          └─────────────────────────┘  │  cache and locks        │
                                       └─────────────────────────┘
```

External services: `api.chess.com` (public API), `lichess.org` (OAuth and
game export), Google OAuth, and an optional LLM provider for the AI coach.

## Services

### Frontend (`frontend/`)
- React 19 + TypeScript, built with Vite, styled with TailwindCSS.
- Routing with React Router 7 (`src/routes/index.tsx`, `useRoutes`).
- State in React Context (`AuthContext`, `GamesContext`); there is no Redux.
- All API calls go through one axios client (`src/services/apiClient.ts`).
  It attaches the JWT, refreshes it once on a 401 (shared by concurrent
  requests) and retries the request a single time. The API base URL comes
  from `VITE_API_URL` (`src/config.ts`).
- Chess UI with `react-chessboard` + `chess.js`, charts with Recharts.
- An `ErrorBoundary` wraps the app and each routed page.
- Tests: Vitest + React Testing Library (jsdom).

### Admin panel (`admin/`)
A separate React/Vite app for administrators (dashboard, users, games). It
uses the gateway's `/admin/*` routes, which require a JWT with the `ADMIN`
role.

### API Gateway (`backend/api-gateway/`)
The only backend the browser talks to.

| Module | Responsibility |
|---|---|
| `auth` | JWT access and refresh tokens; Lichess (PKCE) and Google OAuth. OAuth `state` and one-time login codes are stored in Redis (`OAuthStateStore`). After OAuth the browser receives only a single-use code, which the SPA exchanges for tokens with `POST /auth/exchange`. Roles (`USER`, `ADMIN`) enforced by guards. |
| `users` | `GET /users/me`, `PATCH /users/profile` (Chess.com username changes are validated against Chess.com and limited to 2), dashboard and statistics. |
| `games` | Game lists (stored games, live Chess.com/Lichess games, imported PGN), PGN import, and `POST /games/sync`, which asks Game Sync to sync every linked account of the user. |
| `analysis` | Position and game analysis over gRPC. Game analyses are BullMQ jobs processed by an in-process worker (`analysis-queue.service.ts`): deduplicated per game, retried on transient failures, mirrored in `analysis_jobs` rows and persisted to PostgreSQL. SSE endpoints stream progress. |
| `coach` | AI move explanations grounded in engine facts, with caching, dedup locks, usage limits and a circuit breaker. |
| `admin` | Admin-only management and statistics endpoints. |

Gateway-wide: `@nestjs/throttler` rate limiting, request validation, and
Swagger docs.

### Game Sync Service (`backend/game-sync-service/`)
- Fetches games for every linked, sync-enabled account from the Chess.com
  public API and the Lichess API, with per-platform rate limiting and retries.
- Runs on a cron schedule (`SYNC_CRON`, default every 6 hours) and on demand.
- Its HTTP API (`/sync/user/:id`, `/sync/account/:id`, `/sync/status/:id`,
  `/sync/scheduled`) is internal. Every route requires the shared
  `INTERNAL_API_KEY` in the `x-internal-api-key` header and is refused when
  the key is not configured. `/health` is public.
- Writes games and sync jobs to PostgreSQL via Prisma, de-duplicating games
  by platform and external id.

### Analysis Service (`backend/analysis-service/`)
- Go gRPC server defined in `proto/analysis.proto`: `AnalyzePosition`,
  `AnalyzePositionStream`, `AnalyzeGame`, `AnalyzeGameStream`,
  `GetBestMoves`, `HealthCheck`.
- Keeps a pool of Stockfish processes and a position-evaluation cache, and
  computes accuracy, ACPL, move classifications (brilliant to blunder),
  opening-book moves and performance ratings.
- Stateless: it never touches the database; the gateway stores results.

### Database (`backend/database/`)
The canonical Prisma schema (`prisma/schema.prisma`) and its SQL migrations.
Each NestJS service keeps a byte-identical copy of the schema for its own
`prisma generate`. `node scripts/sync-shared-files.mjs` refreshes the copies
(and the gRPC proto copy), and CI fails if any of them drift. See
[database-design.md](database-design.md).

## Data Flow

### Sign in with Lichess or Google
```
SPA ──GET /auth/{lichess|google}/login──► Gateway ──302──► provider
provider ──callback?code&state──► Gateway
    validate the single-use state, exchange the code, find or create the user,
    store the tokens under a one-time login code (60 s TTL)
Gateway ──302 /auth/callback?code=…──► SPA ──POST /auth/exchange──► tokens
```
Tokens never appear in a URL.

### Game sync
```
SPA ──POST /games/sync──► Gateway ──POST /sync/user/:id (internal key)──► Game Sync
Game Sync ──► Chess.com / Lichess APIs ──► upsert games in PostgreSQL
(Game Sync also runs the same sync for all accounts on its cron schedule)
```

### Game analysis
```
SPA ──POST /analysis/game/:id──► Gateway
    validate the PGN, enqueue a BullMQ job (one per game), analysis_jobs row = queued
Gateway worker ──gRPC AnalyzeGame──► Analysis Service (Stockfish)
Gateway worker ──► store the analysis and per-move evaluations, job = completed
SPA ◄── the result (a synchronous request waits for the job), or it polls
        GET /analysis/game/:id/status and then GET /analysis/game/:id
```

## Cross-Cutting Concerns

- **Authentication**: short-lived JWT access tokens plus refresh tokens; a
  role guard on admin routes; a shared internal API key between the gateway
  and Game Sync.
- **Rate limiting**: a global throttler in the gateway with stricter limits on
  sensitive routes (admin login, `/auth/exchange`); per-platform rate limiters
  in Game Sync.
- **Resilience**: BullMQ retries with backoff for analysis jobs; retry with
  backoff for platform APIs; a circuit breaker and fallbacks in the AI coach.
- **Health checks**: `GET /api/v1/analysis/health` on the gateway,
  `GET /health` on Game Sync, and the gRPC health probe on the Analysis
  Service, all used by the Docker health checks.

## Scalability Considerations

- Apart from Redis-backed state (OAuth state, queues), the gateway is
  stateless, so several instances can run behind a load balancer.
- Analysis throughput scales with `ANALYSIS_WORKER_CONCURRENCY` in the
  gateway, the Stockfish pool size (`WORKER_POOL_SIZE`) in the Analysis
  Service, or more Analysis Service instances.
- Game Sync processes accounts in batches (`SYNC_BATCH_SIZE`) and respects
  each platform's rate limits.
- Redis must run with `maxmemory-policy noeviction` so queued jobs are never
  evicted.

See also: [system-design.md](system-design.md), [services.md](services.md),
[grpc-design.md](grpc-design.md) and [local-setup.md](local-setup.md).
