import { monthRange } from './sessions.js';
import { getSession, listPeople, listRooms, type Db, type SessionRow } from './store.js';

/**
 * History of changes to live sessions, kept in audit_log (entity 'sessions').
 * Each change stores a small snapshot of the session before and after, so the log page
 * and the payroll Excel can show "who changed what, when" for any month.
 * Drafts are not logged: nobody is booked until the schedule is published.
 */

export type SessionAction = 'edit' | 'cancel' | 'merge' | 'swap' | 'publish';

export interface Snapshot {
  roomId: number;
  start: string;
  end: string;
  status: string;
  location: string;
  offsiteName: string | null;
  note: string | null;
  cancelReason: string | null;
  cancelReasonCode: string | null;
  staff: { personId: number; role: string; replaced: boolean }[];
}

const toSnapshot = (s: SessionRow): Snapshot => ({
  roomId: s.roomId,
  start: s.start.toISOString(),
  end: s.end.toISOString(),
  status: s.status,
  location: s.location,
  offsiteName: s.offsite?.name ?? null,
  note: s.note,
  cancelReason: s.cancelReason,
  cancelReasonCode: s.cancelReasonCode,
  staff: s.staff
    .map((x) => ({ personId: x.personId, role: x.role, replaced: Boolean(x.replaced) }))
    .sort((a, b) => a.role.localeCompare(b.role) || a.personId - b.personId),
});

/** Current state of the given sessions; a missing id means the session does not exist (now). */
export async function snapshotSessions(db: Db, ids: number[]): Promise<Map<number, Snapshot>> {
  const out = new Map<number, Snapshot>();
  // Sequential: a pg client runs one query at a time.
  for (const id of new Set(ids)) {
    const s = await getSession(db, id);
    if (s) out.set(id, toSnapshot(s));
  }
  return out;
}

/** Writes one log row per session that really changed. Draft-only sessions are skipped. */
export async function logSessionChanges(
  db: Db,
  actorId: number | undefined,
  action: SessionAction,
  before: Map<number, Snapshot>,
  after: Map<number, Snapshot>,
): Promise<void> {
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    const b = before.get(id) ?? null;
    const a = after.get(id) ?? null;
    if ((b?.status ?? 'draft') === 'draft' && (a?.status ?? 'draft') === 'draft') continue;
    if (JSON.stringify(b) === JSON.stringify(a)) continue;
    await db.query(
      `INSERT INTO audit_log (actor_id, action, entity, entity_id, before, after) VALUES ($1, $2, 'sessions', $3, $4, $5)`,
      [actorId ?? null, action, id, b && JSON.stringify(b), a && JSON.stringify(a)],
    );
  }
}

/** Runs `change` and logs what it did to the given sessions, in the caller's transaction. */
export async function withSessionLog<T>(
  db: Db,
  actorId: number | undefined,
  action: SessionAction,
  ids: number[],
  change: () => Promise<T>,
): Promise<T> {
  const before = await snapshotSessions(db, ids);
  const out = await change();
  await logSessionChanges(db, actorId, action, before, await snapshotSessions(db, ids));
  return out;
}

export async function logPublish(db: Db, actorId: number | undefined, from: Date, to: Date, count: number): Promise<void> {
  if (!count) return;
  await db.query(`INSERT INTO audit_log (actor_id, action, entity, after) VALUES ($1, 'publish', 'sessions', $2)`, [
    actorId ?? null,
    JSON.stringify({ from: from.toISOString(), to: to.toISOString(), count }),
  ]);
}

// ---- Reading the log ----

export type ChangeField =
  | 'created' | 'deleted' | 'time' | 'room' | 'mc' | 'pd' | 'replaced' | 'status' | 'cancelReason' | 'location' | 'note' | 'hours' | 'published';

export interface Change {
  field: ChangeField;
  /** For 'hours': whose hours. */
  person?: string;
  before: string | null;
  after: string | null;
}

export interface LogEntry {
  id: number;
  at: string;
  actor: string | null;
  action: string;
  sessionId: number | null;
  room: string | null;
  /** The live's time (after the change, or before it if the session is gone). */
  start: string | null;
  end: string | null;
  changes: Change[];
}

const bkk = (iso: string) => new Date(new Date(iso).getTime() + 7 * 3_600_000).toISOString();
const dayLabel = (iso: string) => {
  const d = bkk(iso);
  return `${d.slice(8, 10)}/${d.slice(5, 7)}`;
};
const timeLabel = (start: string, end: string) => `${dayLabel(start)} ${bkk(start).slice(11, 16)}-${bkk(end).slice(11, 16)}`;

/** Every logged change to sessions in a Bangkok month, newest first. */
export async function sessionLog(db: Db, month: string, by: 'change' | 'session' = 'session'): Promise<LogEntry[]> {
  const { from, to } = monthRange(new Date(`${month}-15T00:00:00+07:00`));
  const when =
    by === 'change'
      ? `a.at >= $1 AND a.at < $2`
      : `COALESCE((a.after->>'start')::timestamptz, (a.before->>'start')::timestamptz, lower(s.period), (a.after->>'from')::timestamptz) >= $1
         AND COALESCE((a.after->>'start')::timestamptz, (a.before->>'start')::timestamptz, lower(s.period), (a.after->>'from')::timestamptz) < $2`;
  const { rows } = await db.query(
    `SELECT a.id::int, a.at, a.action, a.entity_id::int AS session_id, a.before, a.after, p.nickname AS actor,
            s.room_id::int AS room_id, lower(s.period) AS start, upper(s.period) AS "end"
       FROM audit_log a
       LEFT JOIN people p ON p.id = a.actor_id
       LEFT JOIN sessions s ON s.id = a.entity_id
      WHERE a.entity = 'sessions' AND ${when}
      ORDER BY a.at DESC, a.id DESC`,
    [from, to],
  );
  const people = new Map((await listPeople(db)).map((p) => [p.id, p.nickname]));
  const rooms = new Map((await listRooms(db)).map((r) => [r.id, r.name]));
  const name = (id: number) => people.get(id) ?? `#${id}`;

  return rows.map((r): LogEntry => {
    const b: Snapshot | null = r.action === 'hours_credit' || r.action === 'publish' ? null : r.before;
    const a: Snapshot | null = r.action === 'hours_credit' || r.action === 'publish' ? null : r.after;
    const ref = a ?? b;
    const entry: LogEntry = {
      id: r.id,
      at: new Date(r.at).toISOString(),
      actor: r.actor ?? null,
      action: r.action,
      sessionId: r.session_id ?? null,
      room: ref ? rooms.get(ref.roomId) ?? null : r.room_id ? rooms.get(r.room_id) ?? null : null,
      start: ref?.start ?? (r.start ? new Date(r.start).toISOString() : null),
      end: ref?.end ?? (r.end ? new Date(r.end).toISOString() : null),
      changes: [],
    };
    if (r.action === 'publish') {
      const p = r.after as { from: string; to: string; count: number };
      entry.start = p.from;
      entry.end = p.to;
      entry.changes.push({ field: 'published', before: null, after: `${p.count} (${dayLabel(p.from)}-${dayLabel(new Date(new Date(p.to).getTime() - 1).toISOString())})` });
    } else if (r.action === 'hours_credit') {
      const hb = r.before as { personId: number; credit: string; note: string | null };
      const ha = r.after as { personId: number; credit: string; note: string | null };
      const show = (h: { credit: string; note: string | null }) => (h.note ? `${h.credit} (${h.note})` : h.credit);
      entry.changes.push({ field: 'hours', person: name(ha.personId), before: show(hb), after: show(ha) });
    } else {
      entry.changes = diff(b, a, name, (id) => rooms.get(id) ?? `#${id}`);
    }
    return entry;
  });
}

/** "brand", "other: ไฟดับ" or a plain reason from before reason codes existed. */
const cancelText = (s: Snapshot) =>
  s.cancelReasonCode && s.cancelReason && s.cancelReason !== s.cancelReasonCode
    ? `${s.cancelReasonCode}: ${s.cancelReason}`
    : s.cancelReasonCode ?? s.cancelReason;

function diff(b: Snapshot | null, a: Snapshot | null, name: (id: number) => string, room: (id: number) => string): Change[] {
  const staffOf = (s: Snapshot, role: string) =>
    s.staff.filter((x) => x.role === role && !x.replaced).map((x) => name(x.personId)).join(', ') || '-';
  const replacedOf = (s: Snapshot) => s.staff.filter((x) => x.replaced).map((x) => name(x.personId)).join(', ') || '-';
  const place = (s: Snapshot) => (s.location === 'offsite' ? `offsite: ${s.offsiteName ?? ''}` : s.location);
  const describe = (s: Snapshot) => `${room(s.roomId)} ${timeLabel(s.start, s.end)} MC: ${staffOf(s, 'mc')} PD: ${staffOf(s, 'pd')}`;
  if (!b && a) return [{ field: 'created', before: null, after: describe(a) }];
  if (b && !a) return [{ field: 'deleted', before: describe(b), after: null }];
  if (!b || !a) return [];
  const out: Change[] = [];
  const push = (field: ChangeField, x: string | null, y: string | null) => {
    if ((x ?? '') !== (y ?? '')) out.push({ field, before: x, after: y });
  };
  push('status', b.status, a.status);
  push('time', timeLabel(b.start, b.end), timeLabel(a.start, a.end));
  push('room', room(b.roomId), room(a.roomId));
  push('mc', staffOf(b, 'mc'), staffOf(a, 'mc'));
  push('pd', staffOf(b, 'pd'), staffOf(a, 'pd'));
  push('replaced', replacedOf(b), replacedOf(a));
  push('cancelReason', cancelText(b), cancelText(a));
  push('location', place(b), place(a));
  push('note', b.note, a.note);
  return out;
}
