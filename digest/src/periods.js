'use strict';

/**
 * periods.js — calculate the time window each digest covers.
 *
 * We anchor everything to America/Toronto and the user's chosen reporting
 * time of 16:00 EDT (4PM US market close). When the cron fires at 4PM:
 *
 *   - daily   : window = (yesterday 4PM, today 4PM]
 *   - weekly  : window = (last Sunday 4PM, this Sunday 4PM]    (fires on Sun)
 *   - monthly : window = (1st of last month 4PM, 1st of this month 4PM]
 *               (we fire on the LAST day of the month at 4PM)
 *
 * All bounds are computed in UTC and serialized as ISO-8601. The cron schedule
 * itself converts to UTC (see systemd timer / cron expression in README).
 *
 * Implementation note: Toronto observes both EDT (-04:00) and EST (-05:00).
 * We use the proper Intl machinery via `formatToParts` rather than hard-coding
 * an offset so DST transitions don't silently double-count an hour.
 */

const TZ = 'America/Toronto';
const REPORT_HOUR = 16;  // 4 PM local

/**
 * Convert a "wall clock in TZ" date description to a UTC Date.
 * Uses the Intl APIs to find the correct UTC offset for that local moment,
 * including DST.
 */
function tzWallClockToUtc({ year, month, day, hour = 0, minute = 0 }) {
  // Trick: build a UTC date from the wall components, then use Intl to find
  // the offset that timezone would have at that instant, then subtract.
  const naive = new Date(Date.UTC(year, month - 1, day, hour, minute));
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: TZ,
    hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const parts = Object.fromEntries(fmt.formatToParts(naive).map(p => [p.type, p.value]));
  const asLocal = Date.UTC(
    +parts.year, +parts.month - 1, +parts.day,
    +parts.hour === 24 ? 0 : +parts.hour,    // Intl can return "24"
    +parts.minute, +parts.second,
  );
  const offsetMs = naive.getTime() - asLocal;
  return new Date(naive.getTime() + offsetMs);
}

function tzPartsAt(date) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: TZ,
    hour12: false,
    weekday: 'short',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit',
  });
  const p = Object.fromEntries(fmt.formatToParts(date).map(x => [x.type, x.value]));
  return {
    year: +p.year, month: +p.month, day: +p.day,
    hour: +p.hour === 24 ? 0 : +p.hour,
    minute: +p.minute,
    weekday: p.weekday,  // 'Sun'|'Mon'...
  };
}

// Day-count windows (used by both windowFor and the cron schedule docs).
// Calendar months are uneven; we use clean day counts so the window length
// is predictable across DST transitions and short months.
const PERIOD_DAYS = {
  daily      :   1,
  weekly     :   7,
  monthly    :  30,
  quarterly  :  90,
  semiannual : 180,
  annual     : 365,
};

const ALL_PERIODS = Object.keys(PERIOD_DAYS);

/**
 * Compute the window for the given period, anchored to a fire time.
 * @param {'daily'|'weekly'|'monthly'|'quarterly'|'semiannual'|'annual'} period
 * @param {Date} fireAt - when the cron fires (typically Date.now() at 4PM local)
 * @returns {{fromIso: string, toIso: string}}
 */
function windowFor(period, fireAt = new Date()) {
  const local = tzPartsAt(fireAt);
  // Anchor `to` at REPORT_HOUR local on the day the cron fires.
  const to = tzWallClockToUtc({
    year: local.year, month: local.month, day: local.day,
    hour: REPORT_HOUR, minute: 0,
  });
  const toIso = to.toISOString();
  const days = PERIOD_DAYS[period];
  if (days == null) throw new Error(`unknown period: ${period}`);
  const fromIso = new Date(to.getTime() - days * 24 * 3600_000).toISOString();
  return { fromIso, toIso };
}

/**
 * Should this cron fire today? Schedule rules:
 *   daily      — every day
 *   weekly     — Sundays
 *   monthly    — last day of every month
 *   quarterly  — last day of Mar / Jun / Sep / Dec
 *   semiannual — last day of Jun / Dec
 *   annual     — last day of Dec (the 31st)
 *
 * "Last day of month" is detected by: tomorrow is the 1st in the local TZ.
 */
function shouldFireToday(period, now = new Date()) {
  const local = tzPartsAt(now);
  if (period === 'daily')  return true;
  if (period === 'weekly') return local.weekday === 'Sun';

  const tomorrow = new Date(now.getTime() + 24 * 3600_000);
  const tParts   = tzPartsAt(tomorrow);
  const isLastDayOfMonth = tParts.day === 1;
  if (!isLastDayOfMonth) return false;

  if (period === 'monthly')    return true;
  if (period === 'quarterly')  return [3, 6, 9, 12].includes(local.month);
  if (period === 'semiannual') return [6, 12].includes(local.month);
  if (period === 'annual')     return local.month === 12;
  return false;
}

module.exports = {
  windowFor, shouldFireToday, tzPartsAt,
  REPORT_HOUR, TZ, ALL_PERIODS, PERIOD_DAYS,
};
