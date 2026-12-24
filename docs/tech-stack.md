# Tech Stack

## Table of Contents
- [Overview](#overview)
- [Frontend Technologies](#frontend-technologies)
- [Backend Technologies](#backend-technologies)
- [Infrastructure](#infrastructure)
- [Development Tools](#development-tools)
- [Why These Choices](#why-these-choices)

## Overview

EloInsight uses a modern, polyglot tech stack optimized for performance, developer experience, and scalability.

## Frontend Technologies

### Core Framework
**React 19**
- Component-based architecture
- Hooks for state management
- Concurrent rendering
- Server components ready

**TypeScript 5.0+**
- Type safety
- Better IDE support
- Reduced runtime errors
- Self-documenting code

### UI Framework
**TailwindCSS**
- Utility-first CSS framework
- Highly customizable
- No CSS files needed
- Dark theme built-in

**Why TailwindCSS?**
- ✅ Faster development with utility classes
- ✅ Smaller bundle size (purges unused CSS)
- ✅ Easy dark mode support
- ✅ Consistent design system

### Component Libraries
**Lucide React**
- Beautiful icon library
- Tree-shakeable
- Consistent design

**Sonner**
- Toast notifications
- Beautiful animations
- Import feedback (puzzle CSV import success/failure)
- Easy to use

### State Management
**React Context + Hooks**
- Built-in React state management
- AuthContext for authentication
- GamesContext for game data caching
- No external dependencies needed

**Why not Redux?**
- App complexity doesn't require it
- Context + hooks sufficient for our needs
- Less boilerplate code

### Data Visualization
**Recharts**
- React-based charts
- Responsive and customizable
- Good performance
- TypeScript support

**Alternative Considered**: Chart.js, D3.js (too complex for our needs)

### Chess Components
**react-chessboard**
- Interactive chessboard
- Drag and drop moves
- Position validation
- Customizable pieces
- Used for: Game analysis, Puzzles, Memory Training

**chess.js**
- Move validation
- Game state management
- PGN parsing
- FEN support
- Used for: Game analysis, Puzzle move validation

### Build Tools
**Vite**
- Lightning-fast HMR
- Optimized builds
- Plugin ecosystem
- TypeScript support

### Testing
**Vitest**
- Fast unit testing
- Compatible with Vite
- Jest-compatible API

**React Testing Library**
- User-centric testing
- Best practices enforced

Tests run in jsdom (`npm test`); there are no browser E2E tests yet.

## Backend Technologies

### API Gateway (NestJS)
**NestJS 10 + TypeScript**: the only backend the browser talks to.
- Auth: JWT (`@nestjs/jwt`, Passport), Lichess OAuth with PKCE, Google OAuth
- Rate limiting with `@nestjs/throttler`; Swagger docs with `@nestjs/swagger`
- Prisma ORM for PostgreSQL
- BullMQ (on Redis) for the game-analysis queue and its in-process worker
- `@grpc/grpc-js` + `@grpc/proto-loader` to call the Analysis Service
- Jest + ts-jest for tests, ESLint 9 + typescript-eslint for linting

### Game Sync Service (NestJS)
**NestJS + TypeScript**
- `@nestjs/schedule` cron sync (`SYNC_CRON`, every 6 hours by default)
- Chess.com public API and Lichess API clients with rate limiting and retries
- Prisma ORM; internal HTTP API guarded by a shared `INTERNAL_API_KEY`

### Analysis Service (Go)
**Go + gRPC**
- gRPC server (`google.golang.org/grpc`) defined in `proto/analysis.proto`
- A pool of Stockfish processes driven over UCI
- `notnil/chess` for move generation, `zap` for logging
- Stateless: results are returned to the gateway, which persists them

**Why Go?**
- Cheap concurrency for driving many engine processes
- Small static binaries in the Docker image

There is no Python service: the statistics and insights the old docs
attributed to a "Metadata Service" are computed in the API gateway.

## Infrastructure

### Database
**PostgreSQL 16**
- Schema and migrations in `backend/database/prisma` (Prisma)
- Users, linked accounts, games, analyses, per-move evaluations, jobs

### Cache and Queues
**Redis 7**
- BullMQ queue for game analysis (requires `maxmemory-policy noeviction`)
- OAuth `state` values and one-time login codes, shared across gateway instances
- AI coach cache and dedup locks

There is no separate message broker such as RabbitMQ.

### Chess Engine

**Stockfish 16**
- World's strongest open-source engine
- UCI protocol
- Multi-threaded
- Configurable depth

**Configuration**:
```
setoption name Threads value 4
setoption name Hash value 2048
setoption name MultiPV value 3
```

## Development Tools

### Version Control
**Git + GitHub**
- Source control
- Issue tracking
- Pull requests
- Actions (CI/CD)

### Containerization
**Docker**
- Consistent environments
- Easy deployment
- Service isolation

**Docker Compose**
- Multi-container orchestration
- Local development
- Service dependencies

### API Documentation
**OpenAPI/Swagger**
- Auto-generated docs
- Interactive testing
- Client generation

**Postman**
- API testing
- Collection sharing
- Environment management

### Code Quality

**ESLint + Prettier** (Frontend)
```json
{
  "extends": [
    "eslint:recommended",
    "plugin:@typescript-eslint/recommended",
    "plugin:react/recommended",
    "prettier"
  ]
}
```

**golangci-lint** (Go services)
```yaml
linters:
  enable:
    - gofmt
    - golint
    - govet
    - errcheck
    - staticcheck
```


### Monitoring & Logging

**Prometheus**
- Metrics collection
- Time-series database
- Alerting rules

**Grafana**
- Visualization dashboards
- Alert management
- Data exploration

**ELK Stack** (Optional)
- Elasticsearch: Log storage
- Logstash: Log processing
- Kibana: Log visualization

### CI/CD

**GitHub Actions**
```yaml
name: CI/CD Pipeline
on: [push, pull_request]
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v3
      - name: Run tests
        run: npm test
  
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Build Docker images
        run: docker compose build
```

## Why These Choices

### Performance
- **Go** for CPU-intensive analysis
- **Redis** for fast caching
- **PostgreSQL** for reliable data storage
- **Vite** for fast development builds

### Developer Experience
- **TypeScript** everywhere possible
- **Hot reload** in all services
- **Auto-generated** API docs
- **Type-safe** gRPC communication

### Scalability
- **Microservices** for independent scaling
- **Message queues** for async processing
- **Horizontal scaling** ready
- **Stateless services**

### Cost Efficiency
- **Open source** everything
- **Self-hosted** option
- **Efficient** resource usage
- **Cloud-agnostic** design

### Community & Support
- All technologies have:
  - Active communities
  - Good documentation
  - Regular updates
  - Security patches

## Technology Comparison

### Frontend Framework
| Framework | Pros | Cons | Choice |
|-----------|------|------|--------|
| React | Large ecosystem, flexible | Boilerplate | ✅ Chosen |
| Vue | Easy to learn, lightweight | Smaller ecosystem | ❌ |
| Angular | Full framework, TypeScript | Steep learning curve | ❌ |

### Backend Language
| Language | Pros | Cons | Choice |
|----------|------|------|--------|
| TypeScript | Type safety, familiar | Not as fast as Go | ✅ API Gateway |
| Go | Fast, concurrent | Verbose | ✅ Analysis |
| Python | Great for data | Slower | ❌ |
| Rust | Fastest, safe | Steep learning curve | ❌ |

### Database
| Database | Pros | Cons | Choice |
|----------|------|------|--------|
| PostgreSQL | Robust, JSON support | Setup complexity | ✅ Chosen |
| MongoDB | Flexible schema | No transactions | ❌ |
| MySQL | Popular, fast | Limited JSON | ❌ |

---

**Next Steps**: See [api-design.md](api-design.md) for API specifications.
