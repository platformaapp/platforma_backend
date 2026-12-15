import { Controller, Get, Header, Param, NotFoundException } from '@nestjs/common';
import { ApiTags, ApiOperation } from '@nestjs/swagger';
import { ConfigService } from '@nestjs/config';
import { SEO_PAGES } from './dto/site-settings.dto';
import { renderPageHead } from '../seo/page-head';
import { AdminService } from './admin.service';

/**
 * Публичное (без авторизации) чтение настроек сайта, которые редактируются
 * из админки — навигация/баннер/партнёры/рубрикатор. Отдельно от
 * admin/settings (тот — только для админа).
 */
@ApiTags('Public Settings')
@Controller('settings')
export class PublicSettingsController {
  constructor(private readonly adminService: AdminService, private readonly config: ConfigService) {}

  // A zero-length response selects the static default tags in the nginx SSI block.
  @Get('head/:page')
  @Header('Content-Type', 'text/html; charset=utf-8')
  @Header('Cache-Control', 'no-store')
  async pageHead(@Param('page') page: string) {
    if (!SEO_PAGES.some(key => key === page)) throw new NotFoundException();
    const settings = await this.adminService.getSiteSettings();
    const entry = settings.pageSeo?.find(item => item.page === page);
    return entry ? renderPageHead(entry, this.config.get('SITEMAP_SITE_URL') || 'https://platformaapp.ru') : '';
  }

  @Get('site')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Get public site settings (nav/banner/partners/topics)' })
  getSiteSettings() {
    return this.adminService.getSiteSettings();
  }
}
