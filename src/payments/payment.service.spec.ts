import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  jest,
  mock,
} from 'bun:test';
import { Test, TestingModule } from '@nestjs/testing';
import type { PaymentService } from './payment.service';
import type { PrismaService } from '../prisma/prisma.service';
import type { TransactionService } from '../transaction/transaction.service';
import type { InvestmentService } from '../investment/investment.service';
import {
  BadRequestException,
  NotFoundException,
  ForbiddenException,
  ServiceUnavailableException,
} from '@nestjs/common';

mock.module('stripe', () => ({
  default: class Stripe {
    paymentIntents = {
      create: jest.fn().mockImplementation(() => {
        if (process.env.STRIPE_SECRET_KEY === 'invalid_key') {
          throw new Error('Invalid API Key provided: invalid_key');
        }

        return Promise.resolve({
          id: 'pi_test_123',
          client_secret: 'cs_test_123',
        });
      }),
    };
    webhooks = {
      constructEvent: jest.fn(),
    };
    constructor() {}
  },
}));

const { PaymentService: PaymentServiceClass } =
  await import('./payment.service');
const { PrismaService: PrismaServiceClass } =
  await import('../prisma/prisma.service');
const { TransactionService: TransactionServiceClass } =
  await import('../transaction/transaction.service');
const { InvestmentService: InvestmentServiceClass } =
  await import('../investment/investment.service');

const originalFetch = globalThis.fetch;
const paymentEnvKeys = [
  'STRIPE_SECRET_KEY',
  'PAYPAL_CLIENT_ID',
  'PAYPAL_CLIENT_SECRET',
  'PAYPAL_MODE',
  'PAYPAL_MGA_ENABLED',
  'PAYPAL_WEBHOOK_ID',
  'FRONTEND_URL',
  'BANK_IBAN',
  'BANK_BIC',
  'BANK_BENEFICIARY',
] as const;
const originalPaymentEnv = Object.fromEntries(
  paymentEnvKeys.map((key) => [key, process.env[key]]),
);

describe('PaymentService', () => {
  let service: PaymentService;
  let prisma: PrismaService;
  let transactionService: TransactionService;
  let investmentService: InvestmentService;

  const mockInvestment = {
    id: 'inv-123',
    userId: 'user-123',
    amount: 1000,
    status: 'PENDING',
    projectStageId: 'stage-123',
    projectStage: {
      id: 'stage-123',
      title: 'Stage 1',
      projectId: 'proj-123',
      project: {
        id: 'proj-123',
        title: 'Test Project',
      },
    },
  };

  const mockTransaction = {
    id: 'trans-123',
    investmentId: 'inv-123',
    amount: 1000,
    status: 'PENDING',
    provider: 'STRIPE',
    type: 'PAYMENT',
  };

  const mockPrismaService = {
    investment: {
      findUnique: jest.fn(),
    },
    transaction: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
  };

  const mockTransactionService = {
    createTransaction: jest.fn(),
    updateTransactionStatus: jest.fn(),
  };

  const mockInvestmentService = {
    confirmInvestment: jest.fn(),
  };

  const mockedFetch = jest.fn(async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith('/v1/oauth2/token')) {
      return Response.json({ access_token: 'paypal-test-access-token' });
    }
    if (url.endsWith('/v1/notifications/verify-webhook-signature')) {
      return Response.json({ verification_status: 'SUCCESS' });
    }
    return Response.json({
      id: 'paypal-order-123',
      status: 'CREATED',
      links: [{ rel: 'approve', href: 'https://paypal.test/approve' }],
    });
  }) as typeof fetch;

  beforeEach(async () => {
    process.env.STRIPE_SECRET_KEY = 'sk_test_123456789';
    process.env.PAYPAL_CLIENT_ID = 'paypal-test-client';
    process.env.PAYPAL_CLIENT_SECRET = 'paypal-test-secret';
    process.env.PAYPAL_MODE = 'sandbox';
    process.env.PAYPAL_MGA_ENABLED = 'true';
    process.env.PAYPAL_WEBHOOK_ID = 'paypal-test-webhook';
    process.env.FRONTEND_URL = 'http://localhost:5173';
    process.env.BANK_IBAN = 'TEST-IBAN';
    process.env.BANK_BIC = 'TEST-BIC';
    process.env.BANK_BENEFICIARY = 'Test beneficiary';
    globalThis.fetch = mockedFetch;

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PaymentServiceClass,
        { provide: PrismaServiceClass, useValue: mockPrismaService },
        { provide: TransactionServiceClass, useValue: mockTransactionService },
        { provide: InvestmentServiceClass, useValue: mockInvestmentService },
      ],
    }).compile();

    service = module.get<PaymentService>(PaymentServiceClass);
    prisma = module.get<PrismaService>(PrismaServiceClass);
    transactionService = module.get<TransactionService>(
      TransactionServiceClass,
    );
    investmentService = module.get<InvestmentService>(InvestmentServiceClass);

    // Reset mocks
    jest.clearAllMocks();

    mockedFetch.mockClear();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    for (const key of paymentEnvKeys) {
      const value = originalPaymentEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  describe('processPayment', () => {
    it('should throw BadRequestException if amount is <= 0', async () => {
      await expect(
        service.processPayment('inv-123', 0, 'STRIPE'),
      ).rejects.toThrow(BadRequestException);

      await expect(
        service.processPayment('inv-123', -100, 'STRIPE'),
      ).rejects.toThrow(BadRequestException);
    });

    it('should throw NotFoundException if investment does not exist', async () => {
      mockPrismaService.investment.findUnique.mockResolvedValue(null);

      await expect(
        service.processPayment('inv-123', 1000, 'STRIPE'),
      ).rejects.toThrow(NotFoundException);
    });

    it('should throw ForbiddenException if user does not own investment', async () => {
      mockPrismaService.investment.findUnique.mockResolvedValue(mockInvestment);

      const user = { id: 'different-user', role: 'INVESTOR' };

      await expect(
        service.processPayment('inv-123', 1000, 'STRIPE', user),
      ).rejects.toThrow(ForbiddenException);
    });

    it('should reject a payment amount that differs from the investment', async () => {
      mockPrismaService.investment.findUnique.mockResolvedValue(mockInvestment);

      await expect(
        service.processPayment('inv-123', 900, 'STRIPE'),
      ).rejects.toThrow(BadRequestException);
      expect(mockTransactionService.createTransaction).not.toHaveBeenCalled();
    });

    it('should allow admin to process payment for any investment', async () => {
      mockPrismaService.investment.findUnique.mockResolvedValue(mockInvestment);
      mockTransactionService.createTransaction.mockResolvedValue(
        mockTransaction,
      );

      const adminUser = { id: 'admin-user', role: 'ADMIN' };

      // Mock Stripe payment intent creation
      const result = await service.processPayment(
        'inv-123',
        1000,
        'STRIPE',
        adminUser,
      );

      expect(result).toBeDefined();
      expect(mockTransactionService.createTransaction).toHaveBeenCalled();
    });

    it('should create transaction and process Stripe payment', async () => {
      mockPrismaService.investment.findUnique.mockResolvedValue(mockInvestment);
      mockTransactionService.createTransaction.mockResolvedValue(
        mockTransaction,
      );

      const user = { id: 'user-123', role: 'INVESTOR' };

      const result = await service.processPayment(
        'inv-123',
        1000,
        'STRIPE',
        user,
      );

      expect(mockPrismaService.investment.findUnique).toHaveBeenCalledWith({
        where: { id: 'inv-123' },
        include: expect.any(Object),
      });

      expect(mockTransactionService.createTransaction).toHaveBeenCalledWith({
        investmentId: 'inv-123',
        amount: 1000,
        type: 'PAYMENT',
        provider: 'STRIPE',
      });

      expect(result).toBeDefined();
      expect(result.paymentIntentId).toBeDefined();
    });

    it('should create a PayPal order and return its approval URL', async () => {
      mockPrismaService.investment.findUnique.mockResolvedValue(mockInvestment);
      mockTransactionService.createTransaction.mockResolvedValue({
        ...mockTransaction,
        provider: 'PAYPAL',
      });

      const user = { id: 'user-123', role: 'INVESTOR' };

      const result = await service.processPayment(
        'inv-123',
        1000,
        'PAYPAL',
        user,
      );

      expect(result.approvalUrl).toBe('https://paypal.test/approve');
      expect(result.orderId).toBe('paypal-order-123');
      expect(mockPrismaService.transaction.update).toHaveBeenCalledWith({
        where: { id: 'trans-123' },
        data: { providerTransactionId: 'paypal-order-123' },
      });
    });

    it('should refuse PayPal payments without credentials without making a network call', async () => {
      delete process.env.PAYPAL_CLIENT_ID;
      mockPrismaService.investment.findUnique.mockResolvedValue(mockInvestment);
      mockTransactionService.createTransaction.mockResolvedValue({
        ...mockTransaction,
        provider: 'PAYPAL',
      });

      await expect(
        service.processPayment('inv-123', 1000, 'PAYPAL', {
          id: 'user-123',
          role: 'INVESTOR',
        }),
      ).rejects.toThrow(ServiceUnavailableException);
      expect(mockedFetch).not.toHaveBeenCalled();
    });

    it('should block PayPal payments in MGA unless the merchant currency is confirmed', async () => {
      process.env.PAYPAL_MGA_ENABLED = 'false';
      mockPrismaService.investment.findUnique.mockResolvedValue(mockInvestment);
      mockTransactionService.createTransaction.mockResolvedValue(
        mockTransaction,
      );

      await expect(
        service.processPayment('inv-123', 1000, 'PAYPAL', {
          id: 'user-123',
          role: 'INVESTOR',
        }),
      ).rejects.toThrow(ServiceUnavailableException);
      expect(mockedFetch).not.toHaveBeenCalled();
      expect(mockTransactionService.createTransaction).not.toHaveBeenCalled();
    });

    it('should process bank transfer and return instructions', async () => {
      mockPrismaService.investment.findUnique.mockResolvedValue(mockInvestment);
      mockTransactionService.createTransaction.mockResolvedValue(
        mockTransaction,
      );

      const user = { id: 'user-123', role: 'INVESTOR' };

      const result = await service.processPayment(
        'inv-123',
        1000,
        'BANK_TRANSFER',
        user,
      );

      expect(result).toBeDefined();
      expect(result.status).toBe('PENDING');
      expect(result.instructions).toBeDefined();
    });

    it('should not return placeholder bank coordinates when configuration is missing', async () => {
      delete process.env.BANK_IBAN;
      mockPrismaService.investment.findUnique.mockResolvedValue(mockInvestment);
      mockTransactionService.createTransaction.mockResolvedValue({
        ...mockTransaction,
        provider: 'BANK_TRANSFER',
      });

      await expect(
        service.processPayment('inv-123', 1000, 'BANK_TRANSFER', {
          id: 'user-123',
          role: 'INVESTOR',
        }),
      ).rejects.toThrow(ServiceUnavailableException);
    });
  });

  describe('handleWebhook', () => {
    it('confirms a PayPal refund after verifying the webhook signature', async () => {
      const event = {
        event_type: 'PAYMENT.CAPTURE.REFUNDED',
        resource: {
          id: 'paypal-refund-123',
          amount: { value: '500', currency_code: 'MGA' },
        },
      };
      mockPrismaService.transaction.findFirst.mockResolvedValue({
        id: 'refund-transaction-123',
        amount: 500,
      });

      const result = await service.handleWebhook(
        'PAYPAL',
        Buffer.from(JSON.stringify(event)),
        '',
        { 'paypal-transmission-id': 'transmission-123' },
      );

      expect(mockPrismaService.transaction.findFirst).toHaveBeenCalledWith({
        where: {
          provider: 'PAYPAL',
          providerTransactionId: 'paypal-refund-123',
          type: 'REFUND',
        },
      });
      expect(transactionService.updateTransactionStatus).toHaveBeenCalledWith(
        'refund-transaction-123',
        'SUCCESS',
      );
      expect(result).toMatchObject({
        received: true,
        eventType: 'PAYMENT.CAPTURE.REFUNDED',
        transactionId: 'refund-transaction-123',
      });
    });

    it('rejects a PayPal refund webhook whose amount differs from the transaction', async () => {
      mockPrismaService.transaction.findFirst.mockResolvedValue({
        id: 'refund-transaction-123',
        amount: 500,
      });
      const event = {
        event_type: 'PAYMENT.CAPTURE.REFUNDED',
        resource: {
          id: 'paypal-refund-123',
          amount: { value: '400', currency_code: 'MGA' },
        },
      };

      await expect(
        service.handleWebhook(
          'PAYPAL',
          Buffer.from(JSON.stringify(event)),
          '',
          {},
        ),
      ).rejects.toThrow(BadRequestException);
      expect(transactionService.updateTransactionStatus).not.toHaveBeenCalled();
    });
  });

  describe('getProviderStatus', () => {
    it('should throw NotFoundException if transaction does not exist', async () => {
      mockPrismaService.transaction.findUnique.mockResolvedValue(null);

      await expect(service.getProviderStatus('trans-123')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('should throw ForbiddenException if user does not own transaction', async () => {
      const transaction = {
        ...mockTransaction,
        investment: mockInvestment,
      };

      mockPrismaService.transaction.findUnique.mockResolvedValue(transaction);

      const user = { id: 'different-user', role: 'INVESTOR' };

      await expect(
        service.getProviderStatus('trans-123', user),
      ).rejects.toThrow(ForbiddenException);
    });

    it('should allow admin to check any transaction status', async () => {
      const transaction = {
        ...mockTransaction,
        investment: mockInvestment,
        providerTransactionId: null,
      };

      mockPrismaService.transaction.findUnique.mockResolvedValue(transaction);

      const adminUser = { id: 'admin-user', role: 'ADMIN' };

      const result = await service.getProviderStatus('trans-123', adminUser);

      expect(result).toBeDefined();
      expect(result.transactionId).toBe('trans-123');
    });

    it('should return transaction status if no provider transaction ID', async () => {
      const transaction = {
        ...mockTransaction,
        investment: mockInvestment,
        providerTransactionId: null,
      };

      mockPrismaService.transaction.findUnique.mockResolvedValue(transaction);

      const user = { id: 'user-123', role: 'INVESTOR' };

      const result = await service.getProviderStatus('trans-123', user);

      expect(result).toBeDefined();
      expect(result.status).toBe('PENDING');
      expect(result.message).toContain('Aucun ID de transaction provider');
    });
  });

  describe('Authorization Checks', () => {
    it('should enforce ownership for non-admin users', async () => {
      mockPrismaService.investment.findUnique.mockResolvedValue({
        ...mockInvestment,
        userId: 'user-123',
      });

      const differentUser = { id: 'user-456', role: 'INVESTOR' };

      await expect(
        service.processPayment('inv-123', 1000, 'STRIPE', differentUser),
      ).rejects.toThrow(ForbiddenException);
    });

    it('should allow owner to process their own payment', async () => {
      mockPrismaService.investment.findUnique.mockResolvedValue(mockInvestment);
      mockTransactionService.createTransaction.mockResolvedValue(
        mockTransaction,
      );

      const owner = { id: 'user-123', role: 'INVESTOR' };

      const result = await service.processPayment(
        'inv-123',
        1000,
        'BANK_TRANSFER',
        owner,
      );

      expect(result).toBeDefined();
    });
  });

  describe('Edge Cases', () => {
    it('should handle Stripe errors gracefully', async () => {
      mockPrismaService.investment.findUnique.mockResolvedValue(mockInvestment);
      mockTransactionService.createTransaction.mockResolvedValue(
        mockTransaction,
      );

      // Force Stripe to throw an error by using invalid API key
      process.env.STRIPE_SECRET_KEY = 'invalid_key';

      // Recreate service to pick up new env variable
      const module: TestingModule = await Test.createTestingModule({
        providers: [
          PaymentServiceClass,
          { provide: PrismaServiceClass, useValue: mockPrismaService },
          {
            provide: TransactionServiceClass,
            useValue: mockTransactionService,
          },
          { provide: InvestmentServiceClass, useValue: mockInvestmentService },
        ],
      }).compile();

      const newService = module.get<PaymentService>(PaymentServiceClass);

      const user = { id: 'user-123', role: 'INVESTOR' };

      // This should handle the error and throw InternalServerErrorException
      await expect(
        newService.processPayment('inv-123', 1000, 'STRIPE', user),
      ).rejects.toThrow();
    });

    it('should handle missing Stripe configuration', async () => {
      delete process.env.STRIPE_SECRET_KEY;

      const module: TestingModule = await Test.createTestingModule({
        providers: [
          PaymentServiceClass,
          { provide: PrismaServiceClass, useValue: mockPrismaService },
          {
            provide: TransactionServiceClass,
            useValue: mockTransactionService,
          },
          { provide: InvestmentServiceClass, useValue: mockInvestmentService },
        ],
      }).compile();

      const newService = module.get<PaymentService>(PaymentServiceClass);

      // Service should be created but Stripe operations should fail
      expect(newService).toBeDefined();
    });
  });
});
