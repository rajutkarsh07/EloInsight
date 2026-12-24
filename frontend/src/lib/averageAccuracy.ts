export interface AccuracyGame {
    whitePlayer: string;
    analysis?: { accuracyWhite: number | null; accuracyBlack: number | null } | null;
}

/**
 * Average of the user's own accuracy across analyzed games, or null when no
 * game has a usable accuracy (callers render a placeholder instead of NaN).
 * The user is White when any of their usernames matches the white player.
 */
export function averageUserAccuracy(
    games: AccuracyGame[],
    usernames: (string | null | undefined)[],
): number | null {
    const names = usernames.filter((u): u is string => !!u).map(u => u.toLowerCase());
    let sum = 0;
    let count = 0;
    for (const game of games) {
        if (!game.analysis) continue;
        const isUserWhite = names.includes(game.whitePlayer.toLowerCase());
        const raw = isUserWhite ? game.analysis.accuracyWhite : game.analysis.accuracyBlack;
        if (raw === null || raw === undefined) continue;
        const acc = Number(raw); // the API may serialize Decimal columns as strings
        if (!Number.isFinite(acc)) continue;
        sum += acc;
        count++;
    }
    return count > 0 ? sum / count : null;
}
