import { EventPageController } from './event-page.controller';
import { EventPageService } from './event-page.service';
import { MediaController } from './media.controller';
import { ArticlePageController } from './article-page.controller';
import { ArticlePageService } from './article-page.service';
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Article } from '../articles/entities/article.entity';
import { Event } from '../events/entities/event.entity';
import { User } from '../users/user.entity';
import { SitemapController } from './sitemap.controller';
import { SitemapService } from './sitemap.service';

@Module({
  imports: [TypeOrmModule.forFeature([Article, Event, User])],
  controllers: [SitemapController, ArticlePageController, MediaController, EventPageController],
  providers: [SitemapService, ArticlePageService, EventPageService],
})
export class SeoModule {}
