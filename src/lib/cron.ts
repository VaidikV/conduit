import { CronExpressionParser } from 'cron-parser';

/**
 * Cron arithmetic in one place (phase 4, cron timezone support).
 *
 * A cron expression is wall-clock time, so it is meaningless without the
 * zone whose wall it reads. Before this, the scheduler parsed expressions
 * in the server process timezone: "0 9 * * *" meant 9am wherever the host
 * happened to sit (UTC on most cloud hosts), and moving the host silently
 * moved every schedule. A workflow may now pin an IANA timezone in
 * trigger.timezone, and the next occurrence is computed on that wall clock,
 * daylight saving included. Unset keeps the old behavior: server timezone.
 *
 * The computation is deliberately split in two. cron-parser finds the next
 * wall-clock time the expression names (parsed as if UTC, so the fields are
 * pure wall time), and this module maps that wall time to a real instant in
 * the zone. cron-parser's own timezone handling is not trusted with the
 * second half: verified against real zones, its next() returns the second
 * occurrence of an ambiguous wall time in some zones (America/Havana), its
 * prev() throws crossing a midnight spring-forward gap (America/Santiago),
 * and it double-fires folds that are not one hour (Australia/Lord_Howe,
 * Pacific/Chatham, Antarctica/Troll).
 *
 * DST semantics, uniform for every expression, dense ones included: each
 * scheduled wall time fires exactly once. A wall time that does not exist
 * on spring-forward day (2:30am in Los Angeles, midnight in Santiago) fires
 * at the first valid instant after the gap, when the clock lands (3:00am,
 * 1:00am). Firing at gap end, rather than shifted by the gap length, keeps
 * chronological order: a shifted 2:20 in a 30-minute gap would land after
 * a scheduled 2:35 and, next-occurrence being stateless, one of the two
 * would silently never fire. Wall times that collide at the same gap-end
 * instant merge into one run. A wall time that happens twice on fall-back
 * day fires at the first occurrence only, so a sub-hourly expression does
 * not re-fire the repeated hour. Never zero runs for a scheduled wall
 * time, never two, collisions at one instant aside.
 */

/** True when the name is a timezone the runtime knows (IANA name or alias). */
export function isValidTimezone(timezone: unknown): timezone is string {
  if (typeof timezone !== 'string' || timezone.length === 0) return false;
  try {
    // Intl throws RangeError on an unknown zone. cron-parser throws a far
    // more obscure error, so this is the check that produces a clean 400.
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

/**
 * The next occurrence of a cron expression strictly after `from`, read on
 * the wall clock of `timezone` when given, else the server timezone.
 * Throws on a bad expression or timezone; callers validate or log-and-skip.
 */
export function nextCronDate(expr: string, timezone?: string, from = new Date()): Date {
  if (timezone !== undefined && !isValidTimezone(timezone)) {
    throw new Error(`invalid timezone: ${JSON.stringify(timezone)}`);
  }
  const zone = timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  // Walk wall-clock occurrences until one maps to an instant after `from`.
  // Normally the first candidate qualifies; the loop only turns near a
  // fall-back fold, where the next wall time may already have fired at its
  // first occurrence while `from` sits in the repeated hour.
  let wallCursor = wallAsUtcMs(from, zone);
  for (let i = 0; i < 8; i++) {
    const wall = CronExpressionParser.parse(expr, {
      currentDate: new Date(wallCursor),
      tz: 'UTC',
    })
      .next()
      .toDate()
      .getTime();
    const instants = wallToInstants(wall, zone);
    if (instants.length === 0) {
      // Spring-forward gap: this wall time never happens. Fire at the
      // first valid instant after the gap, the transition instant itself.
      const gapEnd = gapEndInstant(wall, zone);
      if (gapEnd > from.getTime()) return new Date(gapEnd);
    } else if (instants[0] > from.getTime()) {
      // Normal time, or the first showing of an ambiguous one.
      return new Date(instants[0]);
    } else if (instants.length > 1) {
      // `from` is inside the repeated hour and this wall time already
      // fired at its first showing. Jump the wall cursor past the whole
      // repeated range at once: stepping occurrence by occurrence would
      // take thousands of iterations for a dense expression, and the
      // remaining wall times in the range must not fire again anyway.
      const foldMs = instants[1] - instants[0];
      const transition = transitionInstant(instants[0], instants[1], zone);
      // The repeated wall range starts at the transition's wall time and
      // runs for the fold length; cursor just before its end so the first
      // wall time after the fold is the next candidate.
      wallCursor = wallAsUtcMs(new Date(transition), zone) + foldMs - 1;
      continue;
    }
    // This wall time is already past: move to the next wall occurrence.
    wallCursor = wall;
  }
  throw new Error(`could not compute next occurrence of ${JSON.stringify(expr)}`);
}

/** Wall-clock fields of an instant in a zone, as a UTC timestamp. */
function wallAsUtcMs(instant: Date, zone: string): number {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(instant);
  const field = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  // en-GB can report hour 24 at midnight in some runtimes; normalize.
  const hour = field('hour') % 24;
  return Date.UTC(field('year'), field('month') - 1, field('day'), hour, field('minute'), field('second'));
}

/** Zone offset at an instant: wall time minus UTC, in milliseconds. */
function offsetMs(zone: string, instantMs: number): number {
  const truncated = Math.floor(instantMs / 1000) * 1000;
  return wallAsUtcMs(new Date(truncated), zone) - truncated;
}

/**
 * Every instant whose wall time in the zone equals `wall` (a UTC timestamp
 * carrying wall fields): none in a spring-forward gap, one normally, two
 * in a fall-back fold. Candidate offsets are sampled around the wall time
 * and each guess is verified by reading its wall time back, so a wrong
 * guess can never slip through.
 */
function wallToInstants(wall: number, zone: string): number[] {
  const offsets = new Set<number>();
  for (const deltaHours of [-26, -2, 0, 2, 26]) {
    offsets.add(offsetMs(zone, wall + deltaHours * 3_600_000));
  }
  const instants = new Set<number>();
  for (const offset of offsets) {
    const instant = wall - offset;
    if (wallAsUtcMs(new Date(instant), zone) === wall) instants.add(instant);
  }
  return [...instants].sort((a, b) => a - b);
}

/**
 * The transition instant ending the spring-forward gap that contains the
 * wall time `wall`: the first instant carrying the post-transition offset.
 * Found by binary search between samples a day either side; real zones
 * never have two transitions that close together (the closest pair in
 * 2025-2030 is 35 days apart, Africa/Casablanca Ramadan).
 */
function gapEndInstant(wall: number, zone: string): number {
  return transitionInstant(wall - 26 * 3_600_000, wall + 26 * 3_600_000, zone);
}

/** First instant in (lo, hi] carrying hi's offset: the transition instant. */
function transitionInstant(lo: number, hi: number, zone: string): number {
  const offsetAfter = offsetMs(zone, hi);
  while (hi - lo > 1) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (offsetMs(zone, mid) === offsetAfter) hi = mid;
    else lo = mid;
  }
  return hi;
}
