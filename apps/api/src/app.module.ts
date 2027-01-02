import { Module } from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { AuditModule } from './audit/audit.module';
import { AuthModule } from './auth/auth.module';
import { DevicesController } from './devices/devices.controller';
import { ContractsController } from './contracts/contracts.controller';
import { AmendmentsService } from './contracts/amendments.service';
import { SuppliersController } from './suppliers/suppliers.controller';
import { GoogleClient } from './google/google-client.service';
import { GoogleController } from './google/google.controller';
import { GoogleSyncService } from './google/google-sync.service';
import { PeriodController } from './period/period.controller';
import { PeriodService } from './period/period.service';
import { RequestsController } from './requests/requests.controller';
import { BankController } from './bank/bank.controller';
import { BankService } from './bank/bank.service';
import { DriveBackupService } from './system/drive-backup.service';
import { DriveDocsService } from './system/drive-docs.service';
import { OpsService } from './system/ops.service';
import { PaymentsController } from './payments/payments.controller';
import { ReconciliationController } from './reconciliation/reconciliation.controller';
import { AnalyticsService } from './analytics/analytics.service';
import { DashboardController } from './analytics/dashboard.controller';
import { ReportsController } from './reports/reports.controller';
import { ReportsService } from './reports/reports.service';
import { DeliveryService } from './contracts/delivery.service';
import { PricesService } from './prices/prices.service';
import { TwoFactorController, TwoFactorService } from './auth/two-factor.service';
import { TourController } from './auth/tour.controller';
import { PushController, PushService } from './notifications/push.service';
import { PushActController } from './notifications/push-act.controller';
import { MorningService } from './notifications/morning.service';
import { PasskeysController } from './auth/passkeys.controller';
import { PricesController } from './prices/prices.controller';
import { ProjectsController } from './projects/projects.controller';
import { SystemController } from './system/system.controller';
import { CalendarController } from './calendar/calendar.controller';
import { CbuService } from './fx/cbu.service';
import { FxController } from './fx/fx.controller';
import { HealthController } from './health/health.controller';
import { ImportsController } from './imports/imports.controller';
import { ImportsService } from './imports/imports.service';
import { PrismaModule } from './prisma/prisma.module';
import { DataQualityController } from './dataquality/dataquality.controller';
import { DataQualityService } from './dataquality/dataquality.service';
import { LiveSyncService } from './sheetsync/live-sync.service';
import { PushKickInterceptor } from './sheetsync/push-kick.interceptor';
import { SheetActionsService } from './sheetsync/sheet-actions.service';
import { SheetPushService } from './sheetsync/sheet-push.service';
import { SheetSyncController } from './sheetsync/sheetsync.controller';
import { DigestService } from './notifications/digest.service';
import { NotificationsController } from './notifications/notifications.controller';
import { NotificationsService } from './notifications/notifications.service';
import { RolesController } from './roles/roles.controller';
import { UsersController } from './users/users.controller';
import { DocBotService } from './memos/doc-bot.service';
import { ContractCommentsController } from './contracts/comments.controller';
import { ReminderService } from './memos/reminder.service';
import { MemoNotifyService } from './memos/memo-notify.service';
import { MemoApprovalService } from './memos/memo-approval.service';
import { PayMatchService } from './payments/pay-match.service';
import { MemosController } from './memos/memos.controller';
import { TgAppController } from './memos/tg-app.controller';
import { MemosService } from './memos/memos.service';
import { AccessService } from './memos/access.service';

@Module({
  imports: [ThrottlerModule.forRoot([{ ttl: 60_000, limit: 300 }]), PrismaModule, AuditModule, AuthModule],
  controllers: [DevicesController, PasskeysController, PushController, PushActController, TourController, TwoFactorController, PricesController, ProjectsController, HealthController, UsersController, RolesController, ImportsController, FxController, SuppliersController, ContractsController, ContractCommentsController, GoogleController, PaymentsController, ReconciliationController, CalendarController, DashboardController, ReportsController, SystemController, NotificationsController, SheetSyncController, DataQualityController, PeriodController, RequestsController, BankController, MemosController, TgAppController],
  providers: [PushService, MorningService, TwoFactorService, PricesService, DeliveryService, MemosService, ReminderService, MemoNotifyService, MemoApprovalService, PayMatchService, AmendmentsService, AccessService, DocBotService, PeriodService, BankService, DriveBackupService, DriveDocsService, OpsService, DataQualityService, SheetActionsService, SheetPushService, LiveSyncService, CbuService, ImportsService, AnalyticsService, DigestService, NotificationsService, ReportsService, GoogleClient, GoogleSyncService, { provide: APP_GUARD, useClass: ThrottlerGuard }, { provide: APP_INTERCEPTOR, useClass: PushKickInterceptor }],
})
export class AppModule {}
