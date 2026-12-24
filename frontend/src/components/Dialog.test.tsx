import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { Dialog } from './Dialog';
import KeyboardShortcutsModal from './analysis/KeyboardShortcutsModal';
import PgnImportModal from './PgnImportModal';

function Harness({ onClose = () => { } }: { onClose?: () => void }) {
    const [open, setOpen] = useState(false);
    return (
        <>
            <button onClick={() => setOpen(true)}>open</button>
            <button>behind</button>
            {open && (
                <Dialog labelledBy="t" onClose={() => { onClose(); setOpen(false); }}>
                    <h2 id="t">Title</h2>
                    <button>first</button>
                    <input aria-label="field" />
                    <button>last</button>
                </Dialog>
            )}
        </>
    );
}

describe('Dialog', () => {
    it('is an aria-modal dialog named by its title, with focus moved inside', async () => {
        render(<Harness />);
        await userEvent.click(screen.getByText('open'));

        const dialog = screen.getByRole('dialog', { name: 'Title' });
        expect(dialog).toHaveAttribute('aria-modal', 'true');
        expect(screen.getByText('first')).toHaveFocus();
    });

    it('traps Tab and Shift+Tab inside the dialog', async () => {
        render(<Harness />);
        await userEvent.click(screen.getByText('open'));

        await userEvent.tab();
        expect(screen.getByLabelText('field')).toHaveFocus();
        await userEvent.tab();
        expect(screen.getByText('last')).toHaveFocus();
        await userEvent.tab();
        expect(screen.getByText('first')).toHaveFocus(); // wrapped, never reached "behind"
        await userEvent.tab({ shift: true });
        expect(screen.getByText('last')).toHaveFocus();
    });

    it('closes on Escape and returns focus to the opener', async () => {
        const onClose = vi.fn();
        render(<Harness onClose={onClose} />);
        await userEvent.click(screen.getByText('open'));

        await userEvent.keyboard('{Escape}');

        expect(onClose).toHaveBeenCalledTimes(1);
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        expect(screen.getByText('open')).toHaveFocus();
    });

    it('closes on a backdrop click', async () => {
        const onClose = vi.fn();
        render(<Harness onClose={onClose} />);
        await userEvent.click(screen.getByText('open'));

        await userEvent.click(screen.getByTestId('dialog-backdrop'));

        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('keeps key presses from reaching page-level shortcut handlers', async () => {
        const pageShortcut = vi.fn();
        window.addEventListener('keydown', pageShortcut);
        try {
            render(<Harness />);
            await userEvent.click(screen.getByText('open'));
            await userEvent.keyboard('{ArrowLeft}f');
            expect(pageShortcut).not.toHaveBeenCalled();
        } finally {
            window.removeEventListener('keydown', pageShortcut);
        }
    });
});

describe('modals built on Dialog', () => {
    it('KeyboardShortcutsModal closes with Escape and with ? (its toggle key)', async () => {
        const onClose = vi.fn();
        render(<KeyboardShortcutsModal onClose={onClose} />);
        expect(screen.getByRole('dialog', { name: 'Keyboard Shortcuts' })).toBeInTheDocument();

        await userEvent.keyboard('{Escape}');
        await userEvent.keyboard('?');

        expect(onClose).toHaveBeenCalledTimes(2);
    });

    it('PgnImportModal is a labelled dialog that closes on Escape, but typing "?" in it does not close it', async () => {
        const onClose = vi.fn();
        render(<PgnImportModal isOpen onClose={onClose} />);
        expect(screen.getByRole('dialog', { name: 'Import PGN' })).toBeInTheDocument();

        await userEvent.type(screen.getByRole('textbox'), '1. e4?');
        expect(onClose).not.toHaveBeenCalled();

        await userEvent.keyboard('{Escape}');
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('PgnImportModal renders nothing when closed', () => {
        render(<PgnImportModal isOpen={false} onClose={vi.fn()} />);
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
});
