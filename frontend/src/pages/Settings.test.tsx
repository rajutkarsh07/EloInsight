import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { AxiosError, AxiosHeaders } from 'axios';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import Settings from './Settings';
import { authService } from '../services/authService';
import type { User } from '../types/api';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
const { refreshUser } = vi.hoisted(() => ({ refreshUser: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ refreshUser }) }));

const user = (overrides: Partial<User> = {}): User => ({
    id: '1', email: 'm@example.com', username: 'magnus', createdAt: '',
    chessComUsername: 'hikaru', chessComUsernameChangesRemaining: 2,
    ...overrides,
} as User);

const apiError = (status: number, message: string) =>
    new AxiosError(message, String(status), undefined, null, {
        status, statusText: '', data: { message }, headers: {}, config: { headers: new AxiosHeaders() },
    });

async function renderSettings(profile: User) {
    vi.spyOn(authService, 'getCurrentUser').mockResolvedValue(profile);
    render(<MemoryRouter><Settings /></MemoryRouter>);
    await screen.findByText(profile.chessComUsername || 'Not linked');
}

async function submitUsername(name: string) {
    await userEvent.click(screen.getByRole('button', { name: /chess\.com username/i }));
    const input = screen.getByRole('textbox');
    await userEvent.clear(input);
    await userEvent.type(input, name);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
}

describe('Settings: Chess.com username changes', () => {
    beforeEach(() => vi.mocked(toast.success).mockClear());

    it('shows 2 changes remaining on a fresh account', async () => {
        await renderSettings(user());
        expect(screen.getByTestId('chesscom-changes')).toHaveTextContent('2 changes remaining');
        expect(screen.getByRole('button', { name: 'Edit Chess.com username' })).toBeEnabled();
    });

    it('warns when 1 change is left', async () => {
        await renderSettings(user({ chessComUsernameChangesRemaining: 1 }));
        const label = screen.getByText('1 change remaining');
        expect(label).toHaveClass('text-amber-500');
    });

    it('locks editing when no changes are left', async () => {
        await renderSettings(user({ chessComUsernameChangesRemaining: 0 }));
        expect(screen.getByRole('button', { name: 'Edit Chess.com username' })).toBeDisabled();
        expect(screen.getByText('Locked').closest('[title]')).toHaveAttribute('title', "You've used all 2 username changes");
    });

    it('treats re-entering the same username as a no-op', async () => {
        const update = vi.spyOn(authService, 'updateProfile');
        await renderSettings(user());

        await submitUsername('HIKARU');

        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        expect(update).not.toHaveBeenCalled();
    });

    it('asks for confirmation before changing, and Cancel changes nothing', async () => {
        const update = vi.spyOn(authService, 'updateProfile');
        await renderSettings(user({ chessComUsernameChangesRemaining: 1 }));

        await submitUsername('MagnusCarlsen');

        const dialog = screen.getByRole('dialog', { name: 'Confirm Chess.com Username Change' });
        expect(dialog).toHaveTextContent('change your Chess.com username to: MagnusCarlsen');
        expect(dialog).toHaveTextContent('You have 1 change remaining');
        expect(dialog).toHaveTextContent('This action cannot be undone');
        expect(dialog).toHaveTextContent('permanently locked');

        await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        expect(update).not.toHaveBeenCalled();
    });

    it('applies a confirmed change and shows the remaining count', async () => {
        const update = vi.spyOn(authService, 'updateProfile').mockResolvedValue(
            user({ chessComUsername: 'MagnusCarlsen', chessComUsernameChangesRemaining: 1 }),
        );
        await renderSettings(user());

        await submitUsername('MagnusCarlsen');
        await userEvent.click(screen.getByRole('button', { name: 'Confirm Change' }));

        expect(update).toHaveBeenCalledWith({ chessComUsername: 'MagnusCarlsen' });
        expect(refreshUser).toHaveBeenCalled();
        expect(await screen.findByText('MagnusCarlsen')).toBeInTheDocument();
        expect(screen.getByTestId('chesscom-changes')).toHaveTextContent('1 change remaining');
        expect(toast.success).toHaveBeenCalledWith('Chess.com username updated. 1 change(s) remaining.');
    });

    it('reports an unknown username without using a change', async () => {
        vi.spyOn(authService, 'updateProfile').mockRejectedValue(
            apiError(400, 'Username not found on Chess.com. This does not count toward your limit.'),
        );
        await renderSettings(user());

        await submitUsername('no-such-player');
        await userEvent.click(screen.getByRole('button', { name: 'Confirm Change' }));

        expect(toast.error).toHaveBeenCalledWith('Username not found on Chess.com. This does not count toward your limit.');
        expect(screen.getByTestId('chesscom-changes')).toHaveTextContent('2 changes remaining');
    });

    it('locks the field when the server says the limit is reached', async () => {
        vi.spyOn(authService, 'updateProfile').mockRejectedValue(apiError(403, 'Username change limit reached'));
        await renderSettings(user({ chessComUsernameChangesRemaining: 1 }));

        await submitUsername('someone');
        await userEvent.click(screen.getByRole('button', { name: 'Confirm Change' }));

        expect(await screen.findByText('Locked')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Edit Chess.com username' })).toBeDisabled();
    });
});
