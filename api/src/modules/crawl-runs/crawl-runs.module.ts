import { forwardRef, Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { PrismaModule } from '@/core/databases/prisma/prisma.module';
import { CRAWL_QUEUE } from '@/core/queues/queues.constants';
import { CrawlerModule } from '@/integrations/crawler/crawler.module';
import { WebshareModule } from '@/integrations/webshare/webshare.module';
import { CaptchaModule } from '@/integrations/captcha/captcha.module';
import { CostLogsModule } from '@/modules/cost-logs/cost-logs.module';
import { PlatformConfigModule } from '@/modules/platform-config/platform-config.module';
import { CrawlProcessor } from '@/background/crawl.processor';
import { CrawlSchedulerCron } from '@/background/crawl-scheduler.cron';
import { ScraperHealthCron } from '@/background/scraper-health.cron';
import { CrawlRunWatchdogCron } from '@/background/crawl-run-watchdog.cron';
import { NormalizationWatchdogCron } from '@/background/normalization-watchdog.cron';
import { DetailRetryCron } from '@/background/detail-retry.cron';
import { ScraperFailureHandlerService } from '@/background/scraper-failure-handler.service';
import { PropertiesModule } from '@/modules/properties/properties.module';
import { NotificationsModule } from '@/modules/notifications/notifications.module';
import { CmsSyncModule } from '@/modules/cms-sync/cms-sync.module';
import { CrawlRunsController } from './crawl-runs.controller';
import { CrawlRunsService } from './crawl-runs.service';

@Module({
  imports: [
    PrismaModule,
    CrawlerModule,
    WebshareModule,
    CaptchaModule,
    CostLogsModule,
    PlatformConfigModule,
    PropertiesModule,
    NotificationsModule,
    BullModule.registerQueue({ name: CRAWL_QUEUE }),
    forwardRef(() => CmsSyncModule),
  ],
  controllers: [CrawlRunsController],
  providers: [
    CrawlRunsService,
    CrawlProcessor,
    CrawlSchedulerCron,
    ScraperHealthCron,
    CrawlRunWatchdogCron,
    NormalizationWatchdogCron,
    DetailRetryCron,
    ScraperFailureHandlerService,
  ],
  exports: [CrawlRunsService],
})
export class CrawlRunsModule {}
