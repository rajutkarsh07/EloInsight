# gRPC Design

## Table of Contents
- [Overview](#overview)
- [Protocol Buffers](#protocol-buffers)
- [Service Definitions](#service-definitions)
- [Communication Patterns](#communication-patterns)
- [Error Handling](#error-handling)
- [Best Practices](#best-practices)

## Overview

gRPC is used for exactly one hop: the API gateway calling the Go Analysis
Service. The only contract is `analysis.proto` (service `AnalysisService`).
Users, games and sync are not gRPC services: they live in the gateway
(Prisma) and in the Game Sync service (HTTP with an internal API key).

gRPC was chosen for that hop for:
- **High Performance**: Binary protocol (Protocol Buffers)
- **Type Safety**: Strongly typed contracts
- **Code Generation**: Auto-generate client/server code
- **Streaming**: Support for bi-directional streaming

## Protocol Buffers

### Location
```
backend/analysis-service/proto/analysis.proto   # canonical
backend/api-gateway/proto/analysis.proto        # copy loaded at runtime by the gateway
```
The copy is kept byte-identical by `node scripts/sync-shared-files.mjs`
(CI runs it with `--check`).

## Service Definitions

### Analysis Service

#### analysis.proto
```protobuf
syntax = "proto3";

package analysis;

import "google/protobuf/timestamp.proto";

service AnalysisService {
  // Analysis operations
  rpc AnalyzeGame(AnalyzeGameRequest) returns (stream AnalysisProgress);
  rpc GetAnalysis(GetAnalysisRequest) returns (Analysis);
  rpc AnalyzePosition(AnalyzePositionRequest) returns (PositionAnalysis);
  
  // Batch operations
  rpc BatchAnalyzeGames(BatchAnalyzeGamesRequest) returns (BatchAnalyzeGamesResponse);
}

message AnalyzeGameRequest {
  string game_id = 1;
  int32 depth = 2;
  int32 priority = 3; // 1-10, higher = more priority
}

message AnalysisProgress {
  string job_id = 1;
  string game_id = 2;
  string status = 3; // "queued", "analyzing", "completed", "failed"
  int32 total_positions = 4;
  int32 analyzed_positions = 5;
  int32 current_move = 6;
  string error_message = 7;
}

message GetAnalysisRequest {
  string game_id = 1;
}

message Analysis {
  string id = 1;
  string game_id = 2;
  double accuracy_white = 3;
  double accuracy_black = 4;
  double acpl_white = 5;
  double acpl_black = 6;
  int32 blunders_white = 7;
  int32 blunders_black = 8;
  int32 mistakes_white = 9;
  int32 mistakes_black = 10;
  int32 inaccuracies_white = 11;
  int32 inaccuracies_black = 12;
  int32 performance_rating_white = 13;
  int32 performance_rating_black = 14;
  repeated PositionAnalysis positions = 15;
  google.protobuf.Timestamp analyzed_at = 16;
  int32 analysis_depth = 17;
}

message PositionAnalysis {
  int32 move_number = 1;
  string fen = 2;
  int32 evaluation = 3; // in centipawns
  string best_move = 4;
  string played_move = 5;
  bool is_blunder = 6;
  bool is_mistake = 7;
  bool is_inaccuracy = 8;
  string classification = 9; // "best", "excellent", "good", "inaccuracy", "mistake", "blunder"
  repeated string pv = 10; // Principal variation
}

message AnalyzePositionRequest {
  string fen = 1;
  int32 depth = 2;
  int32 multi_pv = 3; // Number of top moves to return
}

message BatchAnalyzeGamesRequest {
  repeated string game_ids = 1;
  int32 depth = 2;
}

message BatchAnalyzeGamesResponse {
  repeated string job_ids = 1;
  int32 queued_count = 2;
}
```

## Communication Patterns

### Unary RPC
Simple request-response pattern.

```go
// Client
ctx := context.Background()
user, err := client.GetUser(ctx, &pb.GetUserRequest{
    Id: "user-123",
})
```

### Server Streaming
Server sends multiple responses.

```go
// Client
stream, err := client.SyncGames(ctx, &pb.SyncGamesRequest{
    UserId: "user-123",
    Platform: "chess.com",
})

for {
    progress, err := stream.Recv()
    if err == io.EOF {
        break
    }
    fmt.Printf("Progress: %d/%d\n", progress.ProcessedGames, progress.TotalGames)
}
```

### Client Streaming
Client sends multiple requests.

```go
// Client
stream, err := client.BatchCreateGames(ctx)
for _, game := range games {
    stream.Send(&pb.CreateGameRequest{...})
}
response, err := stream.CloseAndRecv()
```

### Bidirectional Streaming
Both client and server send streams.

```go
// Client
stream, err := client.AnalyzeGames(ctx)

go func() {
    for _, gameId := range gameIds {
        stream.Send(&pb.AnalyzeGameRequest{GameId: gameId})
    }
    stream.CloseSend()
}()

for {
    result, err := stream.Recv()
    if err == io.EOF {
        break
    }
    // Process result
}
```

## Error Handling

### gRPC Status Codes
```go
import "google.golang.org/grpc/codes"
import "google.golang.org/grpc/status"

// Return error
return nil, status.Errorf(codes.NotFound, "game not found: %s", gameId)

// Check error
if err != nil {
    st, ok := status.FromError(err)
    if ok {
        switch st.Code() {
        case codes.NotFound:
            // Handle not found
        case codes.InvalidArgument:
            // Handle invalid argument
        }
    }
}
```

### Custom Error Details
```protobuf
message ErrorDetails {
  string code = 1;
  string message = 2;
  map<string, string> metadata = 3;
}
```

```go
st := status.New(codes.InvalidArgument, "validation failed")
st, _ = st.WithDetails(&pb.ErrorDetails{
    Code: "VALIDATION_ERROR",
    Message: "Invalid email format",
    Metadata: map[string]string{
        "field": "email",
    },
})
return st.Err()
```

## Best Practices

### 1. Use Streaming for Long Operations
```protobuf
// Good: Stream progress updates
rpc AnalyzeGame(AnalyzeGameRequest) returns (stream AnalysisProgress);

// Bad: Single response after long wait
rpc AnalyzeGame(AnalyzeGameRequest) returns (Analysis);
```

### 2. Include Pagination
```protobuf
message ListGamesRequest {
  string user_id = 1;
  common.PaginationRequest pagination = 2;
}
```

### 3. Use Timestamps
```protobuf
import "google/protobuf/timestamp.proto";

message Game {
  google.protobuf.Timestamp played_at = 1;
}
```

### 4. Version Your Services
```protobuf
package game.v1;

service GameService {
  // ...
}
```

### 5. Add Metadata
```go
// Client
md := metadata.Pairs(
    "user-id", "123",
    "request-id", "req-456",
)
ctx := metadata.NewOutgoingContext(context.Background(), md)
```

### 6. Implement Timeouts
```go
ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
defer cancel()

response, err := client.GetUser(ctx, request)
```

### 7. Use Interceptors
```go
// Logging interceptor
func loggingInterceptor(
    ctx context.Context,
    req interface{},
    info *grpc.UnaryServerInfo,
    handler grpc.UnaryHandler,
) (interface{}, error) {
    start := time.Now()
    resp, err := handler(ctx, req)
    log.Printf("Method: %s, Duration: %v", info.FullMethod, time.Since(start))
    return resp, err
}
```

## NestJS gRPC Client Implementation

The API Gateway connects to backend gRPC services using NestJS microservices.

### Setup

#### 1. Install Dependencies

```bash
npm install @nestjs/microservices @grpc/grpc-js @grpc/proto-loader
```

#### 2. Project Structure

```
api-gateway/
├── proto/
│   └── analysis.proto       # Shared proto file
├── src/
│   └── analysis/
│       ├── analysis.module.ts
│       ├── analysis.controller.ts
│       ├── analysis-grpc.service.ts   # gRPC client
│       └── dto/
│           └── analysis.dto.ts
```

#### 3. gRPC Client Service

```typescript
import { Injectable, OnModuleInit } from '@nestjs/common';
import { ClientProxyFactory, Transport, ClientGrpc } from '@nestjs/microservices';
import { ConfigService } from '@nestjs/config';
import { Observable, firstValueFrom, timeout } from 'rxjs';
import { join } from 'path';
import { Metadata } from '@grpc/grpc-js';

@Injectable()
export class AnalysisGrpcService implements OnModuleInit {
  private analysisClient: AnalysisServiceClient;
  private grpcClient: ClientGrpc;

  constructor(private configService: ConfigService) {}

  async onModuleInit() {
    const host = this.configService.get('ANALYSIS_SERVICE_HOST', 'localhost');
    const port = this.configService.get('ANALYSIS_SERVICE_PORT', 50051);

    this.grpcClient = ClientProxyFactory.create({
      transport: Transport.GRPC,
      options: {
        package: 'analysis',
        protoPath: join(__dirname, '../../proto/analysis.proto'),
        url: `${host}:${port}`,
        loader: {
          keepCase: false,  // Convert to camelCase
          longs: Number,
          enums: Number,
          defaults: true,
          oneofs: true,
        },
      },
    }) as ClientGrpc;

    this.analysisClient = this.grpcClient.getService('AnalysisService');
  }

  // Unary call with auth propagation
  async analyzePosition(request: AnalyzePositionRequest, userId?: string) {
    const metadata = new Metadata();
    if (userId) metadata.set('x-user-id', userId);

    return firstValueFrom(
      this.analysisClient.analyzePosition(request, metadata).pipe(
        timeout(60000),
      ),
    );
  }

  // Server streaming
  analyzeGameStream(request: AnalyzeGameRequest): Observable<GameAnalysisProgress> {
    return this.analysisClient.analyzeGameStream(request);
  }
}
```

### Auth Propagation

Pass authentication context via gRPC metadata:

```typescript
private createMetadata(userId?: string, requestId?: string): Metadata {
  const metadata = new Metadata();
  if (userId) {
    metadata.set('x-user-id', userId);
  }
  if (requestId) {
    metadata.set('x-request-id', requestId);
  }
  metadata.set('x-client', 'api-gateway');
  return metadata;
}
```

### Error Handling

Map gRPC status codes to HTTP exceptions:

```typescript
import { status } from '@grpc/grpc-js';
import { HttpException, HttpStatus } from '@nestjs/common';

private handleGrpcError(error: any): never {
  const grpcStatus = error.code || status.UNKNOWN;

  const statusMap: Record<number, HttpStatus> = {
    [status.INVALID_ARGUMENT]: HttpStatus.BAD_REQUEST,
    [status.NOT_FOUND]: HttpStatus.NOT_FOUND,
    [status.UNAVAILABLE]: HttpStatus.SERVICE_UNAVAILABLE,
    [status.DEADLINE_EXCEEDED]: HttpStatus.GATEWAY_TIMEOUT,
    [status.RESOURCE_EXHAUSTED]: HttpStatus.TOO_MANY_REQUESTS,
    [status.INTERNAL]: HttpStatus.INTERNAL_SERVER_ERROR,
  };

  throw new HttpException(
    { message: error.details || 'Service error' },
    statusMap[grpcStatus] || HttpStatus.INTERNAL_SERVER_ERROR,
  );
}
```

### Streaming with SSE

Expose gRPC streams as Server-Sent Events:

```typescript
@Sse()
@Post('game/:gameId/stream')
analyzeGameStream(
  @Param('gameId') gameId: string,
  @Body() dto: AnalyzeGameDto,
): Observable<MessageEvent> {
  return this.analysisService.analyzeGameStream({
    gameId,
    pgn: dto.pgn,
  }).pipe(
    map((progress) => ({
      data: {
        currentMove: progress.currentMove,
        totalMoves: progress.totalMoves,
        status: progress.status,
      },
    } as MessageEvent)),
    catchError((err) => of({
      data: { error: err.message },
    } as MessageEvent)),
  );
}
```

### Service Configuration

Environment variables in `.env`:

```bash
# gRPC Services
ANALYSIS_SERVICE_HOST=localhost
ANALYSIS_SERVICE_PORT=50051
ANALYSIS_TIMEOUT_MS=60000
```

### Testing gRPC Connections

```bash
# Test with grpcurl
grpcurl -plaintext localhost:50051 list
grpcurl -plaintext localhost:50051 analysis.AnalysisService/HealthCheck

# Test with curl through API Gateway
curl -X GET http://localhost:14000/api/v1/analysis/health
```

### Service Communication Flow

```
┌─────────────────┐     REST/SSE      ┌─────────────────┐
│                 │◄─────────────────►│                 │
│    Frontend     │                   │   API Gateway   │
│  (React/Vite)   │                   │    (NestJS)     │
│                 │                   │                 │
└─────────────────┘                   └────────┬────────┘
                                               │
                                               │ gRPC
                                               │
                    ┌──────────────────────────┼──────────────────────────┐
                    │                          │                          │
                    ▼                          ▼                          ▼
           ┌─────────────────┐      ┌─────────────────┐      ┌─────────────────┐
           │                 │      │                 │      │                 │
           │ Analysis Service│      │ Game Sync       │      │ PostgreSQL /    │
           │     (Go)        │      │ Service (NestJS)│      │ Redis           │
           │                 │      │                 │      │                 │
           └────────┬────────┘      └────────┬────────┘      └────────┬────────┘
                    │                        │                        │
                    │                        │                        │
                    ▼                        ▼                        ▼
           ┌─────────────────┐      ┌─────────────────┐      ┌─────────────────┐
           │   Stockfish     │      │   Chess.com     │      │ (Prisma, BullMQ)│
           │                 │      │   Lichess APIs  │      │                 │
           └─────────────────┘      └─────────────────┘      └─────────────────┘
```

---

**Related Documentation:**
- [Stockfish Integration](stockfish-integration.md) - Analysis service details
- [Game Sync](game-sync.md) - Game sync service
- [API Design](api-design.md) - REST API specifications

