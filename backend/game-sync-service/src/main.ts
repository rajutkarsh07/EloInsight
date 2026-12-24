import { NestFactory } from '@nestjs/core';
import { ValidationPipe, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppModule } from './app.module';

async function bootstrap() {
    const logger = new Logger('GameSyncService');

    const app = await NestFactory.create(AppModule, {
        logger: ['error', 'warn', 'log', 'debug', 'verbose'],
    });

    // Global validation pipe
    app.useGlobalPipes(
        new ValidationPipe({
            whitelist: true,
            transform: true,
            forbidNonWhitelisted: true,
        }),
    );

    // CORS: game-sync is an internal service called server-to-server by the
    // API gateway, so browsers are not allowed by default. Set CORS_ORIGIN
    // explicitly to allow specific origins (never a credentialed wildcard).
    if (process.env.CORS_ORIGIN) {
        app.enableCors({
            origin: process.env.CORS_ORIGIN.split(',').map((o) => o.trim()),
            methods: ['GET', 'POST'],
            credentials: true,
        });
    }

    if (!process.env.INTERNAL_API_KEY) {
        logger.warn('INTERNAL_API_KEY is not set: /sync/* endpoints will reject all requests');
    }

    // Get port from config
    const configService = app.get(ConfigService);
    const port = configService.get<number>('PORT', 14002);

    await app.listen(port);

    logger.log(`🎮 Game Sync Service running on port ${port}`);
    logger.log(`📅 Cron sync enabled: ${configService.get('SYNC_CRON', '0 */6 * * *')}`);
}

bootstrap();
