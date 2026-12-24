import { Controller, Post, Body, HttpCode, HttpStatus, Get, Query, UseGuards, Req, Res } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse, ApiQuery, ApiBearerAuth } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { AuthService, OAuthLoginResult } from './auth.service';
import { AuthResponseDto } from './dto/auth.dto';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { Request, Response } from 'express';
import { ConfigService } from '@nestjs/config';

@ApiTags('auth')
@Controller('auth')
export class AuthController {
    constructor(
        private authService: AuthService,
        private configService: ConfigService,
    ) { }

    @Post('refresh')
    @HttpCode(HttpStatus.OK)
    @ApiOperation({ summary: 'Refresh access token' })
    @ApiResponse({
        status: 200,
        description: 'Token refreshed successfully',
        type: AuthResponseDto,
    })
    @ApiResponse({ status: 401, description: 'Invalid refresh token' })
    async refresh(@Body('refreshToken') refreshToken: string): Promise<AuthResponseDto> {
        return this.authService.refreshToken(refreshToken);
    }

    @Post('exchange')
    @HttpCode(HttpStatus.OK)
    @Throttle({ default: { limit: 10, ttl: 60_000 } })
    @ApiOperation({ summary: 'Exchange a one-time OAuth login code for tokens' })
    @ApiResponse({ status: 200, description: 'Tokens for the signed-in user' })
    @ApiResponse({ status: 401, description: 'Invalid, used or expired code' })
    async exchange(@Body('code') code: string) {
        return this.authService.exchangeLoginCode(code);
    }

    /** Redirect to the frontend callback with a one-time code (never tokens). */
    private async redirectWithLoginCode(res: Response, result: OAuthLoginResult) {
        const frontendUrl = this.configService.get<string>('FRONTEND_URL') || 'http://localhost:5173';
        const code = await this.authService.createLoginCode(result);
        res.redirect(`${frontendUrl}/auth/callback?${new URLSearchParams({ code }).toString()}`);
    }

    // ============ Lichess OAuth Endpoints ============

    @Get('lichess/login')
    @ApiOperation({ summary: 'Login or register via Lichess OAuth' })
    @ApiResponse({ status: 302, description: 'Redirects to Lichess OAuth page' })
    async lichessLogin(@Res() res: Response) {
        // null userId means login/register flow
        const { url } = await this.authService.getLichessAuthUrl(null);
        res.redirect(url);
    }

    @Get('lichess/login/url')
    @ApiOperation({ summary: 'Get Lichess OAuth URL for login (for SPA)' })
    @ApiResponse({ status: 200, description: 'Returns the OAuth URL' })
    async getLichessLoginUrl() {
        // null userId means login/register flow
        const { url, state } = await this.authService.getLichessAuthUrl(null);
        return { url, state };
    }

    @Get('lichess')
    @UseGuards(JwtAuthGuard)
    @ApiBearerAuth()
    @ApiOperation({ summary: 'Link Lichess account to existing user' })
    @ApiResponse({ status: 302, description: 'Redirects to Lichess OAuth page' })
    async lichessLink(@Req() req: Request, @Res() res: Response) {
        const user = req.user as { id: string };
        const { url } = await this.authService.getLichessAuthUrl(user.id);
        res.redirect(url);
    }

    @Get('lichess/url')
    @UseGuards(JwtAuthGuard)
    @ApiBearerAuth()
    @ApiOperation({ summary: 'Get Lichess OAuth URL for linking (for SPA)' })
    @ApiResponse({ status: 200, description: 'Returns the OAuth URL' })
    async getLichessLinkUrl(@Req() req: Request) {
        const user = req.user as { id: string };
        const { url, state } = await this.authService.getLichessAuthUrl(user.id);
        return { url, state };
    }

    @Get('lichess/callback')
    @ApiOperation({ summary: 'Handle Lichess OAuth callback' })
    @ApiQuery({ name: 'code', description: 'Authorization code from Lichess' })
    @ApiQuery({ name: 'state', description: 'State parameter for CSRF protection' })
    @ApiResponse({ status: 302, description: 'Redirects to appropriate page on success' })
    async lichessCallback(
        @Query('code') code: string,
        @Query('state') state: string,
        @Res() res: Response,
    ) {
        const frontendUrl = this.configService.get<string>('FRONTEND_URL') || 'http://localhost:5173';
        
        try {
            const result = await this.authService.handleLichessCallback(code, state);
            
            if (result.tokens) {
                // Login/Register flow
                await this.redirectWithLoginCode(res, {
                    provider: 'lichess',
                    username: result.username,
                    isNewUser: result.isNewUser,
                    ...result.tokens,
                });
            } else {
                // Linking flow - redirect to settings
                res.redirect(`${frontendUrl}/settings?lichess=connected&username=${encodeURIComponent(result.username)}`);
            }
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'OAuth failed';
            res.redirect(`${frontendUrl}/login?error=${encodeURIComponent(errorMessage)}`);
        }
    }

    @Post('lichess/disconnect')
    @UseGuards(JwtAuthGuard)
    @ApiBearerAuth()
    @HttpCode(HttpStatus.OK)
    @ApiOperation({ summary: 'Disconnect Lichess account' })
    @ApiResponse({ status: 200, description: 'Lichess account disconnected' })
    async disconnectLichess(@Req() req: Request) {
        const user = req.user as { id: string };
        await this.authService.disconnectLichess(user.id);
        return { message: 'Lichess account disconnected' };
    }

    // ============ Google OAuth Endpoints ============

    @Get('google/login')
    @ApiOperation({ summary: 'Login or register via Google OAuth' })
    @ApiResponse({ status: 302, description: 'Redirects to Google OAuth page' })
    async googleLogin(@Res() res: Response) {
        const { url } = await this.authService.getGoogleAuthUrl();
        res.redirect(url);
    }

    @Get('google/url')
    @ApiOperation({ summary: 'Get Google OAuth URL (for SPA)' })
    @ApiResponse({ status: 200, description: 'Returns the OAuth URL' })
    async getGoogleAuthUrl() {
        const { url, state } = await this.authService.getGoogleAuthUrl();
        return { url, state };
    }

    @Get('google/callback')
    @ApiOperation({ summary: 'Handle Google OAuth callback' })
    @ApiQuery({ name: 'code', description: 'Authorization code from Google' })
    @ApiQuery({ name: 'state', description: 'State parameter for CSRF protection' })
    @ApiResponse({ status: 302, description: 'Redirects to appropriate page on success' })
    async googleCallback(
        @Query('code') code: string,
        @Query('state') state: string,
        @Res() res: Response,
    ) {
        const frontendUrl = this.configService.get<string>('FRONTEND_URL') || 'http://localhost:5173';
        
        try {
            const result = await this.authService.handleGoogleCallback(code, state);
            
            await this.redirectWithLoginCode(res, {
                provider: 'google',
                username: result.username,
                isNewUser: result.isNewUser,
                ...result.tokens,
            });
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'OAuth failed';
            res.redirect(`${frontendUrl}/login?error=${encodeURIComponent(errorMessage)}`);
        }
    }
}
