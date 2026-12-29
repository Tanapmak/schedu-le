import ExcelJS from 'exceljs';
import { hoursReport } from './hours.js';
import { creditResolver } from './credit.js';
import { hoursOf, LEAVE_REASONS, type Credit } from './rules/index.js';
import { FORGOT_RECORD_DEDUCTION, resultsBySession } from './results.js';
import { monthSummary } from './liveSummary.js';
import { monthRange } from './sessions.js';
import { sessionLog } from './sessionLog.js';
import { listPeople, listRooms, sessionsBetween, type Db } from './store.js';

/**
 * Month workbook for payroll. It carries hours and results only, no pay rates or salaries:
 * accounting applies the pay formula. Guests (retail trainers) are left out, since they are
 * not paid through live payroll. Freelancers get their own sheet listing every live.
 */
const RED = 'FFE60012';
const BLACK = 'FF111111';

const bkk = (d: Date) => new Date(d.getTime() + 7 * 3_600_000);
const dateCell = (d: Date) => bkk(d).toISOString().slice(0, 10);
const timeCell = (d: Date) => bkk(d).toISOString().slice(11, 16);
const round2 = (n: number) => Math.round(n * 100) / 100;
const timeslot = (s: { start: Date; end: Date }) => `${timeCell(s.start)} - ${timeCell(s.end)}`;

function header(ws: ExcelJS.Worksheet, columns: { header: string; key: string; width: number; numFmt?: string }[]) {
  ws.columns = columns.map(({ numFmt, ...c }) => ({ ...c, style: numFmt ? { numFmt } : {} }));
  const row = ws.getRow(1);
  row.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: BLACK } };
  row.alignment = { vertical: 'middle' };
  row.height = 22;
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: columns.length } };
}

export async function payrollWorkbook(db: Db, month: string, now = new Date()): Promise<ExcelJS.Workbook> {
  const { from, to } = monthRange(new Date(`${month}-15T00:00:00+07:00`));
  const people = new Map((await listPeople(db)).map((p) => [p.id, p]));
  const rooms = new Map((await listRooms(db)).map((r) => [r.id, r]));
  const sessions = (await sessionsBetween(db, from, to)).filter((s) => s.start >= from && s.start < to);
  const results = await resultsBySession(db, from, to);
  const hours = await hoursReport(db, month, now);
  const credit = await creditResolver(db, sessions, now);
  const live = await monthSummary(db, month, now, { id: 0, role: 'admin' });
  const missingOf = (personId: number) => live.byPerson.find((p) => p.personId === personId);
  const liveOf = new Map(live.sessions.map((x) => [x.id, x]));
  const charged = (sessionId: number, personId: number) => {
    const x = liveOf.get(sessionId);
    return Boolean(x && (x.status === 'missing' || x.status === 'late') && x.responsible.includes(personId));
  };
  const clocks = await clockBySession(db, sessions.map((s) => s.id));
  const lastDay = dateCell(new Date(live.cutoff.getTime() - 1));
  const deductionStatus = (fined: boolean) => (fined ? 'Charged' : `Pending: record by ${lastDay}`);

  // One line per person per session that earns hours.
  const lines = sessions.flatMap((s) =>
    s.staff
      .filter((st) => credit(s, st).status === 'credited')
      .map((st) => ({ s, st, person: people.get(st.personId)!, room: rooms.get(s.roomId)!, result: results.get(s.id) }))
      .filter((l) => l.person && l.person.employment !== 'guest'),
  );
  // The Sessions sheet lists everyone on every live or cancelled session, with the hours each
  // one earned, so payroll can be checked on one sheet (cancelled and replaced lines earn 0 or wait).
  const sheetLines = sessions
    .filter((s) => s.status === 'published' || s.status === 'cancelled')
    .flatMap((s) =>
      s.staff.map((st) => ({ s, st, person: people.get(st.personId)!, room: rooms.get(s.roomId)!, result: results.get(s.id) })),
    )
    .filter((l) => l.person && l.person.employment !== 'guest');

  const wb = new ExcelJS.Workbook();
  wb.creator = 'Schedu-le';
  wb.created = new Date();

  // ---- Summary: hours vs KPI, and GMV of own sessions for commission.
  const summary = wb.addWorksheet('Summary', { properties: { tabColor: { argb: RED } } });
  header(summary, [
    { header: 'Nickname', key: 'nickname', width: 14 },
    { header: 'Position', key: 'position', width: 10 },
    { header: 'Employment', key: 'employment', width: 12 },
    { header: 'Own-role hours', key: 'own', width: 15, numFmt: '0.0' },
    { header: 'KPI hours', key: 'kpi', width: 11, numFmt: '0' },
    { header: 'vs KPI', key: 'vs', width: 10, numFmt: '+0.0;-0.0;0' },
    { header: 'Hours over KPI', key: 'over', width: 15, numFmt: '0.0' },
    { header: 'Other-role hours (as MC)', key: 'cross', width: 22, numFmt: '0.0' },
    { header: 'Total hours', key: 'total', width: 12, numFmt: '0.0' },
    { header: 'of which cancelled, counted', key: 'cancelled', width: 24, numFmt: '0.0' },
    { header: 'Pending hours (not counted yet)', key: 'pending', width: 28, numFmt: '0.0' },
    { header: 'Sessions', key: 'sessions', width: 10 },
    { header: 'GMV as MC (screen, pre-refund)', key: 'gmvMc', width: 28, numFmt: '#,##0' },
    { header: 'GMV as PD (screen, pre-refund)', key: 'gmvPd', width: 28, numFmt: '#,##0' },
    { header: 'Results not recorded', key: 'missing', width: 20 },
    { header: 'Forgot-to-record deduction (THB)', key: 'deduction', width: 30, numFmt: '#,##0' },
    { header: 'At risk if not recorded by cut-off (THB)', key: 'atRisk', width: 34, numFmt: '#,##0' },
  ]);
  for (const h of hours) {
    if (h.employment === 'guest' || (h.totalHours === 0 && h.pendingHours === 0)) continue;
    const mine = lines.filter((l) => l.st.personId === h.personId);
    const gmv = (role: 'mc' | 'pd') => mine.filter((l) => l.st.role === role).reduce((a, l) => a + (l.result?.gmv ?? 0), 0);
    summary.addRow({
      nickname: h.nickname,
      position: h.position.toUpperCase(),
      employment: h.employment,
      own: h.ownRoleHours,
      kpi: h.kpiHours ?? undefined,
      vs: h.vsKpi ?? undefined,
      over: h.vsKpi === null ? undefined : Math.max(0, h.vsKpi), // no deduction below KPI
      cross: h.crossRoleHours,
      total: h.totalHours,
      cancelled: h.cancelledCountedHours,
      pending: h.pendingHours || undefined,
      sessions: h.sessions,
      gmvMc: round2(gmv('mc')),
      gmvPd: round2(gmv('pd')),
      missing: missingOf(h.personId)?.missing ?? 0,
      deduction: missingOf(h.personId)?.deduction ?? 0,
      atRisk: missingOf(h.personId)?.pendingDeduction ?? 0,
    });
  }
  summary.addRow([]);
  for (const note of [
    `Month ${month} (Asia/Bangkok). Sessions count in the month they start. Published sessions count; replaced people get no hours.`,
    'Cancelled sessions: people not on leave earn the hours. People on urgent leave earn them only for sick / accident / family emergency and only if they did not work again later that live day (until 06:00); personal errands, other reasons and normal leave earn none. Sick leave 2+ live days in a row needs a medical certificate for every day. Admin/operation overrides win. See the "Cancelled & leave" sheet.',
    '"Pending hours" are not counted yet: decided when the live day ends, or when the medical certificate arrives (by the 25th of next month).',
    'KPI applies to full-time staff only, on hours in their own position. Hours in the other role (a PD hosting as MC) have KPI 0 and are listed apart.',
    'GMV comes from PD screenshots (before refunds). Use post-refund GMV from the order export for commission.',
    'Guests (retail trainers) are left out. Freelancers are listed per live on the Freelance sheet.',
    `Results close on ${dateCell(live.cutoff)} (the 25th of the next month). Each session still without a result then costs its PD ${FORGOT_RECORD_DEDUCTION} THB (never the MC).` +
      (live.closed ? '' : ` Not closed yet at export time: "Forgot-to-record deduction" stays 0 until then and "At risk" shows what will be charged if results are still missing after ${lastDay}.`),
  ]) {
    summary.addRow([note]).font = { italic: true, color: { argb: 'FF666666' } };
  }

  // ---- Sessions: every line, for checking.
  const detailColumns = [
    { header: 'Date', key: 'date', width: 12 },
    { header: 'Start', key: 'start', width: 8 },
    { header: 'End', key: 'end', width: 8 },
    { header: 'Timeslot', key: 'timeslot', width: 14 },
    { header: 'Hours', key: 'hours', width: 8, numFmt: '0.0' },
    { header: 'Room', key: 'room', width: 9 },
    { header: 'Person', key: 'person', width: 14 },
    { header: 'Position', key: 'position', width: 10 },
    { header: 'Employment', key: 'employment', width: 12 },
    { header: 'Role in session', key: 'role', width: 15 },
    { header: 'With', key: 'with', width: 18 },
    { header: 'Status', key: 'status', width: 11 },
    { header: 'Cancel reason', key: 'reason', width: 20 },
    { header: 'Hours credit', key: 'credit', width: 50 },
    { header: 'Hours earned', key: 'earned', width: 13, numFmt: '0.0' },
    { header: 'Clock in', key: 'clockIn', width: 10 },
    { header: 'Clock out', key: 'clockOut', width: 10 },
    { header: 'Clock note', key: 'clockNote', width: 28 },
    { header: 'GMV (screen)', key: 'gmv', width: 14, numFmt: '#,##0' },
    { header: 'Orders', key: 'orders', width: 9 },
    { header: 'Result', key: 'result', width: 11 },
    { header: 'Forgot-to-record (THB)', key: 'deduction', width: 22, numFmt: '#,##0' },
    { header: 'Deduction status', key: 'deductionStatus', width: 26 },
    { header: 'Session ID', key: 'id', width: 10 },
    // Last, so the columns before it keep their letters.
    { header: 'Location', key: 'location', width: 26 },
  ];
  const detailRow = (l: (typeof lines)[number]) => {
    const c = credit(l.s, l.st);
    return {
      date: dateCell(l.s.start),
      start: timeCell(l.s.start),
      end: timeCell(l.s.end),
      timeslot: timeslot(l.s),
      hours: round2(hoursOf(l.s)),
      room: l.room.code,
      location: locationText(l.s),
      person: l.person.nickname,
      position: l.person.position.toUpperCase(),
      employment: l.person.employment,
      role: l.st.role.toUpperCase(),
      with: l.s.staff.filter((x) => x.personId !== l.st.personId && !x.replaced).map((x) => people.get(x.personId)?.nickname).join(', '),
      status: l.s.status,
      reason: cancelReasonText(l.s),
      credit: creditText(c, l.st.creditNote),
      // A number, so the column sums; "Pending" (ignored by SUM) until the hours are decided.
      earned: c.status === 'credited' ? round2(hoursOf(l.s)) : c.status === 'pending' ? 'Pending' : 0,
      ...clockCells(l.s, clocks.get(`${l.s.id}:${l.st.personId}`), Boolean(l.st.replaced), now),
      // Results stay off lines that earn no commission (replaced people, cancelled sessions).
      gmv: l.result && c.status === 'credited' ? round2(l.result.gmv) : undefined,
      orders: c.status === 'credited' ? l.result?.orders : undefined,
      result: liveOf.get(l.s.id)?.status ?? '',
      // On the PD's line only. Charged once results close; until then it is what is at stake.
      ...(charged(l.s.id, l.st.personId)
        ? { deduction: FORGOT_RECORD_DEDUCTION, deductionStatus: deductionStatus(liveOf.get(l.s.id)!.fined) }
        : {}),
      id: l.s.id,
    };
  };
  const detail = wb.addWorksheet('Sessions');
  header(detail, detailColumns);
  for (const l of sheetLines) detail.addRow(detailRow(l));

  // ---- Freelance: each freelancer's lives with a total, for accounting.
  const fl = wb.addWorksheet('Freelance', { properties: { tabColor: { argb: BLACK } } });
  header(fl, detailColumns);
  const freelancers = [...new Set(lines.filter((l) => l.person.employment === 'freelance').map((l) => l.st.personId))];
  for (const id of freelancers) {
    const mine = lines.filter((l) => l.st.personId === id);
    for (const l of mine) fl.addRow(detailRow(l));
    const total = fl.addRow({
      date: `Total ${people.get(id)!.nickname}`,
      hours: round2(mine.reduce((a, l) => a + hoursOf(l.s), 0)),
      earned: round2(mine.reduce((a, l) => a + hoursOf(l.s), 0)),
      room: `${mine.length} lives`,
      gmv: round2(mine.reduce((a, l) => a + (l.result?.gmv ?? 0), 0)),
    });
    total.font = { bold: true };
    total.border = { top: { style: 'thin' } };
    fl.addRow([]);
  }
  if (freelancers.length === 0) fl.addRow({ date: 'No freelance lives this month' });

  // ---- Missing results: sessions over without a result (fined once results close).
  const miss = wb.addWorksheet('Missing results');
  header(miss, [
    { header: 'Date', key: 'date', width: 12 },
    { header: 'Start', key: 'start', width: 8 },
    { header: 'End', key: 'end', width: 8 },
    { header: 'Room', key: 'room', width: 9 },
    { header: 'MC', key: 'mc', width: 16 },
    { header: 'PD', key: 'pd', width: 16 },
    { header: 'Status', key: 'status', width: 10 },
    { header: 'PD charged', key: 'fined', width: 18 },
    { header: 'Deduction (THB)', key: 'deduction', width: 16, numFmt: '#,##0' },
    { header: 'Deduction status', key: 'deductionStatus', width: 26 },
    { header: 'Session ID', key: 'id', width: 10 },
  ]);
  const missing = live.sessions.filter((x) => x.status === 'missing' || x.status === 'late');
  for (const x of missing) {
    miss.addRow({
      date: dateCell(x.start), start: timeCell(x.start), end: timeCell(x.end), room: x.roomCode,
      mc: x.mc.join(', '), pd: x.pd.join(', '), status: x.status,
      fined: x.responsible.map((id) => people.get(id)?.nickname).join(', '),
      deduction: FORGOT_RECORD_DEDUCTION * x.responsible.length,
      deductionStatus: x.responsible.length ? deductionStatus(x.fined) : 'No PD: nobody charged',
      id: x.id,
    });
  }
  if (missing.length === 0) miss.addRow({ date: 'Every session has a result' });

  // ---- Cancelled & leave: every person on every cancelled session, and why they did or did not earn hours.
  const cx = wb.addWorksheet('Cancelled & leave');
  header(cx, [
    { header: 'Date', key: 'date', width: 12 },
    { header: 'Start', key: 'start', width: 8 },
    { header: 'End', key: 'end', width: 8 },
    { header: 'Timeslot', key: 'timeslot', width: 14 },
    { header: 'Hours', key: 'hours', width: 8, numFmt: '0.0' },
    { header: 'Room', key: 'room', width: 9 },
    { header: 'Person', key: 'person', width: 14 },
    { header: 'Role in session', key: 'role', width: 15 },
    { header: 'Cancel reason', key: 'reason', width: 26 },
    { header: 'Leave', key: 'leave', width: 22 },
    { header: 'Hours earned', key: 'earned', width: 14 },
    { header: 'Why', key: 'why', width: 60 },
    { header: 'Session ID', key: 'id', width: 10 },
  ]);
  const leaveInfo = await leaveLabels(db, from, to);
  let cancelledRows = 0;
  for (const s of sessions.filter((x) => x.status === 'cancelled')) {
    for (const st of s.staff) {
      const person = people.get(st.personId);
      if (!person || person.employment === 'guest') continue;
      const c = credit(s, st);
      cx.addRow({
        date: dateCell(s.start), start: timeCell(s.start), end: timeCell(s.end), timeslot: timeslot(s), hours: round2(hoursOf(s)),
        room: rooms.get(s.roomId)?.code, person: person.nickname, role: st.role.toUpperCase(),
        reason: cancelReasonText(s),
        leave: c.leaveId ? leaveInfo.get(c.leaveId) ?? '' : '',
        earned: c.status === 'credited' ? 'Yes' : c.status === 'pending' ? 'Pending' : 'No',
        why: creditText(c, st.creditNote),
        id: s.id,
      });
      cancelledRows += 1;
    }
  }
  if (cancelledRows === 0) cx.addRow({ date: 'No cancelled sessions this month' });

  // ---- Urgent leave: how often each person took it, by reason.
  const ul = wb.addWorksheet('Urgent leave');
  header(ul, [
    { header: 'Nickname', key: 'nickname', width: 14 },
    { header: 'Position', key: 'position', width: 10 },
    { header: 'Urgent leave', key: 'total', width: 13 },
    ...LEAVE_REASONS.map((r) => ({ header: REASON_LABEL[r], key: r, width: 16 })),
  ]);
  const { rows: urgentRows } = await db.query(
    `SELECT person_id::int, COALESCE(reason_code, 'other') AS reason, count(*)::int AS n
       FROM leave_requests
      WHERE kind = 'urgent' AND status IN ('pending', 'approved') AND lower(period) >= $1 AND lower(period) < $2
      GROUP BY 1, 2`,
    [from, to],
  );
  const byPerson = new Map<number, Record<string, number>>();
  for (const r of urgentRows) byPerson.set(r.person_id, { ...(byPerson.get(r.person_id) ?? {}), [r.reason]: r.n });
  for (const [id, counts] of [...byPerson].sort((a, b) => (people.get(a[0])?.nickname ?? '').localeCompare(people.get(b[0])?.nickname ?? ''))) {
    const p = people.get(id);
    if (!p || p.employment === 'guest') continue;
    ul.addRow({ nickname: p.nickname, position: p.position.toUpperCase(), total: Object.values(counts).reduce((a, n) => a + n, 0), ...counts });
  }
  if (byPerson.size === 0) ul.addRow({ nickname: 'No urgent leave this month' });

  // ---- Live performance of the month, day by day: GMV recorded per room, and per person on each
  // room's lives that day. Only published sessions of this month; blank GMV = nothing recorded yet.
  const roomOrder = [...rooms.keys()];
  const livesOfMonth = sessions
    .filter((s) => s.status === 'published')
    .sort((a, b) => dateCell(a.start).localeCompare(dateCell(b.start)) || roomOrder.indexOf(a.roomId) - roomOrder.indexOf(b.roomId) || a.start.getTime() - b.start.getTime());
  const addGmv = (acc: number | null, s: { id: number }) => {
    const r = results.get(s.id);
    return r ? (acc ?? 0) + r.gmv : acc;
  };

  const byRoomDay = new Map<string, { date: string; room: string; lives: number; gmv: number | null }>();
  for (const s of livesOfMonth) {
    const key = `${dateCell(s.start)}|${s.roomId}`;
    const row = byRoomDay.get(key) ?? { date: dateCell(s.start), room: rooms.get(s.roomId)?.code ?? `#${s.roomId}`, lives: 0, gmv: null };
    row.lives += 1;
    row.gmv = addGmv(row.gmv, s);
    byRoomDay.set(key, row);
  }
  const pr = wb.addWorksheet('Live performance by room', { properties: { tabColor: { argb: RED } } });
  header(pr, [
    { header: 'Date', key: 'date', width: 12 },
    { header: 'Room', key: 'room', width: 10 },
    { header: 'Record GMV', key: 'gmv', width: 14, numFmt: '#,##0' },
    { header: 'Lives', key: 'lives', width: 8 },
  ]);
  for (const r of byRoomDay.values()) pr.addRow({ ...r, gmv: r.gmv === null ? null : round2(r.gmv) });
  if (byRoomDay.size === 0) pr.addRow({ date: 'No lives this month' });

  const byStaffDay = new Map<string, { date: string; room: string; staff: string; position: string; lives: number; gmv: number | null }>();
  for (const s of livesOfMonth) {
    const staff = s.staff
      .filter((st) => !st.replaced)
      .sort((a, b) => a.role.localeCompare(b.role) || (people.get(a.personId)?.nickname ?? '').localeCompare(people.get(b.personId)?.nickname ?? ''));
    for (const st of staff) {
      const key = `${dateCell(s.start)}|${s.roomId}|${st.personId}|${st.role}`;
      const row = byStaffDay.get(key) ?? {
        date: dateCell(s.start), room: rooms.get(s.roomId)?.code ?? `#${s.roomId}`,
        staff: people.get(st.personId)?.nickname ?? `#${st.personId}`, position: st.role, lives: 0, gmv: null,
      };
      row.lives += 1;
      row.gmv = addGmv(row.gmv, s);
      byStaffDay.set(key, row);
    }
  }
  const ps = wb.addWorksheet('Live performance by staff', { properties: { tabColor: { argb: RED } } });
  header(ps, [
    { header: 'Date', key: 'date', width: 12 },
    { header: 'Room', key: 'room', width: 10 },
    { header: 'Staff', key: 'staff', width: 16 },
    { header: 'Position', key: 'position', width: 10 },
    { header: 'Record GMV', key: 'gmv', width: 14, numFmt: '#,##0' },
    { header: 'Lives', key: 'lives', width: 8 },
  ]);
  for (const r of byStaffDay.values()) ps.addRow({ ...r, gmv: r.gmv === null ? null : round2(r.gmv) });
  if (byStaffDay.size === 0) ps.addRow({ date: 'No lives this month' });

  // ---- Session changes: every change to this month's published lives, who made it and when.
  const ch = wb.addWorksheet('Session changes');
  header(ch, [
    { header: 'Changed at', key: 'at', width: 17 },
    { header: 'Changed by', key: 'by', width: 14 },
    { header: 'Action', key: 'action', width: 12 },
    { header: 'Live date', key: 'date', width: 12 },
    { header: 'Timeslot', key: 'timeslot', width: 14 },
    { header: 'Room', key: 'room', width: 14 },
    { header: 'What changed', key: 'field', width: 16 },
    { header: 'Before', key: 'before', width: 40 },
    { header: 'After', key: 'after', width: 40 },
    { header: 'Session ID', key: 'id', width: 10 },
  ]);
  const log = await sessionLog(db, month, 'session');
  for (const e of log) {
    const start = e.start ? new Date(e.start) : null;
    const end = e.end ? new Date(e.end) : null;
    for (const c of e.changes) {
      ch.addRow({
        at: `${dateCell(new Date(e.at))} ${timeCell(new Date(e.at))}`,
        by: e.actor ?? '',
        action: e.action,
        date: start ? dateCell(start) : '',
        timeslot: start && end && e.action !== 'publish' ? timeslot({ start, end }) : '',
        room: e.room ?? '',
        field: c.person ? `${c.field}: ${c.person}` : c.field,
        before: c.before ?? '',
        after: c.after ?? '',
        id: e.sessionId ?? '',
      });
    }
  }
  if (log.length === 0) ch.addRow({ at: 'No changes logged for this month' });

  return wb;
}

interface Clock {
  in: Date;
  out: Date | null;
  status: 'ok' | 'pending' | 'approved' | 'rejected';
  offsiteReason: string | null;
  adjustedHours: number | null;
  corrected: boolean;
}

/** Each person's clock record per session, keyed "sessionId:personId". */
async function clockBySession(db: Db, sessionIds: number[]): Promise<Map<string, Clock>> {
  const { rows } = await db.query(
    `SELECT session_id::int, person_id::int, clock_in_at, clock_out_at, status, offsite_reason, adjusted_hours, correction_id
       FROM attendance WHERE session_id = ANY($1)`,
    [sessionIds],
  );
  return new Map(
    rows.map((r) => [
      `${r.session_id}:${r.person_id}`,
      {
        in: new Date(r.clock_in_at),
        out: r.clock_out_at ? new Date(r.clock_out_at) : null,
        status: r.status,
        offsiteReason: r.offsite_reason,
        adjustedHours: r.adjusted_hours === null ? null : Number(r.adjusted_hours),
        corrected: r.correction_id !== null,
      },
    ]),
  );
}

/** Actual clock-in/out times (date added when not the session's date) and what is unusual about them. */
function clockCells(s: { start: Date; end: Date; status: string }, c: Clock | undefined, replaced: boolean, now: Date) {
  const at = (d: Date) => (dateCell(d) === dateCell(s.start) ? timeCell(d) : `${dateCell(d)} ${timeCell(d)}`);
  if (!c) {
    const missed = s.status === 'published' && !replaced && s.end < now;
    return { clockNote: missed ? 'No clock-in' : undefined };
  }
  const notes: string[] = [];
  if (c.offsiteReason) {
    const st = c.status === 'pending' ? 'waiting for admin' : c.status === 'rejected' ? 'rejected' : 'approved';
    notes.push(`Off-site (${st}): ${c.offsiteReason}`);
  }
  if (!c.out) notes.push(s.end < now ? 'Forgot to clock out' : 'Still clocked in');
  if (c.corrected) notes.push('Time corrected');
  if (c.adjustedHours !== null) notes.push(`Hours set by admin: ${c.adjustedHours}`);
  return { clockIn: at(c.in), clockOut: c.out ? at(c.out) : undefined, clockNote: notes.join('; ') || undefined };
}

/** "Studio", or "Off-site: <place>" for a session set somewhere else. */
function locationText(s: { location: string; offsite: { name: string } | null }): string {
  if (s.location === 'offsite') return `Off-site: ${s.offsite?.name || '-'}`;
  return s.location === 'home' ? 'Home' : 'Studio';
}

const REASON_LABEL: Record<string, string> = {
  sick: 'Sick',
  accident: 'Accident',
  family: 'Family emergency',
  errand: 'Personal errand',
  other: 'Other',
};

const CANCEL_LABEL: Record<string, string> = {
  leave_no_cover: 'On leave, no cover',
  force_majeure: 'Force majeure',
  meeting: 'Team meeting',
  brand: 'Brand / platform cancelled',
  other: 'Other',
};

function cancelReasonText(s: { status: string; cancelReason: string | null; cancelReasonCode: string | null }): string {
  if (s.status !== 'cancelled') return '';
  const label = s.cancelReasonCode ? CANCEL_LABEL[s.cancelReasonCode] : '';
  const text = s.cancelReason && s.cancelReason !== s.cancelReasonCode ? s.cancelReason : '';
  return [label, text].filter(Boolean).join(': ');
}

function creditText(c: Credit, note?: string | null): string {
  const day = (d?: Date) => (d ? dateCell(d) : '');
  switch (c.code) {
    case 'published': return 'Went live';
    case 'replaced': return 'Replaced: the replacement earns the hours';
    case 'override_yes': return `Given by admin/operation: ${note ?? ''}`;
    case 'override_no': return `Removed by admin/operation: ${note ?? ''}`;
    case 'cancelled_counted': return 'Not on leave: earns the hours';
    case 'cancelled_not_counted': return 'Cancelled without hours';
    case 'leave_normal': return 'On normal leave: no hours';
    case 'leave_reason_no_hours': return 'Urgent leave for a personal errand / other reason: no hours';
    case 'returned': return 'Worked again later that live day: no hours';
    case 'pending_day': return `Decided when the live day ends (${bkk(c.decidesAt!).toISOString().slice(0, 16).replace('T', ' ')})`;
    case 'pending_cert': return `Sick ${c.sickRun?.length} days in a row: needs a medical certificate by ${day(new Date(c.certDeadline!.getTime() - 1))}`;
    case 'no_cert': return `Sick ${c.sickRun?.length} days in a row, no medical certificate by the deadline: no hours`;
    case 'leave_ok': return 'Urgent leave (sick / accident / family), did not work again that day: earns the hours';
  }
}

async function leaveLabels(db: Db, from: Date, to: Date): Promise<Map<number, string>> {
  const { rows } = await db.query(
    `SELECT id::int, kind, reason_code, reason FROM leave_requests WHERE period && tstzrange($1, $2)`,
    [new Date(from.getTime() - 45 * 86_400_000), new Date(to.getTime() + 45 * 86_400_000)],
  );
  return new Map(
    rows.map((r) => [
      r.id,
      r.kind === 'urgent' ? `Urgent: ${REASON_LABEL[r.reason_code ?? 'other']}${r.reason ? ` (${r.reason})` : ''}` : 'Normal leave',
    ]),
  );
}
