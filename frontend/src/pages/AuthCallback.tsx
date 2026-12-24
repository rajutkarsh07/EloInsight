import { useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { CheckCircle, AlertCircle, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { API_BASE_URL } from '../config';

interface OAuthLogin {
    provider: 'lichess' | 'google';
    username: string;
    isNewUser: boolean;
    accessToken: string;
    refreshToken: string;
}

/**
 * Trade the one-time code from the OAuth redirect for tokens. Plain fetch, not
 * apiClient: a rejected code must not trigger its 401 refresh-and-redirect.
 */
async function exchangeLoginCode(code: string): Promise<OAuthLogin> {
    const response = await fetch(`${API_BASE_URL}/auth/exchange`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }),
    });
    if (!response.ok) {
        throw new Error('This sign-in link is invalid or has expired. Please sign in again.');
    }
    const data = await response.json() as Partial<OAuthLogin>;
    if (typeof data.accessToken !== 'string' || typeof data.refreshToken !== 'string') {
        throw new Error('Sign-in failed: the server returned no tokens.');
    }
    return data as OAuthLogin;
}

const AuthCallback = () => {
    const navigate = useNavigate();
    const [searchParams] = useSearchParams();
    const [status, setStatus] = useState<'processing' | 'success' | 'error'>('processing');
    const [message, setMessage] = useState('');
    // The code is single use: StrictMode's double effect must not redeem it twice.
    const handled = useRef(false);

    useEffect(() => {
        if (handled.current) return;
        handled.current = true;

        const error = searchParams.get('error');
        const code = searchParams.get('code');
        // Keep the code out of browser history even though it is single use.
        window.history.replaceState(null, '', window.location.pathname);

        const fail = (reason: string) => {
            setStatus('error');
            setMessage(reason);
            toast.error(`❌ ${reason}`);
            setTimeout(() => navigate('/login'), 13000);
        };

        if (error) {
            fail(error);
            return;
        }
        if (!code) {
            fail('Invalid callback parameters');
            return;
        }

        exchangeLoginCode(code)
            .then(({ provider, username, isNewUser, accessToken, refreshToken }) => {
                localStorage.setItem('accessToken', accessToken);
                localStorage.setItem('refreshToken', refreshToken);

                const providerName = provider === 'lichess' ? 'Lichess' : 'Google';
                setStatus('success');
                setMessage(isNewUser
                    ? `Welcome, ${username}! Your account has been created via ${providerName}.`
                    : `Welcome back, ${username}!`
                );
                toast.success(isNewUser
                    ? `🎉 Account created! Welcome, ${username}!`
                    : `✅ Logged in as ${username}`
                );

                // Full reload so AuthProvider picks up the new tokens
                setTimeout(() => {
                    window.location.href = '/dashboard';
                }, 1500);
            })
            .catch((err: unknown) => fail(err instanceof Error ? err.message : 'Sign-in failed'));
    }, [searchParams, navigate]);

    return (
        <div className="min-h-screen bg-background text-foreground flex items-center justify-center p-4 bg-grid relative overflow-hidden">
            <div className="absolute inset-0 gradient-overlay pointer-events-none" />
            
            <div className="w-full max-w-md bg-card/80 backdrop-blur-sm border rounded-2xl shadow-elevated p-8 relative z-10 animate-fade-in-up text-center">
                {status === 'processing' && (
                    <>
                        <Loader2 className="mx-auto h-16 w-16 text-primary animate-spin mb-4" />
                        <h2 className="text-2xl font-bold mb-2">Processing...</h2>
                        <p className="text-muted-foreground">
                            Please wait while we complete your sign in.
                        </p>
                    </>
                )}

                {status === 'success' && (
                    <>
                        <CheckCircle className="mx-auto h-16 w-16 text-green-500 mb-4" />
                        <h2 className="text-2xl font-bold mb-2">Success!</h2>
                        <p className="text-muted-foreground mb-4">{message}</p>
                        <p className="text-sm text-muted-foreground">
                            Redirecting to dashboard...
                        </p>
                    </>
                )}

                {status === 'error' && (
                    <>
                        <AlertCircle className="mx-auto h-16 w-16 text-destructive mb-4" />
                        <h2 className="text-2xl font-bold mb-2">Error</h2>
                        <p className="text-muted-foreground mb-4">{message}</p>
                        <p className="text-sm text-muted-foreground">
                            Redirecting to login...
                        </p>
                    </>
                )}
            </div>
        </div>
    );
};

export default AuthCallback;

