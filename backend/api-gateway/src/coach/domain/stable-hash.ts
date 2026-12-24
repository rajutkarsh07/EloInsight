import { createHash } from 'crypto';

/** JSON with object keys sorted at every level, so equal data always serialises identically. */
export function stableStringify(value: unknown): string {
    return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(sortKeys);
    if (value && typeof value === 'object') {
        return Object.keys(value as Record<string, unknown>)
            .sort()
            .reduce<Record<string, unknown>>((acc, key) => {
                const v = (value as Record<string, unknown>)[key];
                if (v !== undefined) acc[key] = sortKeys(v);
                return acc;
            }, {});
    }
    return value;
}

export function sha256Hex(text: string): string {
    return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function stableHash(value: unknown): string {
    return sha256Hex(stableStringify(value));
}
