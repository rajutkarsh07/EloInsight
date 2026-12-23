// Extract destination square from SAN notation (e.g., "Nf3" -> "f3", "e4" -> "e4", "Qxd5" -> "d5")
// Note: For castling, this returns undefined - castling is handled separately
export const extractDestinationSquare = (san: string): string | undefined => {
    if (!san) return undefined;

    // Castling doesn't have a simple destination square
    if (san === 'O-O' || san === 'O-O-O') {
        return undefined; // Will be handled separately
    }

    // Remove check/checkmate symbols and promotion piece (but keep the destination)
    // e.g., "h8=Q+" -> "h8", "exd8=Q#" -> "d8"
    const cleaned = san.replace(/[+#]/g, '').replace(/=[QRBN]/, '');
    // Match the last two characters that form a valid square (letter a-h + number 1-8)
    const match = cleaned.match(/([a-h][1-8])$/);
    return match ? match[1] : undefined;
};

// Parse FEN to get piece positions as a map: square -> piece
export const parseFenToSquares = (fen: string): Record<string, string> => {
    const pieces: Record<string, string> = {};
    const [position] = fen.split(' ');
    const rows = position.split('/');

    for (let rowIdx = 0; rowIdx < 8; rowIdx++) {
        const row = rows[rowIdx];
        let colIdx = 0;
        for (const char of row) {
            if (char >= '1' && char <= '8') {
                colIdx += parseInt(char);
            } else {
                const square = String.fromCharCode(97 + colIdx) + (8 - rowIdx);
                pieces[square] = char;
                colIdx++;
            }
        }
    }
    return pieces;
};

// Find the source square by comparing two FENs (before and after a move)
export const findSourceSquare = (fenBefore: string, fenAfter: string, destinationSquare: string | undefined, playedMove?: string): string | undefined => {
    if (!fenBefore || !fenAfter || !destinationSquare) return undefined;

    const before = parseFenToSquares(fenBefore);
    const after = parseFenToSquares(fenAfter);

    // Handle castling first (O-O or O-O-O notation)
    if (playedMove === 'O-O' || playedMove === 'O-O-O') {
        // Determine the row based on which side castled (check if white or black king moved)
        const row = after['g1']?.toLowerCase() === 'k' || after['c1']?.toLowerCase() === 'k' ? '1' : '8';
        return 'e' + row; // King always starts on e-file
    }

    // The piece that moved TO the destination
    const movedPiece = after[destinationSquare];
    if (!movedPiece) return undefined;

    // Handle promotion: pawn becomes queen/rook/bishop/knight
    // Look for a pawn that disappeared from an adjacent file on the previous rank
    const isPromotion = playedMove?.includes('=');
    if (isPromotion) {
        const destCol = destinationSquare.charCodeAt(0) - 97; // 0-7
        const destRow = parseInt(destinationSquare[1]);

        // Pawn promotes on rank 8 (white) or rank 1 (black)
        // Source is one rank behind the destination
        const sourceRow = destRow === 8 ? 7 : 2; // If promoted to 8, came from 7; if to 1, came from 2

        // Check same file first (non-capture promotion)
        const sameFileSource = String.fromCharCode(97 + destCol) + sourceRow;
        if (before[sameFileSource]?.toLowerCase() === 'p' && !after[sameFileSource]) {
            return sameFileSource;
        }

        // Check adjacent files (capture promotion)
        for (const colOffset of [-1, 1]) {
            const srcCol = destCol + colOffset;
            if (srcCol >= 0 && srcCol <= 7) {
                const captureSource = String.fromCharCode(97 + srcCol) + sourceRow;
                if (before[captureSource]?.toLowerCase() === 'p' && !after[captureSource]) {
                    return captureSource;
                }
            }
        }
    }

    // Standard move: find where this piece came FROM
    // Look for a square that had the same piece before but is now empty or different
    for (const square of Object.keys(before)) {
        if (square === destinationSquare) continue;

        // Same piece type was here before, and now it's gone or different
        if (before[square] === movedPiece && after[square] !== movedPiece) {
            return square;
        }
    }

    // Handle castling: if king moved 2 squares, source is the original king position
    if (movedPiece.toLowerCase() === 'k') {
        const destCol = destinationSquare.charCodeAt(0) - 97;
        const destRow = destinationSquare[1];
        // Check for castling (king on e-file moving to c or g)
        if (destCol === 2 || destCol === 6) { // c or g file
            const kingSourceSquare = 'e' + destRow;
            if (before[kingSourceSquare]?.toLowerCase() === 'k') {
                return kingSourceSquare;
            }
        }
    }

    // Fallback for any piece that disappeared and destination has a piece
    // Find any square where a piece vanished
    for (const square of Object.keys(before)) {
        if (square === destinationSquare) continue;
        if (before[square] && !after[square]) {
            // This square had a piece and now it's empty - could be our source
            return square;
        }
    }

    return undefined;
};
