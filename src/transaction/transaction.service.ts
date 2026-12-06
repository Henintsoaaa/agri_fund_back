import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CreateTransactionDto } from './dto/CreateTransaction.dto';
import { TransactionStatus, TransactionType } from '@/generated/prisma/enums';
import { NotificationService } from '../notification/notification.service';

@Injectable()
export class TransactionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notificationService: NotificationService,
  ) {}

  /**
   * Crée une transaction (type PAYMENT, REFUND, DIVIDEND) avec status PENDING.
   */
  async createTransaction(transactionData: CreateTransactionDto) {
    const { investmentId, amount, type, provider } = transactionData;

    if (amount <= 0) {
      throw new BadRequestException('Le montant doit être supérieur à 0');
    }

    // Vérifier que l'investissement existe
    const investment = await this.prisma.investment.findUnique({
      where: { id: investmentId },
    });

    if (!investment) {
      throw new NotFoundException('Investissement introuvable');
    }

    return await this.prisma.transaction.create({
      data: {
        investmentId,
        amount,
        type: type || TransactionType.PAYMENT,
        provider: provider || 'STRIPE',
        status: TransactionStatus.PENDING,
      },
      include: {
        investment: {
          include: {
            user: {
              select: {
                id: true,
                name: true,
                email: true,
              },
            },
            projectStage: {
              select: {
                id: true,
                title: true,
              },
            },
          },
        },
      },
    });
  }

  /**
   * Met à jour status (SUCCESS, FAILED) via webhook ou refund.
   */
  async updateTransactionStatus(
    transactionId: string,
    status: TransactionStatus,
  ) {
    const transaction = await this.prisma.transaction.findUnique({
      where: { id: transactionId },
      include: {
        investment: {
          include: {
            projectStage: {
              include: {
                project: true,
              },
            },
            user: true,
          },
        },
      },
    });

    if (!transaction) {
      throw new NotFoundException('Transaction introuvable');
    }

    if (
      transaction.type === TransactionType.REFUND &&
      status === TransactionStatus.SUCCESS &&
      transaction.status !== TransactionStatus.SUCCESS
    ) {
      return await this.prisma.$transaction(async (tx) => {
        const statusUpdate = await tx.transaction.updateMany({
          where: {
            id: transactionId,
            status: { not: TransactionStatus.SUCCESS },
          },
          data: { status },
        });

        const updatedTransaction = await tx.transaction.findUniqueOrThrow({
          where: { id: transactionId },
          include: {
            investment: {
              include: {
                user: { select: { id: true, name: true, email: true } },
                projectStage: {
                  include: {
                    project: {
                      select: {
                        id: true,
                        title: true,
                        ownerId: true,
                      },
                    },
                  },
                },
              },
            },
          },
        });

        if (statusUpdate.count === 0) return updatedTransaction;

        const stageUpdate = await tx.project_stage.updateMany({
          where: {
            id: transaction.investment.projectStageId,
            currentAmount: { gte: transaction.amount },
          },
          data: {
            currentAmount: { decrement: transaction.amount },
          },
        });
        if (stageUpdate.count !== 1) {
          throw new BadRequestException(
            'Le remboursement dépasserait le montant collecté pour cette étape.',
          );
        }

        const [stage, refunds] = await Promise.all([
          tx.project_stage.findUniqueOrThrow({
            where: { id: transaction.investment.projectStageId },
          }),
          tx.transaction.aggregate({
            where: {
              investmentId: transaction.investmentId,
              type: TransactionType.REFUND,
              status: TransactionStatus.SUCCESS,
            },
            _sum: { amount: true },
          }),
        ]);

        if (
          stage.statut === 'FUNDED' &&
          stage.currentAmount < stage.targetAmount
        ) {
          await tx.project_stage.update({
            where: { id: stage.id },
            data: { statut: 'OPEN' },
          });
        }

        if ((refunds._sum.amount || 0) >= transaction.investment.amount) {
          await tx.investment.updateMany({
            where: {
              id: transaction.investmentId,
              status: 'CONFIRMED',
            },
            data: { status: 'CANCELLED' },
          });
        }

        await this.notificationService.notifyRefundProcessed(
          updatedTransaction.investment.id,
          updatedTransaction.investment.user.id,
          updatedTransaction.investment.user.name,
          updatedTransaction.amount,
          updatedTransaction.investment.projectStage.project.title,
          updatedTransaction.investment.projectStage.project.id,
          updatedTransaction.investment.projectStage.project.ownerId,
        );

        return updatedTransaction;
      });
    }

    // Si c'est une transaction PAYMENT qui passe à SUCCESS,
    // il faut confirmer l'investissement
    if (
      transaction.type === TransactionType.PAYMENT &&
      status === TransactionStatus.SUCCESS &&
      transaction.status !== TransactionStatus.SUCCESS
    ) {
      return await this.prisma.$transaction(async (tx) => {
        const statusUpdate = await tx.transaction.updateMany({
          where: {
            id: transactionId,
            status: { not: TransactionStatus.SUCCESS },
          },
          data: { status },
        });

        if (statusUpdate.count === 0) {
          return tx.transaction.findUnique({
            where: { id: transactionId },
            include: {
              investment: {
                include: {
                  user: { select: { id: true, name: true, email: true } },
                  projectStage: {
                    select: {
                      id: true,
                      title: true,
                      project: { select: { id: true, title: true } },
                    },
                  },
                },
              },
            },
          });
        }

        const updatedTransaction = await tx.transaction.findUniqueOrThrow({
          where: { id: transactionId },
          include: {
            investment: {
              include: {
                user: {
                  select: {
                    id: true,
                    name: true,
                    email: true,
                  },
                },
                projectStage: {
                  select: {
                    id: true,
                    title: true,
                    project: {
                      select: {
                        id: true,
                        title: true,
                      },
                    },
                  },
                },
              },
            },
          },
        });

        // Confirm only once even if the provider retries or sends concurrent webhooks.
        const investmentConfirmation = await tx.investment.updateMany({
          where: {
            id: transaction.investmentId,
            status: 'PENDING',
          },
          data: { status: 'CONFIRMED' },
        });

        if (investmentConfirmation.count === 1) {
          // Incrémenter currentAmount du stage
          await tx.project_stage.update({
            where: { id: transaction.investment.projectStageId },
            data: {
              currentAmount: {
                increment: transaction.amount,
              },
              reservedAmount: {
                decrement: transaction.amount,
              },
            },
          });

          // Vérifier si le stage est complètement financé
          const updatedStage = await tx.project_stage.findUnique({
            where: { id: transaction.investment.projectStageId },
          });

          if (
            updatedStage &&
            updatedStage.currentAmount >= updatedStage.targetAmount
          ) {
            await tx.project_stage.update({
              where: { id: transaction.investment.projectStageId },
              data: { statut: 'FUNDED' },
            });
          }
        }

        // Send payment success notification
        await this.notificationService.notifyPaymentSuccess(
          updatedTransaction.investment.id,
          updatedTransaction.investment.user.id,
          updatedTransaction.amount,
          updatedTransaction.investment.projectStage.project.title,
        );

        return updatedTransaction;
      });
    }

    // Pour les autres cas, simple mise à jour
    const updatedTransaction = await this.prisma.transaction.update({
      where: { id: transactionId },
      data: { status },
      include: {
        investment: {
          include: {
            user: {
              select: {
                id: true,
                name: true,
                email: true,
              },
            },
            projectStage: {
              select: {
                id: true,
                title: true,
                project: {
                  select: {
                    id: true,
                    title: true,
                    ownerId: true,
                  },
                },
              },
            },
          },
        },
      },
    });

    // Send notification for failed payment
    if (
      status === TransactionStatus.FAILED &&
      transaction.type === TransactionType.PAYMENT &&
      transaction.status !== status
    ) {
      await this.notificationService.notifyPaymentFailed(
        updatedTransaction.investment.id,
        updatedTransaction.investment.user.id,
        updatedTransaction.amount,
        updatedTransaction.investment.projectStage.project.title,
      );
    }

    // Send notification for successful refund
    if (
      status === TransactionStatus.SUCCESS &&
      transaction.type === TransactionType.REFUND &&
      transaction.status !== status
    ) {
      await this.notificationService.notifyRefundProcessed(
        updatedTransaction.investment.id,
        updatedTransaction.investment.user.id,
        updatedTransaction.investment.user.name,
        updatedTransaction.amount,
        updatedTransaction.investment.projectStage.project.title,
        updatedTransaction.investment.projectStage.project.id,
        updatedTransaction.investment.projectStage.project.ownerId,
      );
    }

    // Send notification for successful dividend
    if (
      status === TransactionStatus.SUCCESS &&
      transaction.type === TransactionType.DIVIDEND &&
      transaction.status !== status
    ) {
      await this.notificationService.notifyDividendPaid(
        updatedTransaction.investment.user.id,
        updatedTransaction.amount,
        updatedTransaction.investment.projectStage.project.title,
        updatedTransaction.investment.projectStage.project.id,
      );
    }

    return updatedTransaction;
  }

  /**
   * Retourne toutes les transactions liées à un investissement.
   */
  async getTransactionsByInvestment(investmentId: string) {
    const investment = await this.prisma.investment.findUnique({
      where: { id: investmentId },
    });

    if (!investment) {
      throw new NotFoundException('Investissement introuvable');
    }

    return await this.prisma.transaction.findMany({
      where: { investmentId },
      include: {
        investment: {
          select: {
            id: true,
            amount: true,
            status: true,
            projectStage: {
              select: {
                id: true,
                title: true,
                project: {
                  select: {
                    id: true,
                    title: true,
                  },
                },
              },
            },
          },
        },
      },
      orderBy: {
        createdAt: 'desc',
      },
    });
  }

  /**
   * Retourne toutes les transactions d'un investisseur pour le dashboard.
   */
  async getUserTransactions(userId: string) {
    return await this.prisma.transaction.findMany({
      where: {
        investment: {
          userId,
        },
      },
      include: {
        investment: {
          include: {
            projectStage: {
              include: {
                project: {
                  select: {
                    id: true,
                    title: true,
                    image: true,
                  },
                },
              },
            },
          },
        },
      },
      orderBy: {
        createdAt: 'desc',
      },
    });
  }

  /**
   * Crée une transaction REFUND pour un investissement annulé ou remboursé.
   */
  async createRefundTransaction(
    investmentId: string,
    amount: number,
    provider?: string,
  ) {
    if (amount <= 0) {
      throw new BadRequestException('Le montant doit être supérieur à 0');
    }

    const investment = await this.prisma.investment.findUnique({
      where: { id: investmentId },
      include: {
        transaction: true,
      },
    });

    if (!investment) {
      throw new NotFoundException('Investissement introuvable');
    }

    // Vérifier qu'il existe une transaction PAYMENT SUCCESS
    const paymentTransaction = investment.transaction.find(
      (t) =>
        t.type === TransactionType.PAYMENT &&
        t.status === TransactionStatus.SUCCESS,
    );

    if (!paymentTransaction) {
      throw new BadRequestException(
        'Aucune transaction de paiement réussie trouvée pour cet investissement',
      );
    }

    // Vérifier que le montant du remboursement ne dépasse pas le montant payé
    if (amount > paymentTransaction.amount) {
      throw new BadRequestException(
        'Le montant du remboursement ne peut pas dépasser le montant payé',
      );
    }

    return await this.prisma.transaction
      .create({
        data: {
          investmentId,
          amount,
          type: TransactionType.REFUND,
          provider: provider || paymentTransaction.provider,
          status: TransactionStatus.PENDING,
        },
        include: {
          investment: {
            include: {
              user: {
                select: {
                  id: true,
                  name: true,
                  email: true,
                },
              },
              projectStage: {
                select: {
                  id: true,
                  title: true,
                  projectId: true,
                  project: {
                    select: {
                      id: true,
                      title: true,
                      ownerId: true,
                    },
                  },
                },
              },
            },
          },
        },
      })
      .then(async (transaction) => {
        // Note: Notification sent when refund status becomes SUCCESS
        return transaction;
      });
  }

  /**
   * Somme des PAYMENT SUCCESS pour un investisseur.
   */
  async calculateTotalInvested(userId: string) {
    const result = await this.prisma.transaction.aggregate({
      where: {
        investment: {
          userId,
        },
        type: TransactionType.PAYMENT,
        status: TransactionStatus.SUCCESS,
      },
      _sum: {
        amount: true,
      },
      _count: true,
    });

    return {
      userId,
      totalInvested: result._sum.amount || 0,
      totalTransactions: result._count,
    };
  }

  /**
   * Somme des REFUND SUCCESS.
   */
  async calculateTotalRefunded(userId: string) {
    const result = await this.prisma.transaction.aggregate({
      where: {
        investment: {
          userId,
        },
        type: TransactionType.REFUND,
        status: TransactionStatus.SUCCESS,
      },
      _sum: {
        amount: true,
      },
      _count: true,
    });

    return {
      userId,
      totalRefunded: result._sum.amount || 0,
      totalRefunds: result._count,
    };
  }

  /**
   * Somme des DIVIDEND SUCCESS pour un investisseur.
   */
  async calculateDividends(userId: string) {
    const result = await this.prisma.transaction.aggregate({
      where: {
        investment: {
          userId,
        },
        type: TransactionType.DIVIDEND,
        status: TransactionStatus.SUCCESS,
      },
      _sum: {
        amount: true,
      },
      _count: true,
    });

    // Détails des dividendes par projet
    const dividendsByProject = await this.prisma.transaction.groupBy({
      by: ['investmentId'],
      where: {
        investment: {
          userId,
        },
        type: TransactionType.DIVIDEND,
        status: TransactionStatus.SUCCESS,
      },
      _sum: {
        amount: true,
      },
    });

    const detailedDividends = await Promise.all(
      dividendsByProject.map(async (item) => {
        const investment = await this.prisma.investment.findUnique({
          where: { id: item.investmentId },
          include: {
            projectStage: {
              include: {
                project: {
                  select: {
                    id: true,
                    title: true,
                  },
                },
              },
            },
          },
        });

        return {
          investmentId: item.investmentId,
          projectId: investment?.projectStage.project.id,
          projectTitle: investment?.projectStage.project.title,
          stageTitle: investment?.projectStage.title,
          totalDividends: item._sum.amount || 0,
        };
      }),
    );

    return {
      userId,
      totalDividends: result._sum.amount || 0,
      totalDividendTransactions: result._count,
      dividendsByProject: detailedDividends,
    };
  }
}
