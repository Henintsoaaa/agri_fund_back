import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { ValidationPipe } from '@nestjs/common';
import cookieParser from 'cookie-parser';
import { NestExpressApplication } from '@nestjs/platform-express';
import { join } from 'path';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import helmet from 'helmet';
import { raw, type Request } from 'express';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bodyParser: false, // Required for Better Auth
  });

  app.use(
    '/webhook',
    raw({ type: 'application/json', limit: '2mb' }),
    (request: Request & { rawBody?: Buffer }, _response, next) => {
      request.rawBody = Buffer.isBuffer(request.body)
        ? request.body
        : undefined;
      next();
    },
  );

  // Serve static files from uploads directory
  // Use process.cwd() to get the current working directory (project root)
  app.useStaticAssets(join(process.cwd(), 'uploads'), {
    prefix: '/uploads/',
  });

  app.set('trust proxy', 1);

  app.use(
    helmet({
      contentSecurityPolicy: false,
      crossOriginEmbedderPolicy: false,
    }),
  );

  app.use(cookieParser());

  app.enableCors({
    origin: process.env.CORS_ORIGIN?.split(',') || [
      'http://localhost:5173',
      'http://localhost:3000',
    ], // Safe default for development
    methods: 'GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS',
    allowedHeaders: ['Content-Type', 'Authorization'],
    credentials: true,
  });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true, // Strips properties not defined in the DTO
      transform: true, // Automatically transforms payload to DTO types
    }),
  );

  const swaggerEnabled = process.env.SWAGGER_ENABLED !== 'false';
  if (swaggerEnabled) {
    const swaggerPath = process.env.SWAGGER_PATH || 'api/docs';
    const config = new DocumentBuilder()
      .setTitle('Amonita API')
      .setDescription('API documentation for Amonita backend')
      .setVersion('1.0.0')
      .addCookieAuth('session', {
        type: 'apiKey',
        in: 'cookie',
      })
      .build();

    const documentFactory = () => SwaggerModule.createDocument(app, config);
    SwaggerModule.setup(swaggerPath, app, documentFactory);
  }

  await app.listen(process.env.PORT ?? 3000);
}
bootstrap();
