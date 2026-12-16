import { EntityManager } from 'typeorm';
import { PlatformSettings } from '../admin/entities/platform-settings.entity';

export const CONSULTATION_COMMISSION_MINIMUM = 100;
export const DEFAULT_COMMISSION_RATE = 0;

export async function consultationCommissionRate(manager: EntityManager, tutorRate: number | null): Promise<number> {
  if (tutorRate != null) return Number(tutorRate);
  const setting = await manager.findOneBy(PlatformSettings, { key: 'commission_rate' });
  return setting ? Number(setting.value) : DEFAULT_COMMISSION_RATE;
}

export function consultationFee(price: number, rate: number): number {
  return price >= CONSULTATION_COMMISSION_MINIMUM ? Math.round(price * rate) / 100 : 0;
}
