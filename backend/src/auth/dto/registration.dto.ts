import { IsEmail, IsString, MinLength, IsEnum, IsOptional, Matches, IsDefined } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

export class RegisterDto {
  @ApiProperty()
  @IsEmail()
  email!: string;

  @ApiProperty()
  @IsString()
  @MinLength(6)
  password!: string;

  @ApiProperty()
  @IsString()
  @MinLength(2)
  fullName!: string;

  @ApiProperty({ enum: ['student', 'tutor', 'admin'] })
  @IsEnum(['student', 'tutor', 'admin'])
  role!: 'student' | 'tutor' | 'admin';

  @ApiProperty()
  @IsString()
  @IsDefined({ message: 'Укажите телефон' })
  @Matches(/^\+7\d{10}$/, { message: 'Укажите телефон в формате +7XXXXXXXXXX' })
  phone!: string;

  @ApiProperty({ description: 'Telegram username without @' })
  @IsString()
  @IsDefined({ message: 'Укажите Telegram' })
  @Matches(/^@?[^@\s]+$/, { message: 'Укажите имя пользователя Telegram' })
  telegram!: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  avatarUrl?: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  bio?: string;
}
