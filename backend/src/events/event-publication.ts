import { Event, EventStatus, EventType } from './entities/event.entity';

export type EventPublication = 'published' | 'pending' | 'rejected' | 'draft' | 'cancelled' | 'hidden';

// Keep the visibility of older events. New submissions have an explicit review state.
export const PUBLIC_EVENT_REVIEW = "(event.reviewState IS NULL OR event.reviewState = 'approved')";

export function eventPublication(event: Event): EventPublication {
  if (event.status === EventStatus.CANCELLED) return 'cancelled';
  if (event.isBlocked || event.mentor?.isBlocked || event.mentor?.deletedAt) return 'hidden';
  if (event.reviewState === 'rejected') return 'rejected';
  if (event.status === EventStatus.DRAFT) return 'draft';
  if (event.reviewState === 'pending') return 'pending';
  return 'published';
}

export function isPublicEvent(event: Event): boolean {
  return event.type === EventType.STANDALONE && eventPublication(event) === 'published';
}
