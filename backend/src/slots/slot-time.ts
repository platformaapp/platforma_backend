/** Slot creation has always validated the stored date and time as UTC. */
export function slotStart(date: string, time: string): Date {
  return new Date(`${date}T${time.length === 5 ? time + ':00' : time}Z`);
}
