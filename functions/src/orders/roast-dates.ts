import {HttpsError} from 'firebase-functions/v2/https';
import type {PoolClient} from 'pg';
import {integer, localParts} from './booking';

export type RoastDateChange = {action:'LIST_ROAST_DATES'} |
  {action:'SET_ROAST_DATE'; day:string; enabled:boolean; expectedRevision:number};

export function isCalendarDay(day:unknown): day is string {
  if (typeof day!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(day)||day<'0001-01-01') return false;
  const instant=new Date(day+'T00:00:00Z');
  return Number.isFinite(instant.valueOf())&&instant.toISOString().slice(0,10)===day;
}

export function validateRoastDate(value:Record<string,unknown>): RoastDateChange {
  if (value.action==='LIST_ROAST_DATES'&&Object.keys(value).length===1) return {action:'LIST_ROAST_DATES'};
  if (value.action==='SET_ROAST_DATE'&&Object.keys(value).every(k=>['action','day','enabled','expectedRevision'].includes(k))
    &&isCalendarDay(value.day)&&typeof value.enabled==='boolean'&&integer(value.expectedRevision,0,2147483646)) {
    return {action:value.action,day:value.day,enabled:value.enabled,expectedRevision:Number(value.expectedRevision)};
  }
  throw new HttpsError('invalid-argument','BOOKING_CONFIGURATION_INVALID');
}

/** The caller holds the booking capacity lock, so the dates and revision share a snapshot. */
export async function manageRoastDates(db:PoolClient, actorUid:string, input:RoastDateChange, now:Date) {
  const today=localParts(now).day;
  const settings=(await db.query<{revision:number}>("SELECT revision FROM booking_settings WHERE id='default'")).rows[0];
  if (!settings) throw new HttpsError('failed-precondition','BOOKING_NOT_CONFIGURED');
  if (input.action==='SET_ROAST_DATE') {
    if (input.day<today) throw new HttpsError('invalid-argument','BOOKING_CONFIGURATION_INVALID');
    if (input.expectedRevision!==settings.revision) throw new HttpsError('aborted','BOOKING_CONFIGURATION_CONFLICT');
    const changed=input.enabled
      ? await db.query('INSERT INTO roast_schedule_date(day) VALUES($1) ON CONFLICT DO NOTHING',[input.day])
      : await db.query('DELETE FROM roast_schedule_date WHERE day=$1',[input.day]);
    if (changed.rowCount) {
      await db.query("UPDATE booking_settings SET revision=revision+1,updated_at=clock_timestamp(),updated_by=$1 WHERE id='default'",[actorUid]);
      settings.revision++;
    }
  }
  const dates=(await db.query<{day:string}>('SELECT to_char(day,\'YYYY-MM-DD\') AS day FROM roast_schedule_date WHERE day>=$1 ORDER BY day',[today])).rows;
  return {revision:settings.revision,days:dates.map(row=>row.day)};
}
