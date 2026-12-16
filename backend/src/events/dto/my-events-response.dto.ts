import type { EventPublication } from '../event-publication';

export class TimeLeftDto {
  days: number;
  hours: number;
  minutes: number;
  text: string;
}

export class UserInfoDto {
  id: string;
  name: string;
  avatar: string | null;
}

export class MyEventItemDto {
  id: string;
  title: string;
  type: 'standalone' | 'session_based';
  category: string | null;
  cover_url: string | null;
  teacher: UserInfoDto;
  student?: UserInfoDto;
  start_at: string | null;
  price: number;
  time_left: TimeLeftDto | null;
  status: string;
  slug: string;
  is_owner: boolean;
  publication?: EventPublication;
  participants_count?: number;
  max_participants?: number;
}

export class MyEventsPaginationDto {
  page: number;
  per_page: number;
  total: number;
}

export class MyEventsResponseDto {
  data: MyEventItemDto[];
  pagination: MyEventsPaginationDto;
}
