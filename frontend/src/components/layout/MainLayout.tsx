import { useState } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { Menu, LayoutDashboard, Gamepad2, LogOut, X, Settings as SettingsIcon, BarChart3, Brain, Puzzle } from 'lucide-react';
import { cn } from '../../lib/utils';
import { useAuth } from '../../contexts/AuthContext';
import { ErrorBoundary } from '../ErrorBoundary';

const MainLayout = () => {
    const navigate = useNavigate();
    const { pathname } = useLocation();
    const { user, logout } = useAuth();
    const [sidebarOpen, setSidebarOpen] = useState(false);

    const handleLogout = () => {
        logout();
        navigate('/login');
    };

    const menuItems = [
        { text: 'Dashboard', icon: <LayoutDashboard size={20} />, path: '/dashboard' },
        { text: 'Games', icon: <Gamepad2 size={20} />, path: '/games' },
        { text: 'Analysis', icon: <BarChart3 size={20} />, path: '/analysis' },
        { text: 'Training', icon: <Brain size={20} />, path: '/training' },
        { text: 'Puzzles', icon: <Puzzle size={20} />, path: '/puzzles' },
        { text: 'Settings', icon: <SettingsIcon size={20} />, path: '/settings' },
    ];

    return (
        <div className="min-h-screen bg-background text-foreground font-sans selection:bg-primary selection:text-primary-foreground">
            {/* Mobile Header */}
            <header className="fixed top-0 left-0 right-0 h-16 border-b bg-background/80 backdrop-blur-md z-40 lg:hidden px-4 flex items-center justify-between">
                <div className="flex items-center gap-3">
                    <button
                        onClick={() => setSidebarOpen(true)}
                        className="p-2 hover:bg-accent rounded-md transition-colors"
                        aria-label="Open navigation"
                    >
                        <Menu size={24} />
                    </button>
                    <span className="font-bold text-xl tracking-tight">EloInsight</span>
                </div>
                {/* Theme toggle removed - Dark mode enforced */}
            </header>

            {/* Sidebar */}
            <aside
                className={cn(
                    "fixed top-0 left-0 bottom-0 z-50 w-64 bg-card border-r transition-transform duration-300 lg:translate-x-0",
                    sidebarOpen ? "translate-x-0" : "-translate-x-full"
                )}
            >
                <div className="h-full flex flex-col">
                    <div className="h-16 flex items-center justify-between px-6 border-b">
                        <div className="flex items-center gap-2 text-primary font-extrabold text-2xl tracking-tighter">
                            <span>♟️</span>
                            <span>EloInsight</span>
                        </div>
                        <button
                            onClick={() => setSidebarOpen(false)}
                            className="lg:hidden p-2 hover:bg-accent rounded-md"
                            aria-label="Close navigation"
                        >
                            <X size={20} />
                        </button>
                    </div>

                    <nav className="flex-1 p-4 space-y-1" aria-label="Main navigation">
                        {menuItems.map((item) => (
                            // NavLink renders a real <a> (new tab, copy link, screen readers) and
                            // stays active on child routes, e.g. /analysis/:gameId.
                            <NavLink
                                key={item.path}
                                to={item.path}
                                onClick={() => setSidebarOpen(false)}
                                className={({ isActive }) => cn(
                                    "w-full flex items-center gap-3 px-4 py-3 rounded-lg text-sm font-medium transition-all duration-200",
                                    isActive
                                        ? "bg-primary text-primary-foreground shadow-md"
                                        : "text-muted-foreground hover:bg-accent hover:text-foreground"
                                )}
                            >
                                {item.icon}
                                {item.text}
                            </NavLink>
                        ))}
                    </nav>

                    <div className="p-4 border-t space-y-2">
                        <div className="flex items-center gap-3 px-4 py-3">
                            {user?.avatarUrl ? (
                                <img 
                                    src={user.avatarUrl} 
                                    alt={user.username}
                                    className="w-10 h-10 rounded-full object-cover ring-2 ring-primary/20"
                                    onError={(e) => {
                                        // Fallback to initials if image fails to load
                                        e.currentTarget.style.display = 'none';
                                        e.currentTarget.nextElementSibling?.classList.remove('hidden');
                                    }}
                                />
                            ) : null}
                            <div className={cn(
                                "w-10 h-10 rounded-full bg-gradient-to-br from-primary/20 to-primary/10 flex items-center justify-center ring-2 ring-primary/20",
                                user?.avatarUrl ? "hidden" : ""
                            )}>
                                <span className="text-sm font-bold text-primary">
                                    {user?.username?.charAt(0).toUpperCase() || 'U'}
                                </span>
                            </div>
                            <div className="flex-1 min-w-0">
                                <p className="text-sm font-medium truncate">{user?.username || 'User'}</p>
                                <p className="text-xs text-muted-foreground truncate">{user?.email || ''}</p>
                            </div>
                        </div>
                        <button
                            onClick={handleLogout}
                            className="w-full flex items-center gap-3 px-4 py-2 rounded-lg text-sm font-medium text-destructive hover:bg-destructive/10 transition-colors"
                        >
                            <LogOut size={18} />
                            Log Out
                        </button>
                    </div>
                </div>
            </aside>

            {/* Overlay */}
            {sidebarOpen && (
                <div
                    className="fixed inset-0 bg-background/80 backdrop-blur-sm z-40 lg:hidden"
                    onClick={() => setSidebarOpen(false)}
                />
            )}

            {/* Main Content */}
            <main className="lg:pl-64 pt-16 lg:pt-0 min-h-screen transition-all duration-300">
                <div className="container mx-auto p-4 lg:p-8 max-w-7xl animate-fade-in-up">
                    {/* A crashing page keeps the sidebar usable; navigating away clears the error. */}
                    <ErrorBoundary resetKey={pathname}>
                        <Outlet />
                    </ErrorBoundary>
                </div>
            </main>
        </div>
    );
};

export default MainLayout;
