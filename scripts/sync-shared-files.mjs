#!/usr/bin/env node
/**
 * Keeps files that must be byte-identical across services in sync.
 *
 *   node scripts/sync-shared-files.mjs          # copy canonical -> copies
 *   node scripts/sync-shared-files.mjs --check  # exit 1 if any copy drifted (CI)
 *
 * Canonical sources:
 *   - Prisma schema: backend/database/prisma/schema.prisma
 *     (each NestJS service needs a local copy for `prisma generate` inside its
 *      own Docker build context)
 *   - gRPC proto:    backend/analysis-service/proto/analysis.proto
 *     (the API gateway loads it at runtime with @grpc/proto-loader)
 */
import { copyFileSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const SHARED = [
    {
        source: 'backend/database/prisma/schema.prisma',
        copies: [
            'backend/api-gateway/prisma/schema.prisma',
            'backend/game-sync-service/prisma/schema.prisma',
        ],
    },
    {
        source: 'backend/analysis-service/proto/analysis.proto',
        copies: ['backend/api-gateway/proto/analysis.proto'],
    },
];

const check = process.argv.includes('--check');
let drift = 0;

for (const { source, copies } of SHARED) {
    const src = join(root, source);
    const expected = readFileSync(src);
    for (const copy of copies) {
        const dst = join(root, copy);
        let actual = null;
        try {
            actual = readFileSync(dst);
        } catch {
            /* missing copy */
        }
        if (actual && expected.equals(actual)) continue;

        if (check) {
            drift++;
            console.error(`✗ ${relative(root, dst)} differs from ${source}`);
        } else {
            copyFileSync(src, dst);
            console.log(`✓ updated ${relative(root, dst)}`);
        }
    }
}

if (check) {
    if (drift > 0) {
        console.error(`\n${drift} shared file(s) out of sync. Run: node scripts/sync-shared-files.mjs`);
        process.exit(1);
    }
    console.log('All shared files are in sync.');
}
