import {
  Controller,
  Delete,
  Get,
  NotFoundException,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { BetterAuthGuard } from '../common/guards/better-auth.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { RolesGuard } from '../common/guards/roles.guard';
import { PrismaService } from '../prisma/prisma.service';

@Controller('favorites')
@UseGuards(BetterAuthGuard, RolesGuard)
@Roles('INVESTOR')
export class FavoritesController {
  constructor(private readonly prismaService: PrismaService) {}

  @Get()
  async getFavorites(@Req() req: { user: { id: string } }) {
    return this.prismaService.favorite.findMany({
      where: {
        userId: req.user.id,
        project: { isDeleted: false },
      },
      include: {
        project: {
          include: {
            stages: {
              where: { isDeleted: false },
              orderBy: { stageOrder: 'asc' },
            },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  @Post(':projectId')
  async addFavorite(
    @Param('projectId') projectId: string,
    @Req() req: { user: { id: string } },
  ) {
    const project = await this.prismaService.project.findFirst({
      where: { id: projectId, isDeleted: false },
      select: { id: true },
    });

    if (!project) {
      throw new NotFoundException('Project not found');
    }

    return this.prismaService.favorite.upsert({
      where: {
        userId_projectId: { userId: req.user.id, projectId },
      },
      create: { userId: req.user.id, projectId },
      update: {},
      include: { project: true },
    });
  }

  @Delete(':projectId')
  async removeFavorite(
    @Param('projectId') projectId: string,
    @Req() req: { user: { id: string } },
  ) {
    await this.prismaService.favorite.deleteMany({
      where: { userId: req.user.id, projectId },
    });

    return { projectId, removed: true };
  }
}
