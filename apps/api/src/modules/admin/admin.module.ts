import { Module } from '@nestjs/common';
import { AdminController } from './admin.controller';
import { AdminService } from './admin.service';
import { EvaluationRunnerService } from './evaluation-runner.service';
import { PrismaModule } from '../../prisma/prisma.module';
import { PrismaService } from '../../prisma/prisma.service';
import { AuthModule } from '../auth/auth.module';
import { TesseractCliOcrEngine } from '../documents/ocr/ocr-engine';

@Module({
  imports: [PrismaModule, AuthModule],
  controllers: [AdminController],
  providers: [
    AdminService,
    {
      provide: EvaluationRunnerService,
      useFactory: (prisma: PrismaService, adminService: AdminService) =>
        new EvaluationRunnerService(prisma, adminService, new TesseractCliOcrEngine()),
      inject: [PrismaService, AdminService],
    },
  ],
  exports: [AdminService],
})
export class AdminModule {}
