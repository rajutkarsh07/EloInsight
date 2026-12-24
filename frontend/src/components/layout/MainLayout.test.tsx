import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import MainLayout from './MainLayout';

vi.mock('../../contexts/AuthContext', () => ({
    useAuth: () => ({ user: { username: 'magnus', email: 'm@example.com' }, logout: vi.fn() }),
}));

function renderAt(path: string) {
    return render(
        <MemoryRouter initialEntries={[path]}>
            <Routes>
                <Route path="/" element={<MainLayout />}>
                    <Route path="*" element={<p>page</p>} />
                </Route>
            </Routes>
        </MemoryRouter>,
    );
}

describe('MainLayout sidebar', () => {
    it('renders navigation items as real links', () => {
        renderAt('/dashboard');
        const nav = screen.getByRole('navigation', { name: 'Main navigation' });
        for (const [name, href] of [['Dashboard', '/dashboard'], ['Games', '/games'], ['Analysis', '/analysis'], ['Settings', '/settings']]) {
            expect(screen.getByRole('link', { name })).toHaveAttribute('href', href);
        }
        expect(nav.querySelectorAll('button')).toHaveLength(0);
    });

    it('keeps "Analysis" active on a game analysis route', () => {
        renderAt('/analysis/1234-abcd');
        expect(screen.getByRole('link', { name: 'Analysis' })).toHaveAttribute('aria-current', 'page');
        expect(screen.getByRole('link', { name: 'Games' })).not.toHaveAttribute('aria-current');
    });
});
