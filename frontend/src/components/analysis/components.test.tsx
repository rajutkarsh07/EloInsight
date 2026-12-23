import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import KeyboardShortcutsModal from './KeyboardShortcutsModal';
import ReviewGraph from './ReviewGraph';
import { makeMove } from '../../lib/analysis/testMoves';

describe('KeyboardShortcutsModal', () => {
    it('renders every shortcut group', () => {
        const html = renderToStaticMarkup(<KeyboardShortcutsModal onClose={vi.fn()} />);
        for (const text of ['Keyboard Shortcuts', 'Navigation', 'Playback', 'Board', 'Previous move', 'Flip board', 'Got it!']) {
            expect(html).toContain(text);
        }
    });
});

describe('ReviewGraph', () => {
    it('renders the header, a loading placeholder before measuring, and the legend', () => {
        const html = renderToStaticMarkup(
            <ReviewGraph moves={[makeMove()]} currentIndex={1} onMoveClick={vi.fn()} />,
        );
        expect(html).toContain('Evaluation Graph');
        expect(html).toContain('animate-spin');
        for (const label of ['Brilliant', 'Great', 'Inaccuracy', 'Mistake', 'Blunder']) {
            expect(html).toContain(label);
        }
    });
});
