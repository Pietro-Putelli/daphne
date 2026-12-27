/**
 * Reads an ISO 8601 time with a zone, so that it never depends on the
 * server's zone; null for anything else. `Date` rolls an impossible day over
 * (Feb 30 becomes Mar 2), so the day is checked against its month.
 */
export function parseZonedTime(value: unknown): Date | null {
  if (typeof value !== "string") return null;
  const match =
    /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.exec(
      value,
    );
  if (!match) return null;

  const [year, month, day] = match.slice(1, 4).map(Number);
  const calendarDay = new Date(Date.UTC(year, month - 1, day));
  if (calendarDay.getUTCMonth() !== month - 1) return null;

  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}
