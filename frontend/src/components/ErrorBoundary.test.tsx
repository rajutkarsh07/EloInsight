import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ErrorBoundary } from './ErrorBoundary';

let shouldThrow = true;
function Flaky() {
    if (shouldThrow) throw new Error('kaboom');
    return <p>page content</p>;
}

describe('ErrorBoundary', () => {
    it('renders children when nothing throws', () => {
        render(<ErrorBoundary><p>fine</p></ErrorBoundary>);
        expect(screen.getByText('fine')).toBeInTheDocument();
    });

    it('shows a fallback with recovery actions and logs the error', () => {
        shouldThrow = true;
        const log = vi.spyOn(console, 'error').mockImplementation(() => { });

        render(<ErrorBoundary><Flaky /></ErrorBoundary>);

        expect(screen.getByRole('alert')).toHaveTextContent('Something went wrong');
        expect(screen.getByText('kaboom')).toBeInTheDocument(); // dev-only details
        expect(screen.getByRole('button', { name: /try again/i })).toBeInTheDocument();
        expect(screen.getByRole('link', { name: /go to dashboard/i })).toHaveAttribute('href', '/dashboard');
        expect(log).toHaveBeenCalledWith('Unhandled UI error:', expect.any(Error), expect.anything());
    });

    it('"Try again" re-renders the children', async () => {
        shouldThrow = true;
        vi.spyOn(console, 'error').mockImplementation(() => { });
        render(<ErrorBoundary><Flaky /></ErrorBoundary>);

        shouldThrow = false;
        await userEvent.click(screen.getByRole('button', { name: /try again/i }));

        expect(screen.getByText('page content')).toBeInTheDocument();
    });

    it('clears the error when resetKey changes (navigating to another page)', async () => {
        shouldThrow = true;
        vi.spyOn(console, 'error').mockImplementation(() => { });
        function Harness() {
            const [route, setRoute] = useState('/games');
            return (
                <>
                    <button onClick={() => { shouldThrow = false; setRoute('/dashboard'); }}>navigate</button>
                    <ErrorBoundary resetKey={route}><Flaky /></ErrorBoundary>
                </>
            );
        }
        render(<Harness />);
        expect(screen.getByRole('alert')).toBeInTheDocument();

        await userEvent.click(screen.getByRole('button', { name: 'navigate' }));

        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        expect(screen.getByText('page content')).toBeInTheDocument();
    });
});
