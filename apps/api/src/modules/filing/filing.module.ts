import { Module } from '@nestjs/common';
import { FilingService } from './filing.service';
import { FilingController } from './filing.controller';
import { AnnexPdfService } from './annex-pdf.service';
import { BulletinExtractorService } from './bulletin-extractor.service';
import { AuditModule } from '../audit/audit.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { ReturnApprovalsModule } from './return-approvals.module';
import { AdminModule } from '../admin/admin.module';
import { AdminService } from '../admin/admin.service';
import { TesseractCliOcrEngine } from '../documents/ocr/ocr-engine';

@Module({
  imports: [AuditModule, NotificationsModule, ReturnApprovalsModule, AdminModule],
  controllers: [FilingController],
  providers: [
    FilingService,
    AnnexPdfService,
    {
      provide: BulletinExtractorService,
      useFactory: (adminService: AdminService) =>
        new BulletinExtractorService(adminService, new TesseractCliOcrEngine()),
      inject: [AdminService],
    },
  ],
  exports: [FilingService],
})
export class FilingModule {}
