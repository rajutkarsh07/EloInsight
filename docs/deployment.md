# Deployment Guide

## Table of Contents
- [Local Development](#local-development)
- [Docker Deployment](#docker-deployment)
- [Production Deployment](#production-deployment)
- [Monitoring](#monitoring)
- [Troubleshooting](#troubleshooting)

## Local Development

For the full walkthrough see [local-setup.md](local-setup.md). In short:

### Prerequisites
- Docker with Compose v2 (`docker compose version`)
- For running services outside Docker: Node.js 20+, Go 1.21+, Stockfish

### Setup Steps

```bash
git clone https://github.com/rajutkarsh07/EloInsight.git
cd EloInsight
cp .env.example .env        # then fill in OAuth and JWT secrets
make dev                    # docker-compose.dev.yml: everything with hot reload
```

`make dev` starts PostgreSQL, Redis, a one-shot `db-migrate` container
(applies the Prisma schema and seeds an empty database), the API gateway,
Game Sync, the Analysis Service, the frontend and the admin panel.

| Service | URL |
|---|---|
| Frontend | http://localhost:13000 |
| Admin panel | http://localhost:13001 |
| API Gateway | http://localhost:14000/api/v1 (Swagger UI: http://localhost:14000/api/docs) |
| Game Sync | http://localhost:14002 (internal) |
| Analysis Service | localhost:50051 (gRPC) |

To run a service on the host instead, start only the infrastructure with
`make dev-infra` and run e.g. `npm run start:dev` in `backend/api-gateway`.

## Docker Deployment

### Docker Compose

The production stack is defined in [`docker-compose.yml`](../docker-compose.yml):
`postgres`, `redis`, `db-migrate` (a one-shot container that applies the
Prisma schema before the services start), `api-gateway`, `game-sync`,
`analysis-service`, `frontend` and `admin`, all on one bridge network with
health checks. Configure it through `.env` (see `.env.example`); at minimum
set the database password, `JWT_SECRET`, `JWT_REFRESH_SECRET`,
`INTERNAL_API_KEY`, `FRONTEND_URL`, `CORS_ORIGIN` and the OAuth credentials.

### Build & Run

```bash
# Build all services
docker compose build

# Start all services
docker compose up -d

# View logs
docker compose logs -f

# Stop all services
docker compose down
```

## Production Deployment

### Kubernetes Deployment

**namespace.yaml**:
```yaml
apiVersion: v1
kind: Namespace
metadata:
  name: eloinsight
```

**postgres-deployment.yaml**:
```yaml
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: postgres
  namespace: eloinsight
spec:
  serviceName: postgres
  replicas: 1
  selector:
    matchLabels:
      app: postgres
  template:
    metadata:
      labels:
        app: postgres
    spec:
      containers:
      - name: postgres
        image: postgres:15-alpine
        env:
        - name: POSTGRES_DB
          value: eloinsight
        - name: POSTGRES_PASSWORD
          valueFrom:
            secretKeyRef:
              name: db-secret
              key: password
        ports:
        - containerPort: 5432
        volumeMounts:
        - name: postgres-storage
          mountPath: /var/lib/postgresql/data
  volumeClaimTemplates:
  - metadata:
      name: postgres-storage
    spec:
      accessModes: ["ReadWriteOnce"]
      resources:
        requests:
          storage: 20Gi
```

**api-gateway-deployment.yaml**:
```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: api-gateway
  namespace: eloinsight
spec:
  replicas: 3
  selector:
    matchLabels:
      app: api-gateway
  template:
    metadata:
      labels:
        app: api-gateway
    spec:
      containers:
      - name: api-gateway
        image: eloinsight/api-gateway:latest
        ports:
        - containerPort: 14000
        env:
        - name: NODE_ENV
          value: production
        - name: DATABASE_URL
          valueFrom:
            secretKeyRef:
              name: app-secrets
              key: database-url
        resources:
          requests:
            memory: "256Mi"
            cpu: "250m"
          limits:
            memory: "512Mi"
            cpu: "500m"
        livenessProbe:
          httpGet:
            path: /health
            port: 14000
          initialDelaySeconds: 30
          periodSeconds: 10
        readinessProbe:
          httpGet:
            path: /health
            port: 14000
          initialDelaySeconds: 10
          periodSeconds: 5
---
apiVersion: v1
kind: Service
metadata:
  name: api-gateway
  namespace: eloinsight
spec:
  selector:
    app: api-gateway
  ports:
  - port: 14000
    targetPort: 14000
  type: ClusterIP
```

**ingress.yaml**:
```yaml
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: eloinsight-ingress
  namespace: eloinsight
  annotations:
    cert-manager.io/cluster-issuer: letsencrypt-prod
    nginx.ingress.kubernetes.io/ssl-redirect: "true"
spec:
  ingressClassName: nginx
  tls:
  - hosts:
    - api.eloinsight.dev
    - eloinsight.dev
    secretName: eloinsight-tls
  rules:
  - host: api.eloinsight.dev
    http:
      paths:
      - path: /
        pathType: Prefix
        backend:
          service:
            name: api-gateway
            port:
              number: 14000
  - host: eloinsight.dev
    http:
      paths:
      - path: /
        pathType: Prefix
        backend:
          service:
            name: frontend
            port:
              number: 80
```

### Deploy to Kubernetes

```bash
# Create namespace
kubectl apply -f k8s/namespace.yaml

# Create secrets
kubectl create secret generic app-secrets \
  --from-literal=jwt-secret=$JWT_SECRET \
  --from-literal=database-url=$DATABASE_URL \
  -n eloinsight

# Deploy services
kubectl apply -f k8s/

# Check status
kubectl get pods -n eloinsight
kubectl get services -n eloinsight

# View logs
kubectl logs -f deployment/api-gateway -n eloinsight
```

## Monitoring

### Prometheus & Grafana

**prometheus.yml**:
```yaml
global:
  scrape_interval: 15s

scrape_configs:
  - job_name: 'api-gateway'
    static_configs:
      - targets: ['api-gateway:14000']
  
  - job_name: 'analysis-engine'
    static_configs:
      - targets: ['analysis-engine:5001']
```

### Health Checks

```typescript
@Get('health')
async healthCheck() {
  return {
    status: 'ok',
    timestamp: new Date(),
    uptime: process.uptime(),
    services: {
      database: await this.checkDatabase(),
      redis: await this.checkRedis(),
      queue: await this.checkQueue(),
    }
  };
}
```

### Logging

```typescript
import { Logger } from '@nestjs/common';

const logger = new Logger('AppName');

logger.log('Info message');
logger.error('Error message', trace);
logger.warn('Warning message');
logger.debug('Debug message');
```

## Troubleshooting

### Common Issues

**Database Connection Failed**:
```bash
# Check database is running
docker ps | grep postgres

# Check connection
psql -h localhost -U postgres -d eloinsight

# Check logs
docker logs postgres
```

**Redis Connection Failed**:
```bash
# Test connection
redis-cli ping

# Check logs
docker logs redis
```

**Service Won't Start**:
```bash
# Check logs
docker compose logs service-name

# Rebuild
docker compose build service-name
docker compose up -d service-name
```

**High Memory Usage**:
```bash
# Check resource usage
docker stats

# Limit resources in docker-compose.yml
services:
  api-gateway:
    deploy:
      resources:
        limits:
          memory: 512M
```

---

**Next Steps**: See [roadmap.md](roadmap.md) for future plans.
