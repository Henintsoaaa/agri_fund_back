import {
  Controller,
  Post,
  Get,
  Body,
  Param,
  Req,
  Headers,
  HttpCode,
  BadRequestException,
  UseGuards,
} from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { BetterAuthGuard } from '../common/guards/better-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { PaymentService } from './payment.service';

type AuthenticatedPaymentRequest = Request & {
  user: { id: string; role: string };
};

@Controller('payment')
export class PaymentController {
  constructor(private readonly paymentService: PaymentService) {}

  /**
   * POST /payment/process
   * Initier un paiement
   */
  @Post('process')
  @UseGuards(BetterAuthGuard, RolesGuard)
  @Roles('INVESTOR', 'ADMIN')
  async processPayment(
    @Body()
    body: {
      investmentId: string;
      amount: number;
      provider?: 'STRIPE' | 'PAYPAL' | 'BANK_TRANSFER';
    },
    @Req() req: AuthenticatedPaymentRequest,
  ) {
    return await this.paymentService.processPayment(
      body.investmentId,
      body.amount,
      body.provider || 'STRIPE',
      req.user, // Pass user for authorization check
    );
  }

  @Post('paypal/capture/:transactionId')
  @UseGuards(BetterAuthGuard, RolesGuard)
  @Roles('INVESTOR', 'ADMIN')
  async capturePayPalOrder(
    @Param('transactionId') transactionId: string,
    @Body() body: { orderId?: string },
    @Req() req: AuthenticatedPaymentRequest,
  ) {
    if (!body?.orderId) {
      throw new BadRequestException('Identifiant de commande PayPal manquant.');
    }
    return this.paymentService.capturePayPalOrder(
      transactionId,
      body.orderId,
      req.user,
    );
  }

  /**
   * POST /payment/refund/:transactionId
   * Créer un remboursement
   */
  @Post('refund/:transactionId')
  @UseGuards(BetterAuthGuard, RolesGuard)
  @Roles('ADMIN')
  async refundPayment(
    @Param('transactionId') transactionId: string,
    @Body()
    body?: {
      amount?: number;
      reason?: string;
    },
  ) {
    return await this.paymentService.refundPayment(
      transactionId,
      body?.amount,
      body?.reason,
    );
  }

  /**
   * GET /payment/verify/:providerTransactionId
   * Vérifier une transaction chez le provider
   */
  @Get('verify/:providerTransactionId')
  @UseGuards(BetterAuthGuard, RolesGuard)
  @Roles('ADMIN')
  async verifyTransaction(
    @Param('providerTransactionId') providerTransactionId: string,
    @Body() body: { provider: string },
  ) {
    return await this.paymentService.verifyTransaction(
      providerTransactionId,
      body.provider,
    );
  }

  /**
   * GET /payment/status/:transactionId
   * Obtenir le status d'une transaction
   */
  @Get('status/:transactionId')
  @UseGuards(BetterAuthGuard, RolesGuard)
  @Roles('INVESTOR', 'ADMIN')
  async getProviderStatus(
    @Param('transactionId') transactionId: string,
    @Req() req: AuthenticatedPaymentRequest,
  ) {
    return await this.paymentService.getProviderStatus(
      transactionId,
      req.user, // Pass user for authorization check
    );
  }
}

/**
 * Contrôleur séparé pour les webhooks (nécessite raw body)
 */
@Controller('webhook')
export class WebhookController {
  constructor(private readonly paymentService: PaymentService) {}

  /**
   * POST /webhook/stripe
   * Recevoir les webhooks Stripe
   */
  @Post('stripe')
  @HttpCode(200)
  async handleStripeWebhook(
    @Req() req: RawBodyRequest<Request>,
    @Headers('stripe-signature') signature: string,
  ) {
    if (!signature) {
      throw new BadRequestException('Stripe signature manquante');
    }

    if (!req.rawBody) {
      throw new BadRequestException('Raw body manquant');
    }

    return await this.paymentService.handleWebhook(
      'STRIPE',
      req.rawBody,
      signature,
    );
  }

  /**
   * POST /webhook/paypal
   * Recevoir les webhooks PayPal
   */
  @Post('paypal')
  @HttpCode(200)
  async handlePayPalWebhook(@Req() req: RawBodyRequest<Request>) {
    if (!req.rawBody) {
      throw new BadRequestException('Raw body manquant');
    }

    const headerNames = [
      'paypal-auth-algo',
      'paypal-cert-url',
      'paypal-transmission-id',
      'paypal-transmission-sig',
      'paypal-transmission-time',
    ];
    const headers = Object.fromEntries(
      headerNames.flatMap((name) => {
        const value = req.headers[name];
        return typeof value === 'string' ? [[name, value]] : [];
      }),
    );

    return await this.paymentService.handleWebhook(
      'PAYPAL',
      req.rawBody,
      '',
      headers,
    );
  }
}
