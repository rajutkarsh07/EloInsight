import { Injectable, UnauthorizedException, BadRequestException, ForbiddenException, Logger, Optional } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import * as crypto from 'crypto';
import * as bcrypt from 'bcrypt';
import { UserRole, UserRoles } from './auth.types';
import { OAuthStateStore } from './oauth-state.store';
import { CHESS_COM_USERNAME, ChessComPlayerClient } from '../chess-com/chess-com-player.client';

/** How many times a user may change their linked Chess.com username. */
export const CHESS_COM_USERNAME_CHANGE_LIMIT = 2;

/** What an OAuth login hands the frontend, via a one-time login code. */
export interface OAuthLoginResult {
    provider: 'lichess' | 'google';
    username: string;
    isNewUser: boolean;
    accessToken: string;
    refreshToken: string;
    expiresIn: number;
}

export interface AuthUser {
    id: string;
    email: string;
    username: string;
    role: UserRole;
}

@Injectable()
export class AuthService {
    private readonly logger = new Logger(AuthService.name);

    constructor(
        private jwtService: JwtService,
        private configService: ConfigService,
        private prisma: PrismaService,
        @Optional() private oauthStates: OAuthStateStore = new OAuthStateStore(),
        @Optional() private chessComPlayers: ChessComPlayerClient = new ChessComPlayerClient(),
    ) { }

    async refreshToken(refreshToken: string) {
        try {
            const payload = this.jwtService.verify(refreshToken, {
                secret: this.configService.get<string>('JWT_REFRESH_SECRET'),
            });

            const user = await this.prisma.user.findUnique({
                where: { id: payload.sub },
                include: {
                    profile: true,
                    linkedAccounts: true
                }
            });

            if (!user) {
                throw new UnauthorizedException('Invalid token');
            }

            return this.generateTokens(user);
        } catch (error) {
            throw new UnauthorizedException('Invalid refresh token');
        }
    }

    /**
     * A stable bcrypt hash used when the target account does not exist or has
     * no password set. Comparing against it keeps `authenticateAdmin` timing
     * constant across all failure paths, so the endpoint cannot be used as a
     * side-channel to probe whether an email belongs to an admin.
     *
     * The plaintext ("__eloinsight_invalid_password__") is not a valid password
     * for any real account.
     */
    private static readonly DUMMY_PASSWORD_HASH =
        '$2b$10$CwTycUXWue0Thq9StjUM0uJ8pG9.qQfX1pJzYH8lQG8GtgLxWxqOq';

    async authenticateAdmin(email: string, password: string) {
        const user = await this.prisma.user.findUnique({
            where: { email },
            include: { linkedAccounts: true },
        });

        // Always run bcrypt.compare against either the real hash or a dummy
        // hash so the response time does not depend on whether the account
        // exists, has a password, or is an admin.
        const hashToCompare = user?.passwordHash ?? AuthService.DUMMY_PASSWORD_HASH;
        const passwordMatches = await bcrypt.compare(password, hashToCompare);

        const isAdmin =
            !!user &&
            !!user.passwordHash &&
            user.role === UserRoles.ADMIN &&
            passwordMatches;

        if (!isAdmin) {
            throw new UnauthorizedException('Invalid admin credentials');
        }

        return this.generateTokens(user);
    }

    private async generateTokens(user: {
        id: string;
        email: string;
        username: string;
        emailVerified: boolean;
        role?: UserRole | null;
        linkedAccounts?: Array<{
            platform: string;
            platformUsername: string;
            accessToken: string | null;
        }>;
    }) {
        // `role` should always be present when the user was loaded via Prisma,
        // but guard against callers that forget to select it.
        const role: UserRole = (user.role as UserRole) ?? UserRoles.USER;
        const payload = {
            sub: user.id,
            email: user.email,
            username: user.username,
            role,
        };

        const accessToken = this.jwtService.sign(payload, {
            secret: this.configService.get<string>('JWT_SECRET'),
            expiresIn: this.configService.get<string>('JWT_EXPIRES_IN'),
        });

        const refreshToken = this.jwtService.sign(payload, {
            secret: this.configService.get<string>('JWT_REFRESH_SECRET'),
            expiresIn: this.configService.get<string>('JWT_REFRESH_EXPIRES_IN'),
        });

        // Map linked accounts to flat fields for compatibility
        const chessComAccount = user.linkedAccounts?.find((a) => a.platform === 'CHESS_COM');
        const lichessAccount = user.linkedAccounts?.find((a) => a.platform === 'LICHESS');

        return {
            user: {
                id: user.id,
                email: user.email,
                username: user.username,
                role,
                isVerified: user.emailVerified,
                chessComUsername: chessComAccount?.platformUsername || null,
                lichessUsername: lichessAccount?.platformUsername || null,
                // OAuth verified status (accessToken presence indicates OAuth verification)
                lichessVerified: !!lichessAccount?.accessToken,
                chessComVerified: !!chessComAccount?.accessToken,
            },
            tokens: {
                accessToken,
                refreshToken,
                expiresIn: 3600,
            },
        };
    }

    async getUserById(id: string) {
        const user = await this.prisma.user.findUnique({
            where: { id },
            include: { linkedAccounts: true, profile: true }
        });

        if (!user) return null;

        const chessComAccount = user.linkedAccounts?.find((a: any) => a.platform === 'CHESS_COM');
        const lichessAccount = user.linkedAccounts?.find((a: any) => a.platform === 'LICHESS');
        const googleAccount = user.linkedAccounts?.find((a: any) => a.platform === 'GOOGLE');

        // Get avatar URL: prefer Google avatar (highest quality), then profile avatar
        const avatarUrl = googleAccount?.avatarUrl || 
                          (user as any).profile?.avatarUrl || 
                          null;

        return {
            ...user,
            chessComUsername: chessComAccount?.platformUsername || null,
            lichessUsername: lichessAccount?.platformUsername || null,
            // OAuth verified if accessToken exists
            lichessVerified: !!lichessAccount?.accessToken,
            chessComVerified: !!chessComAccount?.accessToken,
            // Avatar URL
            avatarUrl,
            chessComUsernameChangesRemaining: Math.max(
                0,
                CHESS_COM_USERNAME_CHANGE_LIMIT - (user.chessComUsernameChangesUsed ?? 0),
            ),
        };
    }

    /** The fields of a user that are safe to return to that user. */
    async getPublicProfile(id: string) {
        const user = await this.getUserById(id);
        if (!user) return null;
        return {
            id: user.id,
            email: user.email,
            username: user.username,
            chessComUsername: user.chessComUsername,
            lichessUsername: user.lichessUsername,
            lichessVerified: user.lichessVerified,
            chessComVerified: user.chessComVerified,
            avatarUrl: user.avatarUrl,
            chessComUsernameChangesRemaining: user.chessComUsernameChangesRemaining,
        };
    }

    /**
     * Link or change the user's Chess.com username. Each change to a different
     * username that exists on Chess.com uses one of CHESS_COM_USERNAME_CHANGE_LIMIT
     * changes. Re-entering the current name is a no-op; a name Chess.com does
     * not know, or a failed lookup, is rejected without using a change.
     */
    private async changeChessComUsername(
        userId: string,
        rawUsername: string,
        ensureAvailable: (username: string) => Promise<void>,
    ) {
        const username = rawUsername.trim();
        if (!CHESS_COM_USERNAME.test(username)) {
            throw new BadRequestException('Enter a valid Chess.com username (3-25 letters, numbers, _ or -).');
        }

        const [user, current] = await Promise.all([
            this.prisma.user.findUnique({ where: { id: userId }, select: { chessComUsernameChangesUsed: true } }),
            this.prisma.linkedAccount.findFirst({ where: { userId, platform: 'CHESS_COM' } }),
        ]);
        if (!user) {
            throw new UnauthorizedException('User not found');
        }
        if (current?.platformUsername.toLowerCase() === username.toLowerCase()) {
            return; // same username: nothing to do, no lookup, no change used
        }
        if (user.chessComUsernameChangesUsed >= CHESS_COM_USERNAME_CHANGE_LIMIT) {
            throw new ForbiddenException('Username change limit reached');
        }
        await ensureAvailable(username);
        if (!(await this.chessComPlayers.playerExists(username))) {
            throw new BadRequestException('Username not found on Chess.com. This does not count toward your limit.');
        }

        try {
            await this.prisma.$transaction(async (tx) => {
                // Conditional increment: concurrent requests cannot both spend the last change.
                const { count } = await tx.user.updateMany({
                    where: { id: userId, chessComUsernameChangesUsed: { lt: CHESS_COM_USERNAME_CHANGE_LIMIT } },
                    data: { chessComUsernameChangesUsed: { increment: 1 } },
                });
                if (count === 0) {
                    throw new ForbiddenException('Username change limit reached');
                }
                await tx.linkedAccount.upsert({
                    where: { userId_platform: { userId, platform: 'CHESS_COM' } },
                    // A different account: forget the old one's id and sync
                    // cursor so the new account's history is fetched in full.
                    update: { platformUsername: username, platformUserId: null, lastSyncAt: null },
                    create: { userId, platform: 'CHESS_COM', platformUsername: username },
                });
            });
        } catch (error) {
            if ((error as { code?: string })?.code === 'P2002') {
                throw new BadRequestException('This Chess.com username is already claimed by another user.');
            }
            throw error;
        }
    }

    async updateProfile(userId: string, data: { chessComUsername?: string; lichessUsername?: string }) {
        // Helper to check if username is already claimed by another user
        const checkUsernameAvailable = async (platform: 'CHESS_COM' | 'LICHESS', username: string) => {
            const existing = await this.prisma.linkedAccount.findFirst({
                where: {
                    platform,
                    platformUsername: { equals: username, mode: 'insensitive' },
                    userId: { not: userId }, // Exclude current user
                },
            });
            if (existing) {
                const platformName = platform === 'LICHESS' ? 'Lichess' : 'Chess.com';
                if (existing.accessToken) {
                    throw new BadRequestException(
                        `This ${platformName} account is already verified by another user. Please use OAuth to verify your ownership.`
                    );
                }
                throw new BadRequestException(
                    `This ${platformName} username is already claimed by another user.`
                );
            }
        };

        // Update or create Chess.com linked account (limited, validated changes).
        // Clearing it below does not refund a change, so unlink + relink
        // cannot be used to get around the limit.
        if (data.chessComUsername !== undefined) {
            if (data.chessComUsername.trim()) {
                await this.changeChessComUsername(userId, data.chessComUsername, (username) =>
                    checkUsernameAvailable('CHESS_COM', username),
                );
            } else {
                // If empty string, delete the linked account (but not if OAuth-verified)
                const existing = await this.prisma.linkedAccount.findFirst({
                    where: { userId, platform: 'CHESS_COM' },
                });
                if (existing?.accessToken) {
                    throw new BadRequestException(
                        'Cannot remove OAuth-verified Chess.com account. Disconnect via Chess.com settings instead.'
                    );
                }
                await this.prisma.linkedAccount.deleteMany({
                    where: {
                        userId,
                        platform: 'CHESS_COM',
                    },
                });
            }
        }

        // Update or create Lichess linked account
        if (data.lichessUsername !== undefined) {
            if (data.lichessUsername) {
                await checkUsernameAvailable('LICHESS', data.lichessUsername);
                await this.prisma.linkedAccount.upsert({
                    where: {
                        userId_platform: {
                            userId,
                            platform: 'LICHESS',
                        },
                    },
                    update: {
                        platformUsername: data.lichessUsername,
                    },
                    create: {
                        userId,
                        platform: 'LICHESS',
                        platformUsername: data.lichessUsername,
                    },
                });
            } else {
                // If empty string, delete the linked account (but not if OAuth-verified)
                const existing = await this.prisma.linkedAccount.findFirst({
                    where: { userId, platform: 'LICHESS' },
                });
                if (existing?.accessToken) {
                    throw new BadRequestException(
                        'Cannot remove OAuth-verified Lichess account. Disconnect via Lichess settings instead.'
                    );
                }
                await this.prisma.linkedAccount.deleteMany({
                    where: {
                        userId,
                        platform: 'LICHESS',
                    },
                });
            }
        }

        // Return the updated profile (never the raw user row: it has passwordHash)
        return this.getPublicProfile(userId);
    }

    // ============ OAuth login codes ============

    // After an OAuth login the gateway redirects the browser to the frontend.
    // Tokens must never ride in that URL (history, logs, Referer), so the
    // redirect carries only this opaque, single-use code, which the frontend
    // trades for the tokens via POST /auth/exchange.
    private static readonly LOGIN_CODE_TTL_SECONDS = 60;

    async createLoginCode(result: OAuthLoginResult): Promise<string> {
        const code = crypto.randomBytes(32).toString('base64url');
        await this.oauthStates.put(`login-code:${code}`, result, AuthService.LOGIN_CODE_TTL_SECONDS);
        return code;
    }

    /** Redeem a login code exactly once; throws if unknown, used or expired. */
    async exchangeLoginCode(code: string): Promise<OAuthLoginResult> {
        const result = typeof code === 'string' && code.length > 0 && code.length <= 128
            ? await this.oauthStates.take<OAuthLoginResult>(`login-code:${code}`)
            : null;
        if (!result) {
            throw new UnauthorizedException('Invalid or expired login code');
        }
        return result;
    }

    // ============ Lichess OAuth Methods ============

    // PKCE verifiers and OAuth states live in OAuthStateStore (Redis when
    // configured) so callbacks work across multiple gateway instances.
    private static readonly OAUTH_STATE_TTL_SECONDS = 10 * 60;

    /**
     * Generate Lichess OAuth URL with PKCE
     * @param userId - If provided, links to existing account. If null, creates new account or logs in.
     */
    async getLichessAuthUrl(userId: string | null): Promise<{ url: string; state: string }> {
        const clientId = this.configService.get<string>('LICHESS_CLIENT_ID');
        const port = this.configService.get<string>('PORT') || '14000';
        const apiPrefix = this.configService.get<string>('API_PREFIX') || 'api/v1';
        // Redirect to backend API endpoint, not frontend
        const redirectUri = this.configService.get<string>('LICHESS_REDIRECT_URI') || 
            `http://localhost:${port}/${apiPrefix}/auth/lichess/callback`;

        // Generate PKCE code verifier and challenge
        const codeVerifier = this.generateCodeVerifier();
        const codeChallenge = this.generateCodeChallenge(codeVerifier);
        
        // Generate state for CSRF protection
        const state = crypto.randomBytes(32).toString('hex');

        // Store verifier with state (single use, expires in 10 minutes).
        // userId null = login/register flow, string = account linking flow.
        await this.oauthStates.put(
            `lichess:${state}`,
            { verifier: codeVerifier, userId },
            AuthService.OAUTH_STATE_TTL_SECONDS,
        );

        const params = new URLSearchParams({
            response_type: 'code',
            client_id: clientId || '',
            redirect_uri: redirectUri,
            scope: 'preference:read',
            code_challenge_method: 'S256',
            code_challenge: codeChallenge,
            state,
        });

        return {
            url: `https://lichess.org/oauth?${params.toString()}`,
            state,
        };
    }

    /**
     * Handle Lichess OAuth callback
     * Supports both login/register (userId=null) and account linking (userId=string)
     */
    async handleLichessCallback(code: string, state: string): Promise<{ 
        username: string; 
        userId: string; 
        isNewUser: boolean;
        tokens?: { accessToken: string; refreshToken: string; expiresIn: number };
    }> {
        // Validate state and get stored data (single use: removed on read)
        const storedData = await this.oauthStates.take<{ verifier: string; userId: string | null }>(`lichess:${state}`);
        if (!storedData) {
            throw new BadRequestException('Invalid or expired state parameter');
        }

        const { verifier, userId: existingUserId } = storedData;

        const clientId = this.configService.get<string>('LICHESS_CLIENT_ID');
        const port = this.configService.get<string>('PORT') || '14000';
        const apiPrefix = this.configService.get<string>('API_PREFIX') || 'api/v1';
        // Must match the redirect URI used in getLichessAuthUrl
        const redirectUri = this.configService.get<string>('LICHESS_REDIRECT_URI') || 
            `http://localhost:${port}/${apiPrefix}/auth/lichess/callback`;

        // Exchange code for access token
        const tokenResponse = await fetch('https://lichess.org/api/token', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
            },
            body: new URLSearchParams({
                grant_type: 'authorization_code',
                code,
                code_verifier: verifier,
                redirect_uri: redirectUri,
                client_id: clientId || '',
            }).toString(),
        });

        if (!tokenResponse.ok) {
            const errorText = await tokenResponse.text();
            this.logger.error(`Lichess token exchange failed: ${errorText}`);
            throw new BadRequestException('Failed to exchange authorization code');
        }

        const tokenData = await tokenResponse.json();
        const lichessAccessToken = tokenData.access_token;

        // Get user info from Lichess
        const userResponse = await fetch('https://lichess.org/api/account', {
            headers: {
                'Authorization': `Bearer ${lichessAccessToken}`,
            },
        });

        if (!userResponse.ok) {
            throw new BadRequestException('Failed to get Lichess user info');
        }

        const lichessUser = await userResponse.json();
        const lichessUsername = lichessUser.username;
        const lichessUserId = lichessUser.id;

        // CASE 1: Linking to existing account
        if (existingUserId) {
            // Check if another user already has this Lichess account (case-insensitive)
            const existingOtherUser = await this.prisma.linkedAccount.findFirst({
                where: {
                    platform: 'LICHESS',
                    platformUsername: { equals: lichessUsername, mode: 'insensitive' },
                    userId: { not: existingUserId },
                },
            });
            if (existingOtherUser) {
                throw new BadRequestException('This Lichess account is already linked to another user.');
            }

            await this.prisma.linkedAccount.upsert({
                where: {
                    userId_platform: {
                        userId: existingUserId,
                        platform: 'LICHESS',
                    },
                },
                update: {
                    platformUsername: lichessUsername,
                    platformUserId: lichessUserId,
                    accessToken: lichessAccessToken,
                },
                create: {
                    userId: existingUserId,
                    platform: 'LICHESS',
                    platformUsername: lichessUsername,
                    platformUserId: lichessUserId,
                    accessToken: lichessAccessToken,
                },
            });

            this.logger.log(`Lichess account ${lichessUsername} linked to user ${existingUserId}`);
            return { username: lichessUsername, userId: existingUserId, isNewUser: false };
        }

        // CASE 2: Login or Register via Lichess OAuth
        // Check if this Lichess account is already linked to a user (case-insensitive)
        const existingLink = await this.prisma.linkedAccount.findFirst({
            where: {
                platform: 'LICHESS',
                platformUsername: { equals: lichessUsername, mode: 'insensitive' },
            },
            include: { user: true },
        });

        if (existingLink) {
            // User exists - log them in
            const user = await this.prisma.user.findUnique({
                where: { id: existingLink.userId },
                include: { linkedAccounts: true },
            });

            if (!user) {
                throw new BadRequestException('User account not found');
            }

            // Update access token
            await this.prisma.linkedAccount.update({
                where: { id: existingLink.id },
                data: { 
                    accessToken: lichessAccessToken,
                    platformUserId: lichessUserId,
                },
            });

            const tokens = await this.generateTokens(user);
            this.logger.log(`Lichess login successful for ${lichessUsername}`);
            
            return { 
                username: lichessUsername, 
                userId: user.id, 
                isNewUser: false,
                tokens: tokens.tokens,
            };
        }

        // New user - create account (no avatar - user can connect Google for avatar)
        const newUser = await this.prisma.user.create({
            data: {
                email: `${lichessUsername.toLowerCase()}@lichess.oauth`,
                username: lichessUsername,
                emailVerified: true,
                linkedAccounts: {
                    create: {
                        platform: 'LICHESS',
                        platformUsername: lichessUsername,
                        platformUserId: lichessUserId,
                        accessToken: lichessAccessToken,
                    },
                },
            },
            include: { linkedAccounts: true },
        });

        const tokens = await this.generateTokens(newUser);
        this.logger.log(`New user ${lichessUsername} created via Lichess OAuth`);

        return { 
            username: lichessUsername, 
            userId: newUser.id, 
            isNewUser: true,
            tokens: tokens.tokens,
        };
    }

    /**
     * Disconnect Lichess account
     */
    async disconnectLichess(userId: string): Promise<void> {
        await this.prisma.linkedAccount.deleteMany({
            where: {
                userId,
                platform: 'LICHESS',
            },
        });
    }

    // PKCE helpers
    private generateCodeVerifier(): string {
        return crypto.randomBytes(32).toString('base64url');
    }

    private generateCodeChallenge(verifier: string): string {
        return crypto.createHash('sha256').update(verifier).digest('base64url');
    }


    // ============ Google OAuth Methods ============


    /**
     * Generate Google OAuth URL
     */
    async getGoogleAuthUrl(): Promise<{ url: string; state: string }> {
        const clientId = this.configService.get<string>('GOOGLE_CLIENT_ID');
        const port = this.configService.get<string>('PORT') || '14000';
        const apiPrefix = this.configService.get<string>('API_PREFIX') || 'api/v1';
        const redirectUri = this.configService.get<string>('GOOGLE_REDIRECT_URI') || 
            `http://localhost:${port}/${apiPrefix}/auth/google/callback`;

        // Generate state for CSRF protection
        const state = crypto.randomBytes(32).toString('hex');

        // Store state (single use, expires in 10 minutes)
        await this.oauthStates.put(`google:${state}`, { createdAt: Date.now() }, AuthService.OAUTH_STATE_TTL_SECONDS);

        const params = new URLSearchParams({
            client_id: clientId || '',
            redirect_uri: redirectUri,
            response_type: 'code',
            scope: 'openid email profile',
            access_type: 'offline',
            state,
            prompt: 'consent',
        });

        return {
            url: `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`,
            state,
        };
    }

    /**
     * Handle Google OAuth callback
     */
    async handleGoogleCallback(code: string, state: string): Promise<{
        email: string;
        name: string;
        username: string;
        userId: string;
        isNewUser: boolean;
        tokens: { accessToken: string; refreshToken: string; expiresIn: number };
    }> {
        // Validate state (single use: removed on read)
        const storedState = await this.oauthStates.take(`google:${state}`);
        if (!storedState) {
            throw new BadRequestException('Invalid or expired state parameter');
        }

        const clientId = this.configService.get<string>('GOOGLE_CLIENT_ID');
        const clientSecret = this.configService.get<string>('GOOGLE_CLIENT_SECRET');
        const port = this.configService.get<string>('PORT') || '14000';
        const apiPrefix = this.configService.get<string>('API_PREFIX') || 'api/v1';
        const redirectUri = this.configService.get<string>('GOOGLE_REDIRECT_URI') || 
            `http://localhost:${port}/${apiPrefix}/auth/google/callback`;

        // Exchange code for access token
        const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
            },
            body: new URLSearchParams({
                code,
                client_id: clientId || '',
                client_secret: clientSecret || '',
                redirect_uri: redirectUri,
                grant_type: 'authorization_code',
            }).toString(),
        });

        if (!tokenResponse.ok) {
            const errorText = await tokenResponse.text();
            this.logger.error(`Google token exchange failed: ${errorText}`);
            throw new BadRequestException('Failed to exchange authorization code');
        }

        const tokenData = await tokenResponse.json();
        const googleAccessToken = tokenData.access_token;

        // Get user info from Google
        const userResponse = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
            headers: {
                'Authorization': `Bearer ${googleAccessToken}`,
            },
        });

        if (!userResponse.ok) {
            throw new BadRequestException('Failed to get Google user info');
        }

        const googleUser = await userResponse.json();
        const email = googleUser.email;
        const name = googleUser.name || email.split('@')[0];
        const googleId = googleUser.id;
        const googleAvatarUrl = googleUser.picture || null; // Google profile picture URL

        // Check if user exists with this email
        let user = await this.prisma.user.findUnique({
            where: { email },
            include: { linkedAccounts: true, profile: true },
        });

        let isNewUser = false;

        if (user) {
            // User exists - update or create Google linked account
            const existingGoogleLink = user.linkedAccounts?.find(a => a.platform === 'GOOGLE');
            
            if (existingGoogleLink) {
                await this.prisma.linkedAccount.update({
                    where: { id: existingGoogleLink.id },
                    data: { 
                        accessToken: googleAccessToken,
                        platformUserId: googleId,
                        avatarUrl: googleAvatarUrl,
                    },
                });
            } else {
                await this.prisma.linkedAccount.create({
                    data: {
                        userId: user.id,
                        platform: 'GOOGLE',
                        platformUsername: email,
                        platformUserId: googleId,
                        avatarUrl: googleAvatarUrl,
                        accessToken: googleAccessToken,
                    },
                });
            }

            // Update user profile avatar with Google avatar
            if (googleAvatarUrl) {
                await this.prisma.userProfile.upsert({
                    where: { userId: user.id },
                    update: { avatarUrl: googleAvatarUrl },
                    create: { userId: user.id, avatarUrl: googleAvatarUrl },
                });
            }

            // Refresh user with linked accounts
            user = await this.prisma.user.findUnique({
                where: { id: user.id },
                include: { linkedAccounts: true, profile: true },
            });
        } else {
            // Create new user
            // Generate a unique username from name or email
            let username = name.toLowerCase().replace(/[^a-z0-9]/g, '_').substring(0, 20);
            
            // Check if username exists and make it unique
            const existingUsername = await this.prisma.user.findUnique({ where: { username } });
            if (existingUsername) {
                username = `${username}_${Date.now().toString(36)}`;
            }

            user = await this.prisma.user.create({
                data: {
                    email,
                    username,
                    emailVerified: true,
                    linkedAccounts: {
                        create: {
                            platform: 'GOOGLE',
                            platformUsername: email,
                            platformUserId: googleId,
                            avatarUrl: googleAvatarUrl,
                            accessToken: googleAccessToken,
                        },
                    },
                    profile: googleAvatarUrl ? {
                        create: {
                            avatarUrl: googleAvatarUrl,
                        },
                    } : undefined,
                },
                include: { linkedAccounts: true, profile: true },
            });

            isNewUser = true;
            this.logger.log(`New user ${username} created via Google OAuth`);
        }

        const tokens = await this.generateTokens(user);

        return {
            email,
            name,
            username: user!.username,
            userId: user!.id,
            isNewUser,
            tokens: tokens.tokens,
        };
    }

}
