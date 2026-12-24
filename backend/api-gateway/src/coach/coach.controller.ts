import {
    ArgumentsHost,
    Body,
    Catch,
    Controller,
    ExceptionFilter,
    Get,
    HttpCode,
    HttpStatus,
    Param,
    ParseIntPipe,
    ParseUUIDPipe,
    Post,
    Request,
    UseFilters,
    UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { IsIn, IsOptional } from 'class-validator';
import type { Request as ExpressRequest, Response } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CoachError } from './coach.errors';
import { CoachService, CoachStatusView, ExplainResult, GameExplanationsView } from './coach.service';
import { EXPLANATION_KINDS, ExplanationKind } from './domain/explanation.schema';

export class ExplainMoveDto {
    @IsOptional()
    @IsIn(EXPLANATION_KINDS as unknown as string[])
    kind?: ExplanationKind;
}

/** Sends CoachError bodies as-is and adds Retry-After when the error has one. */
@Catch(CoachError)
export class CoachErrorFilter implements ExceptionFilter {
    catch(err: CoachError, host: ArgumentsHost) {
        const res = host.switchToHttp().getResponse<Response>();
        if (res.headersSent) return;
        if (err.retryAfterSeconds !== undefined) res.setHeader('Retry-After', String(err.retryAfterSeconds));
        res.status(err.getStatus()).json(err.getResponse());
    }
}

const MAX_MOVE_INDEX = 2_000;

/** Abort the provider call if the client goes away before we answer. */
function abortOnDisconnect(req: ExpressRequest): AbortSignal {
    const controller = new AbortController();
    req.on?.('close', () => {
        if (!req.res?.writableEnded) controller.abort();
    });
    return controller.signal;
}

@ApiTags('coach')
@ApiBearerAuth('JWT-auth')
@UseGuards(JwtAuthGuard)
@UseFilters(CoachErrorFilter)
@Controller('coach')
export class CoachController {
    constructor(private readonly coach: CoachService) {}

    @Get('status')
    @ApiOperation({ summary: 'Whether the AI coach is available, and the caller’s daily explanation quota' })
    @ApiResponse({ status: 200, description: 'Coach status' })
    status(@Request() req: any): Promise<CoachStatusView> {
        return this.coach.status(req.user.id);
    }

    @Get('games/:gameId/explanations')
    @ApiOperation({
        summary: 'Coaching moments of an analysed game with their stored explanations',
        description: 'Never generates anything and never uses quota.',
    })
    @ApiParam({ name: 'gameId', description: 'Game identifier' })
    @ApiResponse({ status: 200, description: 'Moments and explanations' })
    @ApiResponse({ status: 404, description: 'Game not found (or not yours)' })
    @ApiResponse({ status: 409, description: 'Game not analysed yet' })
    list(@Param('gameId', ParseUUIDPipe) gameId: string, @Request() req: any): Promise<GameExplanationsView> {
        return this.coach.listForGame(req.user.id, gameId);
    }

    @Post('games/:gameId/moves/:moveIndex/explanation')
    @HttpCode(HttpStatus.OK)
    @Throttle({ default: { limit: 10, ttl: 60_000 } })
    @ApiOperation({
        summary: 'Explain one key moment of an analysed game',
        description:
            'Returns the stored explanation when there is one (no quota used); otherwise generates one from the ' +
            'Stockfish analysis, using one of the caller’s daily generations.',
    })
    @ApiParam({ name: 'gameId', description: 'Game identifier' })
    @ApiParam({ name: 'moveIndex', description: '1-based index into the game’s moves' })
    @ApiResponse({ status: 200, description: 'Explanation (status: cached | generated)' })
    @ApiResponse({ status: 404, description: 'Game not found, or the move is not a coaching moment' })
    @ApiResponse({ status: 409, description: 'Game not analysed, or the analysis changed during generation' })
    @ApiResponse({ status: 422, description: 'Stored analysis unusable, or the model declined' })
    @ApiResponse({ status: 429, description: 'Daily explanation limit reached (Retry-After)' })
    @ApiResponse({ status: 502, description: 'No valid explanation after one retry' })
    @ApiResponse({ status: 503, description: 'Coach unavailable, busy, at capacity, or still generating (Retry-After)' })
    @ApiResponse({ status: 504, description: 'Provider timed out' })
    explain(
        @Param('gameId', ParseUUIDPipe) gameId: string,
        @Param('moveIndex', ParseIntPipe) moveIndex: number,
        @Body() body: ExplainMoveDto,
        @Request() req: any,
    ): Promise<ExplainResult> {
        if (moveIndex < 1 || moveIndex > MAX_MOVE_INDEX) throw new CoachError('invalid_request', { detail: 'Invalid move index' });
        return this.coach.explain({
            userId: req.user.id,
            gameId,
            moveIndex,
            kind: body?.kind ?? 'standard',
            signal: abortOnDisconnect(req),
        });
    }
}
