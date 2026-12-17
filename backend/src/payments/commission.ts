import { EntityManager } from 'typeorm';
import { PlatformSettings } from '../admin/entities/platform-settings.entity';

export const COMMISSION_KEY = 'commission_rate';
export const DEFAULT_COMMISSION_RATE = 20;

export async function effectiveCommissionRate(manager: EntityManager, tutorRate: number | null): Promise<number> {
  if (tutorRate != null) return Number(tutorRate);
  const setting = await manager.findOneBy(PlatformSettings, { key: COMMISSION_KEY });
  return setting ? Number(setting.value) : DEFAULT_COMMISSION_RATE;
}

export function commissionAmounts(price: number, rate: number) {
  const priceInKopecks = Math.round(price * 100);
  const feeInKopecks = Math.round(priceInKopecks * Math.round(rate * 100) / 10000);
  return {
    platformFee: feeInKopecks / 100,
    mentorRevenue: (priceInKopecks - feeInKopecks) / 100,
  };
}
