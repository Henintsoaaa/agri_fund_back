import {
  Injectable,
  BadRequestException,
  NotFoundException,
  InternalServerErrorException,
  ForbiddenException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { TransactionService } from '../transaction/transaction.service';
import Stripe from 'stripe';
import { TransactionStatus, TransactionType } from '@/generated/prisma/enums';
import { LoggerService } from '../common/logger/logger.service';

type PaymentUser = { id: string; role: string };

type PaymentInvestment = {
  id: string;
  userId: string;
  amount: number;
  status: string;
  projectStageId: string;
  projectStage: {
    projectId: string;
    title: string;
    project: { title: string };
  };
};

type PaymentTransaction = {
  id: string;
  investmentId: string;
  amount: number;
  type: TransactionType;
  provider: string;
  providerTransactionId: string | null;
  status: TransactionStatus;
  investment: PaymentInvestment & {
    user: { id: string; name: string; email: string };
  };
};

type PayPalAmount = { value: string; currency_code: string };
type PayPalOrder = {
  id?: string;
  status?: string;
  create_time?: string;
  links?: Array<{ rel: string; href: string }>;
  purchase_units?: Array<{
    amount?: PayPalAmount;
    payments?: {
      captures?: Array<{
        id?: string;
        status?: string;
        amount?: PayPalAmount;
      }>;
    };
  }>;
};
type PayPalWebhookEvent = {
  event_type: string;
  resource?: {
    id?: string;
    custom_id?: string;
    amount?: PayPalAmount;
    supplementary_data?: { related_ids?: { order_id?: string } };
  };
};
type PayPalWebhookVerification = { verification_status?: string };
type PayPalApiError = {
  name?: string;
  details?: Array<{ description?: string }>;
};

@Injectable()
export class PaymentService {
  private stripe: Stripe | null = null;
  private readonly logger = new LoggerService('PaymentService');

  constructor(
    private readonly prisma: PrismaService,
    private readonly transactionService: TransactionService,
  ) {
    // Initialiser Stripe avec la clé secrète
    const stripeKey = process.env.STRIPE_SECRET_KEY;
    if (!stripeKey) {
      this.logger.warn(
        'STRIPE_SECRET_KEY not configured. Payment features will not work.',
      );
    } else {
      this.stripe = new Stripe(stripeKey, {
        apiVersion: '2026-02-25.clover',
      });
    }
  }

  public constructWebhookEvent(
    body: Buffer,
    sig: string,
    endpointSecret: string,
  ): Stripe.Event {
    return this.getStripe().webhooks.constructEvent(body, sig, endpointSecret);
  }

  private getStripe() {
    if (!this.stripe) {
      throw new ServiceUnavailableException(
        'Le paiement Stripe n’est pas configuré.',
      );
    }
    return this.stripe;
  }

  private getErrorMessage(error: unknown) {
    return error instanceof Error ? error.message : 'Erreur inconnue';
  }

  /**
   * Envoie la demande de paiement au provider externe.
   */
  async processPayment(
    investmentId: string,
    amount: number,
    provider: 'STRIPE' | 'PAYPAL' | 'BANK_TRANSFER' = 'STRIPE',
    user?: PaymentUser,
  ) {
    if (!Number.isInteger(amount) || amount <= 0) {
      throw new BadRequestException(
        'Le montant doit être un nombre entier supérieur à 0 MGA.',
      );
    }

    // Vérifier que l'investissement existe
    const investment = (await this.prisma.investment.findUnique({
      where: { id: investmentId },
      include: {
        user: true,
        projectStage: {
          include: {
            project: true,
          },
        },
      },
    })) as PaymentInvestment | null;

    if (!investment) {
      throw new NotFoundException('Investissement introuvable');
    }

    if (investment.status !== 'PENDING') {
      throw new BadRequestException(
        'Cet investissement ne peut plus être payé.',
      );
    }

    if (amount !== investment.amount) {
      throw new BadRequestException(
        'Le montant du paiement doit correspondre à celui de l’investissement.',
      );
    }

    // SECURITY: Verify that the user owns this investment (unless admin)
    if (user && user.role !== 'ADMIN' && investment.userId !== user.id) {
      throw new ForbiddenException(
        'Vous ne pouvez pas effectuer de paiement pour cet investissement',
      );
    }

    if (provider === 'PAYPAL' && process.env.PAYPAL_MGA_ENABLED !== 'true') {
      throw new ServiceUnavailableException(
        'Les paiements PayPal en MGA sont désactivés tant que leur compatibilité avec le compte marchand n’est pas confirmée.',
      );
    }

    // Créer la transaction PAYMENT PENDING
    const transaction = (await this.transactionService.createTransaction({
      investmentId,
      amount,
      type: TransactionType.PAYMENT,
      provider,
    })) as { id: string };

    try {
      if (provider === 'STRIPE') {
        return await this.processStripePayment(
          transaction.id,
          amount,
          investment,
        );
      } else if (provider === 'PAYPAL') {
        return await this.processPayPalPayment(
          transaction.id,
          amount,
          investment,
        );
      } else if (provider === 'BANK_TRANSFER') {
        return this.processBankTransfer(transaction.id, amount);
      } else {
        throw new BadRequestException('Provider de paiement non supporté');
      }
    } catch (error) {
      // Mettre à jour la transaction en FAILED
      await this.transactionService.updateTransactionStatus(
        transaction.id,
        TransactionStatus.FAILED,
      );
      throw error;
    }
  }

  /**
   * Traitement Stripe
   */
  private async processStripePayment(
    transactionId: string,
    amount: number,
    investment: PaymentInvestment,
  ) {
    try {
      const stripe = this.getStripe();
      // Créer un PaymentIntent Stripe
      const paymentIntent = await stripe.paymentIntents.create(
        {
          amount: Math.round(amount),
          currency: 'mga',
          automatic_payment_methods: {
            enabled: true,
          },
          metadata: {
            transactionId,
            investmentId: investment.id,
            userId: investment.userId,
            projectId: investment.projectStage.projectId,
            stageId: investment.projectStageId,
          },
          description: `Investissement dans ${investment.projectStage.project.title} - ${investment.projectStage.title}`,
        },
        { idempotencyKey: transactionId },
      );

      // Mettre à jour la transaction avec l'ID Stripe
      await this.prisma.transaction.update({
        where: { id: transactionId },
        data: {
          providerTransactionId: paymentIntent.id,
        },
      });

      return {
        provider: 'STRIPE',
        clientSecret: paymentIntent.client_secret,
        paymentIntentId: paymentIntent.id,
        transactionId,
        amount,
        status: 'PENDING',
      };
    } catch (error) {
      if (error instanceof ServiceUnavailableException) throw error;
      throw new InternalServerErrorException(
        `Erreur Stripe: ${this.getErrorMessage(error)}`,
      );
    }
  }

  private async processPayPalPayment(
    transactionId: string,
    amount: number,
    investment: PaymentInvestment,
  ) {
    const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:5173';
    const returnUrl = new URL('/payment/return', frontendUrl);
    returnUrl.searchParams.set('transactionId', transactionId);
    const cancelUrl = new URL('/payment/return', frontendUrl);
    cancelUrl.searchParams.set('transactionId', transactionId);
    cancelUrl.searchParams.set('cancelled', '1');

    const order = await this.paypalRequest<PayPalOrder>('/v2/checkout/orders', {
      method: 'POST',
      headers: { 'PayPal-Request-Id': transactionId },
      body: JSON.stringify({
        intent: 'CAPTURE',
        purchase_units: [
          {
            reference_id: transactionId,
            custom_id: transactionId,
            description: `Investissement dans ${investment.projectStage.project.title} - ${investment.projectStage.title}`,
            amount: {
              currency_code: 'MGA',
              value: String(Math.round(amount)),
            },
          },
        ],
        application_context: {
          return_url: returnUrl.toString(),
          cancel_url: cancelUrl.toString(),
          user_action: 'PAY_NOW',
        },
      }),
    });

    const approvalUrl = order.links?.find(
      (link: { rel: string }) => link.rel === 'approve',
    )?.href;
    if (!order.id || !approvalUrl) {
      throw new InternalServerErrorException(
        'PayPal n’a pas fourni de lien d’approbation.',
      );
    }

    await this.prisma.transaction.update({
      where: { id: transactionId },
      data: { providerTransactionId: order.id },
    });

    return {
      provider: 'PAYPAL',
      transactionId,
      orderId: order.id,
      approvalUrl,
      amount,
      currency: 'MGA',
      status: 'PENDING',
    };
  }

  /**
   * Traitement virement bancaire (instructions)
   */
  private processBankTransfer(transactionId: string, amount: number) {
    const { BANK_IBAN, BANK_BIC, BANK_BENEFICIARY } = process.env;
    if (!BANK_IBAN || !BANK_BIC || !BANK_BENEFICIARY) {
      throw new ServiceUnavailableException(
        'Les coordonnées de virement ne sont pas configurées. Contactez l’administrateur.',
      );
    }

    return {
      provider: 'BANK_TRANSFER',
      transactionId,
      amount,
      status: 'PENDING',
      instructions: {
        iban: BANK_IBAN,
        bic: BANK_BIC,
        beneficiary: BANK_BENEFICIARY,
        reference: `INV-${transactionId.substring(0, 8)}`,
        message: 'Virement bancaire - Validation manuelle requise',
      },
    };
  }

  private getPayPalBaseUrl() {
    const mode = process.env.PAYPAL_MODE || 'sandbox';
    if (mode !== 'sandbox' && mode !== 'live') {
      throw new ServiceUnavailableException(
        'PAYPAL_MODE doit être sandbox ou live.',
      );
    }
    return mode === 'live'
      ? 'https://api-m.paypal.com'
      : 'https://api-m.sandbox.paypal.com';
  }

  private async getPayPalAccessToken() {
    const clientId = process.env.PAYPAL_CLIENT_ID;
    const clientSecret = process.env.PAYPAL_CLIENT_SECRET;
    if (!clientId || !clientSecret) {
      throw new ServiceUnavailableException(
        'Les identifiants PayPal ne sont pas configurés.',
      );
    }

    const response = await fetch(`${this.getPayPalBaseUrl()}/v1/oauth2/token`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: 'grant_type=client_credentials',
    });
    const data = (await response.json()) as {
      access_token?: string;
      error_description?: string;
    };
    if (!response.ok || !data.access_token) {
      this.logger.error('PayPal access token request failed');
      throw new ServiceUnavailableException(
        'Impossible de se connecter à PayPal.',
      );
    }
    return data.access_token;
  }

  private async paypalRequest<T>(
    path: string,
    init: RequestInit = {},
  ): Promise<T> {
    const accessToken = await this.getPayPalAccessToken();
    const response = await fetch(`${this.getPayPalBaseUrl()}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        ...init.headers,
      },
    });
    const data = (await response.json()) as PayPalApiError;
    if (!response.ok) {
      this.logger.error(
        `PayPal API request failed (${response.status} ${data.name || 'unknown'})`,
      );
      throw new BadRequestException(
        data.details?.[0]?.description ||
          'PayPal n’a pas pu traiter la demande.',
      );
    }
    return data as T;
  }

  async capturePayPalOrder(
    transactionId: string,
    orderId: string,
    user?: { id: string; role: string },
  ) {
    const transaction = (await this.prisma.transaction.findUnique({
      where: { id: transactionId },
      include: { investment: true },
    })) as PaymentTransaction | null;
    if (!transaction) throw new NotFoundException('Transaction introuvable');
    if (
      user &&
      user.role !== 'ADMIN' &&
      transaction.investment.userId !== user.id
    ) {
      throw new ForbiddenException('Vous ne pouvez pas capturer ce paiement.');
    }
    if (
      transaction.provider !== 'PAYPAL' ||
      transaction.providerTransactionId !== orderId
    ) {
      throw new BadRequestException(
        'La commande PayPal ne correspond pas à cette transaction.',
      );
    }
    if (transaction.status === TransactionStatus.SUCCESS) {
      return { transactionId, status: 'SUCCESS' };
    }

    const order = await this.paypalRequest<PayPalOrder>(
      `/v2/checkout/orders/${encodeURIComponent(orderId)}/capture`,
      {
        method: 'POST',
        headers: { 'PayPal-Request-Id': `${transactionId}-capture` },
        body: '{}',
      },
    );
    const capture = order.purchase_units?.[0]?.payments?.captures?.[0];
    if (order.status !== 'COMPLETED' || capture?.status !== 'COMPLETED') {
      throw new BadRequestException('PayPal n’a pas confirmé le paiement.');
    }

    const captureAmount = Number(capture.amount?.value);
    if (
      captureAmount !== transaction.amount ||
      capture.amount?.currency_code !== 'MGA'
    ) {
      throw new BadRequestException(
        'Le montant confirmé par PayPal ne correspond pas à la transaction.',
      );
    }

    await this.transactionService.updateTransactionStatus(
      transactionId,
      TransactionStatus.SUCCESS,
    );
    return { transactionId, status: 'SUCCESS' };
  }

  private async verifyPayPalWebhook(
    event: PayPalWebhookEvent,
    headers: Record<string, string>,
  ) {
    const webhookId = process.env.PAYPAL_WEBHOOK_ID;
    if (!webhookId) {
      throw new ServiceUnavailableException(
        'PAYPAL_WEBHOOK_ID n’est pas configuré.',
      );
    }
    const verification = await this.paypalRequest<PayPalWebhookVerification>(
      '/v1/notifications/verify-webhook-signature',
      {
        method: 'POST',
        body: JSON.stringify({
          auth_algo: headers['paypal-auth-algo'],
          cert_url: headers['paypal-cert-url'],
          transmission_id: headers['paypal-transmission-id'],
          transmission_sig: headers['paypal-transmission-sig'],
          transmission_time: headers['paypal-transmission-time'],
          webhook_id: webhookId,
          webhook_event: event,
        }),
      },
    );
    if (verification.verification_status !== 'SUCCESS') {
      throw new BadRequestException('Signature webhook PayPal invalide.');
    }
  }

  /**
   * Reçoit callback du provider et met à jour transaction status (PENDING → SUCCESS/FAILED).
   */
  async handleWebhook(
    provider: string,
    rawBody: Buffer,
    signature: string,
    headers?: Record<string, string>,
  ) {
    if (provider === 'STRIPE') {
      return await this.handleStripeWebhook(rawBody, signature);
    } else if (provider === 'PAYPAL') {
      return await this.handlePayPalWebhook(rawBody, headers || {});
    } else {
      throw new BadRequestException('Provider non supporté');
    }
  }

  /**
   * Traitement webhook Stripe
   */
  private async handleStripeWebhook(rawBody: Buffer, signature: string) {
    const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

    if (!webhookSecret) {
      throw new InternalServerErrorException(
        'STRIPE_WEBHOOK_SECRET non configuré',
      );
    }

    let event: Stripe.Event;

    try {
      // Vérifier la signature du webhook
      event = this.getStripe().webhooks.constructEvent(
        rawBody,
        signature,
        webhookSecret,
      );
    } catch (error) {
      throw new BadRequestException(
        `Webhook signature invalide: ${this.getErrorMessage(error)}`,
      );
    }

    // Traiter les événements Stripe
    switch (event.type) {
      case 'payment_intent.succeeded':
        return await this.handlePaymentSuccess(event.data.object);

      case 'payment_intent.payment_failed':
        return await this.handlePaymentFailed(event.data.object);

      case 'refund.updated':
        return await this.handleStripeRefundUpdate(event.data.object);

      default:
        return { received: true, eventType: event.type };
    }
  }

  /**
   * Gestion succès de paiement
   */
  private async handlePaymentSuccess(paymentIntent: Stripe.PaymentIntent) {
    const transactionId = paymentIntent.metadata.transactionId;

    if (!transactionId) {
      throw new BadRequestException('Transaction ID manquant dans metadata');
    }

    const transaction = (await this.prisma.transaction.findUnique({
      where: { id: transactionId },
    })) as Pick<
      PaymentTransaction,
      'id' | 'amount' | 'provider' | 'providerTransactionId'
    > | null;
    if (
      !transaction ||
      transaction.provider !== 'STRIPE' ||
      transaction.providerTransactionId !== paymentIntent.id ||
      paymentIntent.currency !== 'mga' ||
      paymentIntent.amount !== Math.round(transaction.amount)
    ) {
      throw new BadRequestException(
        'Le PaymentIntent ne correspond pas à la transaction.',
      );
    }

    await this.transactionService.updateTransactionStatus(
      transactionId,
      TransactionStatus.SUCCESS,
    );

    return { received: true, status: 'SUCCESS', transactionId };
  }

  /**
   * Gestion échec de paiement
   */
  private async handlePaymentFailed(paymentIntent: Stripe.PaymentIntent) {
    const transactionId = paymentIntent.metadata.transactionId;

    if (!transactionId) {
      throw new BadRequestException('Transaction ID manquant dans metadata');
    }

    const transaction = (await this.prisma.transaction.findUnique({
      where: { id: transactionId },
    })) as Pick<
      PaymentTransaction,
      'id' | 'provider' | 'providerTransactionId'
    > | null;
    if (
      !transaction ||
      transaction.provider !== 'STRIPE' ||
      transaction.providerTransactionId !== paymentIntent.id
    ) {
      throw new BadRequestException(
        'Le PaymentIntent ne correspond pas à la transaction.',
      );
    }

    await this.transactionService.updateTransactionStatus(
      transactionId,
      TransactionStatus.FAILED,
    );

    return { received: true, status: 'FAILED', transactionId };
  }

  private async handleStripeRefundUpdate(refund: Stripe.Refund) {
    const refundTransactionId = refund.metadata?.refundTransactionId;
    if (!refundTransactionId) {
      throw new BadRequestException(
        'Identifiant de remboursement manquant dans les métadonnées Stripe.',
      );
    }

    const refundTransaction = (await this.prisma.transaction.findUnique({
      where: { id: refundTransactionId },
    })) as Pick<
      PaymentTransaction,
      'id' | 'provider' | 'type' | 'amount'
    > | null;
    if (
      !refundTransaction ||
      refundTransaction.provider !== 'STRIPE' ||
      refundTransaction.type !== TransactionType.REFUND ||
      refundTransaction.amount !== refund.amount ||
      refund.currency !== 'mga'
    ) {
      throw new BadRequestException(
        'Le remboursement Stripe ne correspond pas à la transaction.',
      );
    }

    if (refund.status === 'succeeded') {
      await this.prisma.transaction.update({
        where: { id: refundTransactionId },
        data: { providerTransactionId: refund.id },
      });
      await this.transactionService.updateTransactionStatus(
        refundTransactionId,
        TransactionStatus.SUCCESS,
      );
    } else if (refund.status === 'failed' || refund.status === 'canceled') {
      await this.transactionService.updateTransactionStatus(
        refundTransactionId,
        TransactionStatus.FAILED,
      );
    }

    return {
      received: true,
      status: refund.status,
      transactionId: refundTransactionId,
    };
  }

  private async handlePayPalWebhook(
    rawBody: Buffer,
    headers: Record<string, string>,
  ) {
    let event: PayPalWebhookEvent;
    try {
      event = JSON.parse(rawBody.toString('utf8')) as PayPalWebhookEvent;
    } catch {
      throw new BadRequestException('Payload webhook PayPal invalide.');
    }
    await this.verifyPayPalWebhook(event, headers);

    if (event.event_type === 'PAYMENT.CAPTURE.REFUNDED') {
      const refund = event.resource;
      if (!refund?.id || !refund.amount) {
        throw new BadRequestException(
          'Détails du remboursement manquants dans le webhook PayPal.',
        );
      }

      const refundTransaction = (await this.prisma.transaction.findFirst({
        where: {
          provider: 'PAYPAL',
          providerTransactionId: refund.id,
          type: TransactionType.REFUND,
        },
      })) as Pick<PaymentTransaction, 'id' | 'amount'> | null;
      if (
        !refundTransaction ||
        Number(refund.amount.value) !== refundTransaction.amount ||
        refund.amount.currency_code !== 'MGA'
      ) {
        throw new BadRequestException(
          'Le remboursement PayPal ne correspond pas à la transaction.',
        );
      }

      await this.transactionService.updateTransactionStatus(
        refundTransaction.id,
        TransactionStatus.SUCCESS,
      );
      return {
        received: true,
        eventType: event.event_type,
        transactionId: refundTransaction.id,
      };
    }

    if (
      event.event_type !== 'PAYMENT.CAPTURE.COMPLETED' &&
      event.event_type !== 'PAYMENT.CAPTURE.DENIED'
    ) {
      return { received: true, eventType: event.event_type };
    }

    const capture = event.resource;
    const orderId =
      capture?.supplementary_data?.related_ids?.order_id || capture?.custom_id;
    if (!orderId) {
      throw new BadRequestException(
        'Identifiant de commande manquant dans le webhook PayPal.',
      );
    }

    const transaction = (await this.prisma.transaction.findFirst({
      where: {
        provider: 'PAYPAL',
        providerTransactionId: orderId,
        type: TransactionType.PAYMENT,
      },
    })) as Pick<PaymentTransaction, 'id' | 'amount'> | null;
    if (!transaction) {
      throw new NotFoundException('Transaction PayPal introuvable.');
    }

    if (event.event_type === 'PAYMENT.CAPTURE.COMPLETED') {
      if (
        Number(capture.amount?.value) !== transaction.amount ||
        capture.amount?.currency_code !== 'MGA'
      ) {
        throw new BadRequestException(
          'Le montant webhook PayPal ne correspond pas à la transaction.',
        );
      }
      await this.transactionService.updateTransactionStatus(
        transaction.id,
        TransactionStatus.SUCCESS,
      );
    } else {
      await this.transactionService.updateTransactionStatus(
        transaction.id,
        TransactionStatus.FAILED,
      );
    }

    return {
      received: true,
      eventType: event.event_type,
      transactionId: transaction.id,
    };
  }

  /**
   * Crée une demande de remboursement auprès du provider.
   */
  async refundPayment(transactionId: string, amount?: number, reason?: string) {
    const transaction = await this.prisma.transaction.findUnique({
      where: { id: transactionId },
      include: {
        investment: {
          include: {
            user: true,
          },
        },
      },
    });

    if (!transaction) {
      throw new NotFoundException('Transaction introuvable');
    }

    if (transaction.type !== TransactionType.PAYMENT) {
      throw new BadRequestException(
        'Seules les transactions PAYMENT peuvent être remboursées',
      );
    }

    if (transaction.status !== TransactionStatus.SUCCESS) {
      throw new BadRequestException(
        'Seules les transactions SUCCESS peuvent être remboursées',
      );
    }

    if (!transaction.providerTransactionId) {
      throw new BadRequestException('Provider transaction ID manquant');
    }

    // Montant à rembourser (par défaut: montant complet)
    const refundAmount = amount ?? transaction.amount;

    if (!Number.isInteger(refundAmount) || refundAmount <= 0) {
      throw new BadRequestException(
        'Le montant du remboursement doit être un nombre entier positif de MGA.',
      );
    }

    if (refundAmount > transaction.amount) {
      throw new BadRequestException(
        'Le montant du remboursement ne peut pas dépasser le montant initial',
      );
    }

    if (transaction.investment.status !== 'CONFIRMED') {
      throw new BadRequestException(
        'Seul un investissement confirmé peut être remboursé.',
      );
    }

    const existingRefunds = (await this.prisma.transaction.findMany({
      where: {
        investmentId: transaction.investmentId,
        type: TransactionType.REFUND,
        status: {
          in: [TransactionStatus.PENDING, TransactionStatus.SUCCESS],
        },
      },
      select: { amount: true },
    })) as Array<{ amount: number }>;
    const alreadyRefunded = existingRefunds.reduce(
      (total, refund) => total + refund.amount,
      0,
    );
    if (alreadyRefunded + refundAmount > transaction.investment.amount) {
      throw new BadRequestException(
        'Le remboursement dépasserait le montant total investi.',
      );
    }

    // Créer une transaction REFUND
    const refundTransaction =
      await this.transactionService.createRefundTransaction(
        transaction.investmentId,
        refundAmount,
        transaction.provider,
      );

    try {
      if (transaction.provider === 'STRIPE') {
        return await this.refundStripePayment(
          transaction.providerTransactionId,
          refundAmount,
          refundTransaction.id,
          reason,
        );
      } else if (transaction.provider === 'PAYPAL') {
        return await this.refundPayPalPayment(
          transaction.providerTransactionId,
          refundAmount,
          refundTransaction.id,
        );
      } else {
        throw new BadRequestException(
          'Provider non supporté pour remboursement',
        );
      }
    } catch (error) {
      // Marquer la transaction de remboursement comme FAILED
      await this.transactionService.updateTransactionStatus(
        refundTransaction.id,
        TransactionStatus.FAILED,
      );
      throw error;
    }
  }

  /**
   * Remboursement Stripe
   */
  private async refundStripePayment(
    paymentIntentId: string,
    amount: number,
    refundTransactionId: string,
    reason?: string,
  ) {
    try {
      const refund = await this.getStripe().refunds.create(
        {
          payment_intent: paymentIntentId,
          amount: Math.round(amount),
          reason: 'requested_by_customer',
          metadata: {
            refundTransactionId,
            reason: reason?.slice(0, 500) || '',
          },
        },
        { idempotencyKey: refundTransactionId },
      );

      // Mettre à jour la transaction REFUND avec l'ID Stripe
      await this.prisma.transaction.update({
        where: { id: refundTransactionId },
        data: {
          providerTransactionId: refund.id,
        },
      });

      // Si le remboursement est immédiat, mettre à jour le status
      if (refund.status === 'succeeded') {
        await this.transactionService.updateTransactionStatus(
          refundTransactionId,
          TransactionStatus.SUCCESS,
        );
      }

      return {
        provider: 'STRIPE',
        refundId: refund.id,
        transactionId: refundTransactionId,
        amount,
        status: refund.status,
      };
    } catch (error) {
      throw new InternalServerErrorException(
        `Erreur remboursement Stripe: ${this.getErrorMessage(error)}`,
      );
    }
  }

  /**
   * Remboursement PayPal (structure de base)
   */
  private async refundPayPalPayment(
    paypalOrderId: string,
    amount: number,
    refundTransactionId: string,
  ) {
    const order = await this.paypalRequest<PayPalOrder>(
      `/v2/checkout/orders/${encodeURIComponent(paypalOrderId)}`,
      { method: 'GET' },
    );
    const captureId = order.purchase_units?.[0]?.payments?.captures?.[0]?.id;
    if (!captureId) {
      throw new BadRequestException(
        'Identifiant de capture PayPal introuvable pour ce remboursement.',
      );
    }

    const refund = await this.paypalRequest<{
      id?: string;
      status?: string;
    }>(`/v2/payments/captures/${encodeURIComponent(captureId)}/refund`, {
      method: 'POST',
      headers: { 'PayPal-Request-Id': refundTransactionId },
      body: JSON.stringify({
        amount: { value: String(Math.round(amount)), currency_code: 'MGA' },
        custom_id: refundTransactionId,
      }),
    });
    await this.prisma.transaction.update({
      where: { id: refundTransactionId },
      data: { providerTransactionId: refund.id },
    });

    if (refund.status === 'COMPLETED') {
      await this.transactionService.updateTransactionStatus(
        refundTransactionId,
        TransactionStatus.SUCCESS,
      );
    }

    return {
      provider: 'PAYPAL',
      transactionId: refundTransactionId,
      refundId: refund.id,
      amount,
      status: refund.status,
    };
  }

  /**
   * Vérifie l'état réel de la transaction chez le provider.
   */
  async verifyTransaction(providerTransactionId: string, provider: string) {
    if (provider === 'STRIPE') {
      return await this.verifyStripeTransaction(providerTransactionId);
    } else if (provider === 'PAYPAL') {
      return await this.verifyPayPalTransaction(providerTransactionId);
    } else {
      throw new BadRequestException('Provider non supporté');
    }
  }

  /**
   * Vérification Stripe
   */
  private async verifyStripeTransaction(paymentIntentId: string) {
    try {
      const paymentIntent =
        await this.getStripe().paymentIntents.retrieve(paymentIntentId);

      return {
        provider: 'STRIPE',
        providerTransactionId: paymentIntent.id,
        amount: paymentIntent.amount,
        currency: paymentIntent.currency,
        status: this.mapStripeStatus(paymentIntent.status),
        createdAt: new Date(paymentIntent.created * 1000),
        metadata: paymentIntent.metadata,
      };
    } catch (error) {
      if (error instanceof ServiceUnavailableException) throw error;
      throw new InternalServerErrorException(
        `Erreur vérification Stripe: ${this.getErrorMessage(error)}`,
      );
    }
  }

  private async verifyPayPalTransaction(transactionId: string) {
    const order = await this.paypalRequest<PayPalOrder>(
      `/v2/checkout/orders/${encodeURIComponent(transactionId)}`,
      { method: 'GET' },
    );

    return {
      provider: 'PAYPAL',
      providerTransactionId: transactionId,
      amount: Number(order.purchase_units?.[0]?.amount?.value),
      currency: order.purchase_units?.[0]?.amount?.currency_code,
      status:
        order.status === 'COMPLETED'
          ? TransactionStatus.SUCCESS
          : order.status === 'VOIDED'
            ? TransactionStatus.FAILED
            : TransactionStatus.PENDING,
      createdAt: order.create_time,
      metadata: order,
    };
  }

  /**
   * Retourne l'état actuel du paiement chez le provider.
   */
  async getProviderStatus(transactionId: string, user?: PaymentUser) {
    const transaction = (await this.prisma.transaction.findUnique({
      where: { id: transactionId },
      include: {
        investment: {
          include: {
            projectStage: {
              include: {
                project: true,
              },
            },
            user: {
              select: {
                id: true,
                name: true,
                email: true,
              },
            },
          },
        },
      },
    })) as PaymentTransaction | null;

    if (!transaction) {
      throw new NotFoundException('Transaction introuvable');
    }

    // SECURITY: Verify that the user owns this transaction (unless admin)
    if (
      user &&
      user.role !== 'ADMIN' &&
      transaction.investment.userId !== user.id
    ) {
      throw new ForbiddenException(
        'Vous ne pouvez pas consulter cette transaction',
      );
    }

    if (!transaction.providerTransactionId) {
      return {
        transactionId: transaction.id,
        status: transaction.status,
        provider: transaction.provider,
        message: 'Aucun ID de transaction provider',
      };
    }

    // Vérifier chez le provider
    const providerStatus = await this.verifyTransaction(
      transaction.providerTransactionId,
      transaction.provider,
    );

    // Comparer avec notre status local
    const localStatus = transaction.status;
    const providerMappedStatus =
      'status' in providerStatus
        ? providerStatus.status
        : TransactionStatus.PENDING;

    return {
      transactionId: transaction.id,
      localStatus,
      providerStatus: providerMappedStatus,
      providerTransactionId: transaction.providerTransactionId,
      provider: transaction.provider,
      amount: transaction.amount,
      type: transaction.type,
      synchronized: localStatus === providerMappedStatus,
      investment: {
        id: transaction.investment.id,
        projectTitle: transaction.investment.projectStage.project.title,
        stageTitle: transaction.investment.projectStage.title,
        investor: transaction.investment.user.name,
      },
      providerDetails: providerStatus,
    };
  }

  /**
   * Mapper les statuts Stripe vers nos statuts
   */
  private mapStripeStatus(stripeStatus: string): TransactionStatus {
    switch (stripeStatus) {
      case 'succeeded':
        return TransactionStatus.SUCCESS;
      case 'processing':
      case 'requires_payment_method':
      case 'requires_confirmation':
      case 'requires_action':
        return TransactionStatus.PENDING;
      case 'canceled':
      case 'requires_capture':
        return TransactionStatus.FAILED;
      default:
        return TransactionStatus.PENDING;
    }
  }
}
