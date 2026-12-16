import { IsNumber, IsString, IsUrl, Length, Max, Min } from 'class-validator';

export class ApplyAsTutorDto {
  @IsString()
  @Length(1, 70)
  shortBio: string;

  @IsString()
  @Length(1, 400)
  bio: string;

  @IsString()
  @Length(1, 160)
  specialization: string;

  @IsString()
  @Length(1, 1000)
  groupMeetings: string;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(1000000)
  hourlyRate: number;

  @IsUrl()
  avatarUrl: string;
}
