import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsDefined,
  IsIn,
  IsObject,
  Matches,
  IsArray,
  IsOptional,
  IsString,
  IsUrl,
  Length,
  ValidateNested,
} from 'class-validator';

export const SEO_PAGES = ['home', 'events', 'explore', 'journal', 'about-us'] as const;

export class PageSeoDto {
  @IsDefined()
  @IsIn(SEO_PAGES)
  page: typeof SEO_PAGES[number];

  @IsDefined()
  @IsString()
  @Length(1, 150)
  @Matches(/\S/)
  title: string;

  @IsDefined()
  @IsString()
  @Length(1, 400)
  @Matches(/\S/)
  description: string;

  @IsOptional()
  @IsString()
  @Length(0, 150)
  ogTitle?: string;

  @IsOptional()
  @IsString()
  @Length(0, 400)
  ogDescription?: string;

  @IsOptional()
  @IsUrl({ protocols: ['https', 'http'], require_protocol: true, require_tld: false, disallow_auth: true })
  @Length(1, 2048)
  ogImage?: string;
}

export class NavItemDto {
  @IsString()
  @Length(1, 50)
  label: string;

  @IsOptional()
  @IsUrl({ require_tld: false, require_protocol: false })
  iconUrl?: string;
}

export class BannerDto {
  @IsOptional()
  @IsUrl({ require_tld: false, require_protocol: false })
  mobileImageUrl?: string;

  @IsOptional()
  @IsUrl({ require_tld: false, require_protocol: false })
  imageUrl?: string;

  @IsOptional()
  @IsUrl({ require_tld: false, require_protocol: false })
  linkUrl?: string;
}

export class PartnerDto {
  @IsString()
  @Length(1, 100)
  name: string;

  @IsUrl({ require_tld: false, require_protocol: false })
  logoUrl: string;

  @IsOptional()
  @IsUrl({ require_tld: false, require_protocol: false })
  linkUrl?: string;
}

/** Страница "О нас" (ссылка p(34) в шапке) — большое фото, заголовок,
 *  текст (референс: vladyakunin.ru/projects/kontent-kak-sistema-rosta) —
 *  полностью редактируется из админки. */
export class AboutUsDto {
  @IsOptional()
  @IsUrl({ require_tld: false, require_protocol: false })
  photoUrl?: string;

  @IsOptional()
  @IsString()
  @Length(0, 300)
  heading?: string;

  @IsOptional()
  @IsString()
  @Length(0, 5000)
  text?: string;
}

/**
 * Единая настройка сайта, управляемая из админки — навигация (текст/иконки),
 * баннер (картинка + ссылка), партнёры (лого + ссылки) и рубрикатор
 * (список тем). Хранится одной строкой JSON в platform_settings
 * (ключ SITE_SETTINGS_KEY, см. admin.service.ts) — свой отдельный набор
 * таблиц ради этого не заводили.
 */
export class SiteSettingsDto {
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(SEO_PAGES.length)
  @IsObject({ each: true })
  @ArrayUnique((item: PageSeoDto) => item?.page)
  @ValidateNested({ each: true })
  @Type(() => PageSeoDto)
  pageSeo?: PageSeoDto[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(5)
  @ValidateNested({ each: true })
  @Type(() => NavItemDto)
  navItems?: NavItemDto[];

  @IsOptional()
  @ValidateNested()
  @Type(() => BannerDto)
  banner?: BannerDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => BannerDto)
  articleBanner?: BannerDto;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => PartnerDto)
  partners?: PartnerDto[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(30)
  @IsString({ each: true })
  topics?: string[];

  @IsOptional()
  @ValidateNested()
  @Type(() => AboutUsDto)
  aboutUs?: AboutUsDto;
}
