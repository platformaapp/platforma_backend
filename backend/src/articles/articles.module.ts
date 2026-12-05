import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Article } from './entities/article.entity';
import { Event } from '../events/entities/event.entity';
import { ArticlesService } from './articles.service';
import { ArticlesController } from './articles.controller';
import { AuthModule } from '../auth/auth.module';
import { EmailService } from '../notifications/email.service';

@Module({
  imports: [TypeOrmModule.forFeature([Article, Event]), AuthModule],
  controllers: [ArticlesController],
  providers: [ArticlesService, EmailService],
  exports: [ArticlesService],
})
export class ArticlesModule {}
