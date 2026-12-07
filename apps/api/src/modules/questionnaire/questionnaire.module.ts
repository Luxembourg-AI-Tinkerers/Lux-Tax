import { Module } from '@nestjs/common';
import { QuestionnaireService } from './questionnaire.service';
import { QuestionnaireController } from './questionnaire.controller';
import { ReturnApprovalsModule } from '../filing/return-approvals.module';
import { AdminModule } from '../admin/admin.module';
import { AdminService } from '../admin/admin.service';
import { MissingInfoAdvisorService } from './missing-info-advisor.service';

@Module({
  imports: [ReturnApprovalsModule, AdminModule],
  controllers: [QuestionnaireController],
  providers: [
    QuestionnaireService,
    {
      provide: MissingInfoAdvisorService,
      useFactory: (adminService: AdminService) => new MissingInfoAdvisorService(adminService),
      inject: [AdminService],
    },
  ],
  exports: [QuestionnaireService],
})
export class QuestionnaireModule {}
