import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Put,
  UseGuards,
} from '@nestjs/common';
import {
  IsBoolean,
  IsEmail,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Min,
} from 'class-validator';
import { BetterAuthGuard } from '../common/guards/better-auth.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { RolesGuard } from '../common/guards/roles.guard';
import { PrismaService } from '../prisma/prisma.service';

class UpdatePlatformSettingsDto {
  @IsOptional()
  @IsString()
  platformName?: string;

  @IsOptional()
  @IsEmail()
  platformEmail?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  minInvestment?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  maxInvestment?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  platformFee?: number;

  @IsOptional()
  @IsBoolean()
  enableEmailNotifications?: boolean;

  @IsOptional()
  @IsBoolean()
  enablePushNotifications?: boolean;

  @IsOptional()
  @IsBoolean()
  notifyOnNewProject?: boolean;

  @IsOptional()
  @IsBoolean()
  notifyOnInvestment?: boolean;

  @IsOptional()
  @IsBoolean()
  requireTwoFactor?: boolean;

  @IsOptional()
  @IsInt()
  @Min(1)
  sessionTimeout?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  passwordMinLength?: number;

  @IsOptional()
  @IsBoolean()
  autoBackupEnabled?: boolean;

  @IsOptional()
  @IsString()
  backupFrequency?: string;
}

@Controller('settings')
@UseGuards(BetterAuthGuard, RolesGuard)
@Roles('ADMIN')
export class SettingsController {
  constructor(private readonly prismaService: PrismaService) {}

  @Get('platform')
  async getPlatformSettings() {
    return this.prismaService.platformSettings.upsert({
      where: { id: 'singleton' },
      create: {},
      update: {},
    });
  }

  @Put('platform')
  async updatePlatformSettings(@Body() settings: UpdatePlatformSettingsDto) {
    const current = await this.prismaService.platformSettings.findUnique({
      where: { id: 'singleton' },
      select: { minInvestment: true, maxInvestment: true },
    });
    const minInvestment =
      settings.minInvestment ?? current?.minInvestment ?? 1000;
    const maxInvestment =
      settings.maxInvestment ?? current?.maxInvestment ?? 1000000;

    if (minInvestment > maxInvestment) {
      throw new BadRequestException(
        'Minimum investment cannot exceed maximum investment',
      );
    }

    return this.prismaService.platformSettings.upsert({
      where: { id: 'singleton' },
      create: settings,
      update: settings,
    });
  }
}
