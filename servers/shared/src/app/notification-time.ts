import type { NotificationFields } from './notification-policy-contracts.js';

const formatters = new Map<string, Intl.DateTimeFormat>();
function minuteAt(at: number, zone: string) {
  let formatter = formatters.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-GB-u-nu-latn', {
      timeZone: zone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    if (formatters.size >= 32) formatters.delete(formatters.keys().next().value!);
    formatters.set(zone, formatter);
  }
  const values = formatter.formatToParts(new Date(at));
  return (
    Number(values.find((value) => value.type === 'hour')!.value) * 60 +
    Number(values.find((value) => value.type === 'minute')!.value)
  );
}
const minutes = (value: string) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
/** Inclusive start/exclusive end, evaluated against actual IANA civil time, including repeats/gaps. */
export function quietAt(fields: NotificationFields, at: number) {
  if (!fields.quiet.enabled) return false;
  const minute = minuteAt(at, fields.quiet.timeZone),
    start = minutes(fields.quiet.start),
    end = minutes(fields.quiet.end);
  return start < end ? minute >= start && minute < end : minute >= start || minute < end;
}
export function afterQuiet(fields: NotificationFields, at: number) {
  if (!quietAt(fields, at)) return at;
  let next = Math.floor(at / 60000) * 60000 + 60000;
  // The strict non-full-day window and bounded IANA transition scan guarantee a bounded lookup.
  for (let n = 0; n < 26 * 60; n++, next += 60000) if (!quietAt(fields, next)) return next;
  throw Error('Quiet-hours transition is outside the supported 26-hour bound');
}
export function noticeDueAt(
  fields: NotificationFields,
  category: 'routine' | 'needs-input',
  createdAt: number,
) {
  if (
    (category === 'routine' && fields.routine === 'off') ||
    (category === 'needs-input' && !fields.needsInput)
  )
    return null;
  const interval = fields.digestMinutes * 60000;
  const at =
    category === 'routine' && fields.routine === 'digest'
      ? (Math.floor(createdAt / interval) + 1) * interval
      : createdAt;
  return category === 'needs-input' && fields.needsInputDuringQuiet ? at : afterQuiet(fields, at);
}
export function eligibleNow(
  fields: NotificationFields,
  category: 'routine' | 'needs-input',
  now: number,
) {
  return (category === 'needs-input' && fields.needsInputDuringQuiet) || !quietAt(fields, now);
}
