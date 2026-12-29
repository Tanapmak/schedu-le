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
  | 'leaveCover' | 'created' | 'deleted' | 'time' | 'room' | 'mc' | 'pd' | 'replaced' | 'status' | 'cancelReason' | 'location' | 'note' | 'hours' | 'published';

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
  // Approved / pending leave around the month, to spot edits that cover someone on leave.
  const { rows: leaves } = await db.query(
    `SELECT person_id::int, lower(period) AS start, upper(period) AS "end" FROM leave_requests
      WHERE status IN ('approved', 'pending') AND period && tstzrange($1::timestamptz - interval '62 days', $2::timestamptz + interval '62 days')`,
    [from, to],
  );
  const onLeave = (personId: number, s: Snapshot) =>
    leaves.some((l) => l.person_id === personId && new Date(l.start) < new Date(s.end) && new Date(l.end) > new Date(s.start));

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
      if (b && a) entry.changes.unshift(...covers(b, a, name, onLeave));
    }
    return entry;
  });
}

/** "brand", "other: ไฟดับ" or a plain reason from before reason codes existed. */
const cancelText = (s: Snapshot) =>
  s.cancelReasonCode && s.cancelReason && s.cancelReason !== s.cancelReasonCode
    ? `${s.cancelReasonCode}: ${s.cancelReason}`
    : s.cancelReasonCode ?? s.cancelReason;

/** People taken off a session while on leave, and who was put in their role. */
function covers(b: Snapshot, a: Snapshot, name: (id: number) => string, onLeave: (id: number, s: Snapshot) => boolean): Change[] {
  const active = (s: Snapshot) => s.staff.filter((x) => !x.replaced);
  const before = new Set(active(b).map((x) => x.personId));
  const after = new Set(active(a).map((x) => x.personId));
  return active(b)
    .filter((x) => !after.has(x.personId) && onLeave(x.personId, b))
    .map((x) => ({
      field: 'leaveCover' as const,
      person: name(x.personId),
      before: name(x.personId),
      after: active(a).filter((y) => y.role === x.role && !before.has(y.personId)).map((y) => name(y.personId)).join(', ') || null,
    }));
}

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

// ---- Who covered a person on leave ----

export interface LeaveCover {
  sessionId: number;
  room: string | null;
  /** The session's time when the person was taken off it. */
  start: string;
  end: string;
  role: string;
  /** People put in the same role by that change (empty: the seat was left open). */
  coveredBy: string[];
  /** The session now: 'published', 'cancelled', or null when it was merged away. */
  status: string | null;
  at: string;
  actor: string | null;
}

/**
 * Sessions during a leave that the person was taken off, and who took their place.
 * Read from the change log, so it only knows changes made since logging started.
 */
export async function leaveCovers(db: Db, leaveId: number): Promise<LeaveCover[] | undefined> {
  const { rows: lr } = await db.query(`SELECT person_id::int, lower(period) AS start, upper(period) AS "end" FROM leave_requests WHERE id = $1`, [leaveId]);
  const leave = lr[0];
  if (!leave) return undefined;
  const { rows } = await db.query(
    `SELECT a.entity_id::int AS session_id, a.at, a.before, a.after, p.nickname AS actor, s.status
       FROM audit_log a
       LEFT JOIN people p ON p.id = a.actor_id
       LEFT JOIN sessions s ON s.id = a.entity_id
      WHERE a.entity = 'sessions' AND a.action IN ('edit', 'swap', 'merge')
        AND a.before->'staff' @> jsonb_build_array(jsonb_build_object('personId', $1::int, 'replaced', false))
        AND NOT COALESCE(a.after->'staff' @> jsonb_build_array(jsonb_build_object('personId', $1::int, 'replaced', false)), false)
        AND tstzrange((a.before->>'start')::timestamptz, (a.before->>'end')::timestamptz) && tstzrange($2, $3)
      ORDER BY (a.before->>'start')::timestamptz, a.at`,
    [leave.person_id, leave.start, leave.end],
  );
  const people = new Map((await listPeople(db)).map((p) => [p.id, p.nickname]));
  const rooms = new Map((await listRooms(db)).map((r) => [r.id, r.name]));
  return rows.map((r) => {
    const b = r.before as Snapshot;
    const a = r.after as Snapshot | null;
    const role = b.staff.find((x) => x.personId === leave.person_id && !x.replaced)!.role;
    const had = new Set(b.staff.filter((x) => !x.replaced).map((x) => x.personId));
    const added = (a?.staff ?? []).filter((x) => x.role === role && !x.replaced && !had.has(x.personId));
    return {
      sessionId: r.session_id,
      room: rooms.get(b.roomId) ?? null,
      start: b.start,
      end: b.end,
      role,
      coveredBy: added.map((x) => people.get(x.personId) ?? `#${x.personId}`),
      status: a ? r.status ?? null : null,
      at: new Date(r.at).toISOString(),
      actor: r.actor ?? null,
    };
  });
}
