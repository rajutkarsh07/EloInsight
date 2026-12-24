import { useState, useEffect, useId } from 'react';
import { useSearchParams } from 'react-router-dom';
import { isAxiosError } from 'axios';
import { toast } from 'sonner';
import { Save, CheckCircle, AlertCircle, RefreshCw, ExternalLink, Shield, ShieldCheck, Unlink, Lock, Pencil, AlertTriangle } from 'lucide-react';
import { authService } from '../services/authService';
import { useAuth } from '../contexts/AuthContext';
import { apiClient } from '../services/apiClient';
import { Dialog } from '../components/Dialog';
import { cn } from '../lib/utils';
import type { User } from '../types/api';

/** Must match CHESS_COM_USERNAME_CHANGE_LIMIT in the API gateway. */
const CHESS_COM_CHANGE_LIMIT = 2;

interface LinkedAccounts {
    chessCom: string;
    lichess: string;
    lichessVerified: boolean;
    chessComVerified: boolean;
    chessComChangesRemaining: number;
}

const toAccounts = (user: User): LinkedAccounts => ({
    chessCom: user.chessComUsername || '',
    lichess: user.lichessUsername || '',
    lichessVerified: user.lichessVerified || false,
    chessComVerified: user.chessComVerified || false,
    chessComChangesRemaining: user.chessComUsernameChangesRemaining ?? CHESS_COM_CHANGE_LIMIT,
});

const changesLabel = (n: number) => `${n} change${n === 1 ? '' : 's'} remaining`;

function apiErrorMessage(err: unknown, fallback: string): string {
    if (isAxiosError(err)) {
        const message = (err.response?.data as { message?: unknown } | undefined)?.message;
        if (typeof message === 'string') return message;
        if (Array.isArray(message) && typeof message[0] === 'string') return message[0];
    }
    return err instanceof Error ? err.message : fallback;
}

function ConfirmChessComChange({ newUsername, remaining, onCancel, onConfirm, saving }: {
    newUsername: string;
    remaining: number;
    onCancel: () => void;
    onConfirm: () => void;
    saving: boolean;
}) {
    const titleId = useId();
    return (
        <Dialog
            onClose={saving ? () => { } : onCancel}
            labelledBy={titleId}
            className="w-full max-w-md bg-card border rounded-xl shadow-2xl p-6 space-y-4 animate-scale-in"
        >
            <h2 id={titleId} className="text-lg font-semibold flex items-center gap-2">
                <AlertTriangle className="h-5 w-5 text-amber-500" aria-hidden="true" />
                Confirm Chess.com Username Change
            </h2>
            <p className="text-sm">
                You are about to change your Chess.com username to: <strong className="break-all">{newUsername}</strong>
            </p>
            <ul className="text-sm text-muted-foreground space-y-1.5 list-disc pl-5">
                <li>You have {remaining} change{remaining === 1 ? '' : 's'} remaining</li>
                <li>This action cannot be undone</li>
                <li>All previously synced games will remain, new syncs will use the updated username</li>
                <li>If this is your last change, the username will be permanently locked</li>
            </ul>
            <div className="flex justify-end gap-3 pt-2">
                <button
                    type="button"
                    onClick={onCancel}
                    disabled={saving}
                    className="h-10 px-4 rounded-md border text-sm font-medium hover:bg-accent disabled:opacity-50"
                >
                    Cancel
                </button>
                <button
                    type="button"
                    onClick={onConfirm}
                    disabled={saving}
                    className="h-10 px-4 rounded-md bg-primary text-primary-foreground text-sm font-medium hover:bg-primary/90 disabled:opacity-50 inline-flex items-center gap-2"
                >
                    {saving && <RefreshCw className="animate-spin h-4 w-4" aria-hidden="true" />}
                    Confirm Change
                </button>
            </div>
        </Dialog>
    );
}

const Settings = () => {
    const [searchParams, setSearchParams] = useSearchParams();
    const { refreshUser } = useAuth();
    const [accounts, setAccounts] = useState<LinkedAccounts>({
        chessCom: '',
        lichess: '',
        lichessVerified: false,
        chessComVerified: false,
        chessComChangesRemaining: CHESS_COM_CHANGE_LIMIT,
    });
    const [editingChessCom, setEditingChessCom] = useState(false);
    const [chessComDraft, setChessComDraft] = useState('');
    const [confirmingChessCom, setConfirmingChessCom] = useState(false);
    const [loading, setLoading] = useState(false);
    const [connectingLichess, setConnectingLichess] = useState(false);
    const [disconnectingLichess, setDisconnectingLichess] = useState(false);
    const [success, setSuccess] = useState('');
    const [error, setError] = useState('');

    useEffect(() => {
        const fetchProfile = async () => {
            try {
                const user = await authService.getCurrentUser();
                setAccounts(toAccounts(user));
            } catch (err) {
                console.error('Failed to load profile', err);
            }
        };
        fetchProfile();
    }, []);

    // Handle OAuth callback query params
    useEffect(() => {
        const lichessStatus = searchParams.get('lichess');
        const username = searchParams.get('username');
        const message = searchParams.get('message');

        if (lichessStatus === 'connected' && username) {
            setSuccess(`Lichess account "${username}" connected and verified!`);
            setAccounts(prev => ({
                ...prev,
                lichess: username,
                lichessVerified: true,
            }));
            // Clear query params
            setSearchParams({});
            // Refresh user data
            authService.getCurrentUser().then(user => setAccounts(toAccounts(user)));
        } else if (lichessStatus === 'error') {
            setError(message || 'Failed to connect Lichess account');
            setSearchParams({});
        }
    }, [searchParams, setSearchParams]);

    const chessComLocked = accounts.chessComChangesRemaining <= 0;

    const startEditingChessCom = () => {
        setChessComDraft(accounts.chessCom);
        setEditingChessCom(true);
        setSuccess('');
        setError('');
    };

    const cancelEditingChessCom = () => {
        setEditingChessCom(false);
        setConfirmingChessCom(false);
    };

    const handleChessComSubmit = (e: React.FormEvent) => {
        e.preventDefault();
        const next = chessComDraft.trim();
        // Same username (or empty): nothing to change, no API call.
        if (!next || next.toLowerCase() === accounts.chessCom.toLowerCase()) {
            setEditingChessCom(false);
            return;
        }
        setConfirmingChessCom(true);
    };

    const confirmChessComChange = async () => {
        setLoading(true);
        setError('');
        try {
            const user = await authService.updateProfile({ chessComUsername: chessComDraft.trim() });
            const updated = toAccounts(user);
            setAccounts(updated);
            // Keep the app-wide user in sync so pages that match the player's
            // username (e.g. win/loss badges) see the new account immediately.
            await refreshUser();
            setEditingChessCom(false);
            setConfirmingChessCom(false);
            toast.success(`Chess.com username updated. ${updated.chessComChangesRemaining} change(s) remaining.`);
        } catch (err) {
            setConfirmingChessCom(false);
            const message = apiErrorMessage(err, 'Failed to update Chess.com username');
            toast.error(message);
            setError(message);
            if (isAxiosError(err) && err.response?.status === 403) {
                setAccounts(prev => ({ ...prev, chessComChangesRemaining: 0 }));
                setEditingChessCom(false);
            }
        } finally {
            setLoading(false);
        }
    };

    const handleConnectLichess = async () => {
        setConnectingLichess(true);
        setError('');

        try {
            const response = await apiClient.get<{ url: string }>('/auth/lichess/url');
            // Redirect to Lichess OAuth
            window.location.href = response.url;
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to initiate Lichess connection');
            setConnectingLichess(false);
        }
    };

    const handleDisconnectLichess = async () => {
        if (!confirm('Are you sure you want to disconnect your Lichess account?')) {
            return;
        }

        setDisconnectingLichess(true);
        setError('');

        try {
            await apiClient.post('/auth/lichess/disconnect');
            setAccounts(prev => ({
                ...prev,
                lichess: '',
                lichessVerified: false,
            }));
            setSuccess('Lichess account disconnected');
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to disconnect Lichess account');
        } finally {
            setDisconnectingLichess(false);
        }
    };

    return (
        <div className="space-y-6">
            <div className="flex flex-col gap-2">
                <h1 className="text-3xl font-bold tracking-tight">Settings</h1>
                <p className="text-muted-foreground">
                    Manage your connected accounts and preferences.
                </p>
            </div>

            <div className="max-w-lg">
                <div className="bg-card border rounded-xl shadow-card p-6 animate-fade-in-up">
                    <h2 className="text-xl font-semibold mb-4 flex items-center gap-2">
                        <RefreshCw size={20} />
                        Connected Accounts
                    </h2>

                    {success && (
                        <div className="mb-4 p-3 rounded-lg bg-green-500/10 border border-green-500/20 text-green-500 text-sm flex items-center gap-2">
                            <CheckCircle size={16} />
                            {success}
                        </div>
                    )}

                    {error && (
                        <div className="mb-4 p-3 rounded-lg bg-destructive/10 border border-destructive/20 text-destructive text-sm flex items-center gap-2">
                            <AlertCircle size={16} />
                            {error}
                        </div>
                    )}

                    <div className="space-y-6">
                        {/* Chess.com Section */}
                        <div className="space-y-3">
                            <div className="flex items-center justify-between">
                                <label className="text-sm font-medium leading-none flex items-center gap-2" htmlFor="chessCom">
                                    <img 
                                        src="https://www.chess.com/bundles/web/favicons/favicon-32x32.png" 
                                        alt="Chess.com" 
                                        className="w-5 h-5"
                                    />
                                    Chess.com Username
                                </label>
                                {accounts.chessComVerified && (
                                    <span className="flex items-center gap-1 text-xs text-green-500">
                                        <ShieldCheck size={14} />
                                        Verified
                                    </span>
                                )}
                            </div>
                            {editingChessCom ? (
                                <form onSubmit={handleChessComSubmit} className="flex items-center gap-2">
                                    <input
                                        id="chessCom"
                                        name="chessCom"
                                        autoFocus
                                        className="flex h-10 w-full rounded-md border border-input bg-background/50 px-3 py-2 text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                                        placeholder="e.g. magnuscarlsen"
                                        value={chessComDraft}
                                        onChange={e => setChessComDraft(e.target.value)}
                                        maxLength={25}
                                    />
                                    <button
                                        type="submit"
                                        disabled={loading}
                                        className="inline-flex items-center gap-2 h-10 px-4 rounded-md bg-primary text-primary-foreground text-sm font-medium hover:bg-primary/90 disabled:opacity-50"
                                    >
                                        <Save size={16} aria-hidden="true" />
                                        Save
                                    </button>
                                    <button
                                        type="button"
                                        onClick={cancelEditingChessCom}
                                        className="h-10 px-3 rounded-md border text-sm font-medium hover:bg-accent"
                                    >
                                        Cancel
                                    </button>
                                </form>
                            ) : (
                                <div className="flex items-center gap-3">
                                    <div
                                        id="chessCom"
                                        className="flex-1 flex h-10 items-center rounded-md border border-input bg-background/50 px-3 py-2 text-sm"
                                    >
                                        {accounts.chessCom
                                            ? <span className="font-medium">{accounts.chessCom}</span>
                                            : <span className="text-muted-foreground">Not linked</span>}
                                    </div>
                                    <span
                                        className="inline-flex"
                                        title={chessComLocked ? `You've used all ${CHESS_COM_CHANGE_LIMIT} username changes` : undefined}
                                    >
                                        <button
                                            type="button"
                                            onClick={startEditingChessCom}
                                            disabled={chessComLocked}
                                            aria-label={accounts.chessCom ? 'Edit Chess.com username' : 'Link Chess.com username'}
                                            className="inline-flex items-center gap-2 h-10 px-3 rounded-md border text-sm font-medium hover:bg-accent disabled:pointer-events-none disabled:opacity-50"
                                        >
                                            {chessComLocked ? <Lock size={16} aria-hidden="true" /> : <Pencil size={16} aria-hidden="true" />}
                                            {accounts.chessCom ? 'Edit' : 'Link'}
                                        </button>
                                    </span>
                                </div>
                            )}
                            <p className="text-xs flex items-center gap-2" data-testid="chesscom-changes">
                                {chessComLocked ? (
                                    <span
                                        className="inline-flex items-center gap-1 rounded-full bg-destructive/10 text-destructive px-2 py-0.5 font-medium"
                                        title={`You've used all ${CHESS_COM_CHANGE_LIMIT} username changes`}
                                    >
                                        <Lock size={12} aria-hidden="true" />
                                        Locked
                                    </span>
                                ) : (
                                    <span className={accounts.chessComChangesRemaining === 1 ? 'text-amber-500' : 'text-muted-foreground'}>
                                        {changesLabel(accounts.chessComChangesRemaining)}
                                    </span>
                                )}
                                <span className="text-muted-foreground">
                                    · Each change is checked against Chess.com.
                                </span>
                            </p>
                        </div>

                        {/* Lichess Section */}
                        <div className="space-y-3">
                            <div className="flex items-center justify-between">
                                <label className="text-sm font-medium leading-none flex items-center gap-2" htmlFor="lichess">
                                    <img 
                                        src="https://lichess1.org/assets/logo/lichess-favicon-32.png" 
                                        alt="Lichess" 
                                        className="w-5 h-5"
                                    />
                                    Lichess Username
                                </label>
                                {accounts.lichessVerified && (
                                    <span className="flex items-center gap-1 text-xs text-green-500">
                                        <ShieldCheck size={14} />
                                        Verified
                                    </span>
                                )}
                            </div>
                            
                            {accounts.lichessVerified ? (
                                // Show verified account with disconnect option
                                <div className="flex items-center gap-3">
                                    <div className="flex-1 flex h-10 items-center rounded-md border border-green-500/30 bg-green-500/5 px-3 py-2 text-sm">
                                        <span className="text-green-400 font-medium">{accounts.lichess}</span>
                                    </div>
                                    <button
                                        type="button"
                                        onClick={handleDisconnectLichess}
                                        disabled={disconnectingLichess}
                                        className={cn(
                                            "inline-flex items-center justify-center whitespace-nowrap rounded-md text-sm font-medium ring-offset-background transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50",
                                            "border border-destructive/30 text-destructive hover:bg-destructive/10 h-10 px-3"
                                        )}
                                    >
                                        {disconnectingLichess ? (
                                            <RefreshCw className="animate-spin h-4 w-4" />
                                        ) : (
                                            <Unlink size={16} />
                                        )}
                                    </button>
                                </div>
                            ) : (
                                // Show connect button only (no manual input)
                                <button
                                    type="button"
                                    onClick={handleConnectLichess}
                                    disabled={connectingLichess}
                                    className={cn(
                                        "w-full inline-flex items-center justify-center whitespace-nowrap rounded-md text-sm font-medium ring-offset-background transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50",
                                        "bg-zinc-800 text-white hover:bg-zinc-700 h-10 px-4 py-2 border border-zinc-600"
                                    )}
                                >
                                    {connectingLichess ? (
                                        <span className="flex items-center gap-2">
                                            <RefreshCw className="animate-spin h-4 w-4" />
                                            Connecting...
                                        </span>
                                    ) : (
                                        <span className="flex items-center gap-2">
                                            <img 
                                                src="https://lichess1.org/assets/logo/lichess-favicon-32.png" 
                                                alt="Lichess" 
                                                className="w-4 h-4"
                                            />
                                            Connect with Lichess
                                            <ExternalLink size={14} />
                                        </span>
                                    )}
                                </button>
                            )}
                            
                            <p className="text-xs text-muted-foreground">
                                <ShieldCheck size={12} className="inline mr-1 text-green-500" />
                                Connect via OAuth to verify your Lichess account ownership.
                            </p>
                        </div>
                    </div>
                </div>

                {/* Info Card */}
                <div className="mt-4 bg-blue-500/5 border border-blue-500/20 rounded-xl p-4">
                    <h3 className="text-sm font-medium text-blue-400 mb-2 flex items-center gap-2">
                        <Shield size={16} />
                        Account Verification
                    </h3>
                    <ul className="text-xs text-muted-foreground space-y-1">
                        <li>• <strong className="text-green-400">Chess.com</strong> - Uses public API, just enter your username to sync games (it can be changed {CHESS_COM_CHANGE_LIMIT} times)</li>
                        <li>• <strong className="text-blue-400">Lichess</strong> - OAuth required to verify account ownership and sync games</li>
                        <li>• Verification proves you own the chess account you're analyzing</li>
                        <li>• Prevents others from claiming your verified accounts</li>
                        <li>• OAuth tokens are encrypted and securely stored</li>
                    </ul>
                </div>
            </div>

            {confirmingChessCom && (
                <ConfirmChessComChange
                    newUsername={chessComDraft.trim()}
                    remaining={accounts.chessComChangesRemaining}
                    saving={loading}
                    onCancel={() => setConfirmingChessCom(false)}
                    onConfirm={confirmChessComChange}
                />
            )}
        </div>
    );
};

export default Settings;
