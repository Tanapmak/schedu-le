import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { migrationsDir, seedDir } from '../src/paths.js';
import { migrate, runSqlDir } from '../src/sqlFiles.js';

// Needs a throwaway Postgres: this test drops and recreates the public schema.
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('session change log', () => {
  let pool: pg.Pool;
  let server: Server;
  let base: string;
  let rooms: Record<string, number>;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, max: 5 });
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
    const client = await pool.connect();
    await migrate(client, migrationsDir);
    client.release();
    server = createApp(pool).listen(0);
    base = `http://localhost:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server.close();
    await pool.end();
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE session_staff, sessions, leave_requests, holidays, people RESTART IDENTITY CASCADE');
    await runSqlDir(pool, seedDir);
    await pool.query(`INSERT INTO people (nickname, position, email, app_role) VALUES
      ('MC A', 'mc', 'mc.a@example.com', 'mc'), ('MC B', 'mc', NULL, 'mc'), ('PD A', 'pd', NULL, 'pd'), ('PD B', 'pd', NULL, 'pd'),
      ('Boss', 'operation', 'Boss@Example.com', 'admin')`);
    const { rows } = await pool.query('SELECT id::int, code FROM rooms');
    rooms = Object.fromEntries(rows.map((r) => [r.code, r.id]));
  });

  const call = async (method: string, path: string, body?: unknown, as?: string) => {
    const res = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', ...(as ? { 'x-dev-user': as } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };

  const draft = (room: string, from: string, to: string, mc = 1, pd = 3) => ({
    roomId: rooms[room],
    start: `${from}:00+07:00`,
    end: `${to}:00+07:00`,
    staff: [
      { personId: mc, role: 'mc' },
      { personId: pd, role: 'pd' },
    ],
  });
  const room = () => Object.keys(rooms)[0];

  it('logs edits, cancels, swaps and publishes of live sessions, not draft work', async () => {
    const r = room();
    const a = (await call('POST', '/api/sessions', draft(r, '2026-11-03T10:00', '2026-11-03T12:00'))).body.id;
    // Draft edits are not logged.
    await call('PUT', `/api/sessions/${a}`, draft(r, '2026-11-03T10:00', '2026-11-03T13:00'));
    expect((await call('GET', '/api/session-log?month=2026-11')).body).toEqual([]);

    await call('POST', '/api/publish', { from: '2026-11-01T00:00:00+07:00', to: '2026-12-01T00:00:00+07:00' });
    const edit = await call('PUT', `/api/sessions/${a}`, { ...draft(r, '2026-11-03T11:00', '2026-11-03T13:00', 2, 3), confirm: true });
    expect(edit.status).toBe(200);
    // Saving with nothing changed adds no row.
    await call('PUT', `/api/sessions/${a}`, { ...draft(r, '2026-11-03T11:00', '2026-11-03T13:00', 2, 3), confirm: true });

    let log = (await call('GET', '/api/session-log?month=2026-11')).body;
    expect(log.map((e: { action: string }) => e.action)).toEqual(['edit', 'publish']);
    expect(log[0]).toMatchObject({ actor: 'Boss', sessionId: a });
    expect(log[0].changes).toEqual([
      { field: 'time', before: '03/11 10:00-13:00', after: '03/11 11:00-13:00' },
      { field: 'mc', before: 'MC A', after: 'MC B' },
    ]);
    expect(log[1].changes[0]).toMatchObject({ field: 'published', after: expect.stringMatching(/^1 /) });

    expect((await call('POST', `/api/sessions/${a}/cancel`, { reason: 'ไฟดับ' })).status).toBe(200);
    log = (await call('GET', '/api/session-log?month=2026-11')).body;
    expect(log[0].action).toBe('cancel');
    expect(log[0].changes).toEqual(
      expect.arrayContaining([
        { field: 'status', before: 'published', after: 'cancelled' },
        { field: 'cancelReason', before: null, after: 'other: ไฟดับ' },
      ]),
    );
    // Filtering by the month of the change (today), not of the live, finds nothing in November.
    expect((await call('GET', '/api/session-log?month=2026-11&by=change')).body).toEqual([]);
    expect((await call('GET', '/api/session-log?month=2026-11', undefined, 'mc.a@example.com')).status).toBe(403);
  });

  it('logs merges and adds a Session changes sheet to the payroll Excel', async () => {
    const r = room();
    const a = (await call('POST', '/api/sessions', draft(r, '2026-11-04T10:00', '2026-11-04T12:00'))).body.id;
    const b = (await call('POST', '/api/sessions', draft(r, '2026-11-04T12:00', '2026-11-04T14:00'))).body.id;
    await call('POST', '/api/publish', { from: '2026-11-01T00:00:00+07:00', to: '2026-12-01T00:00:00+07:00' });
    expect((await call('POST', `/api/sessions/${a}/merge`, { withId: b })).body.ok).toBe(true);
    const log = (await call('GET', '/api/session-log?month=2026-11')).body;
    const merged = log.filter((e: { action: string }) => e.action === 'merge');
    expect(merged.find((e: { sessionId: number }) => e.sessionId === a).changes).toEqual([
      { field: 'time', before: '04/11 10:00-12:00', after: '04/11 10:00-14:00' },
    ]);
    expect(merged.find((e: { sessionId: number }) => e.sessionId === b).changes[0]).toMatchObject({ field: 'deleted', after: null });

    const res = await fetch(`${base}/api/export/payroll?month=2026-11`);
    const ExcelJS = (await import('exceljs')).default;
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(await res.arrayBuffer());
    const ws = wb.getWorksheet('Session changes')!;
    const fields = ws.getColumn('G').values.slice(2);
    expect(fields).toEqual(expect.arrayContaining(['time', 'deleted', 'published']));
  });

  it('shows who covered a person on leave, on the leave and in the change log', async () => {
    const r = room();
    const a = (await call('POST', '/api/sessions', draft(r, '2026-11-10T10:00', '2026-11-10T12:00'))).body.id;
    await call('POST', '/api/publish', { from: '2026-11-01T00:00:00+07:00', to: '2026-12-01T00:00:00+07:00' });
    const leave = await call('POST', '/api/leave', { start: '2026-11-10T00:00:00+07:00', end: '2026-11-11T00:00:00+07:00', confirm: true }, 'mc.a@example.com');
    expect(leave.status).toBe(201);
    await call('POST', `/api/leave/${leave.body.id}/decision`, { decision: 'approve', confirm: true });
    expect((await call('GET', `/api/leave/${leave.body.id}/covers`)).body).toEqual([]);

    // The admin puts MC B in place of MC A.
    expect((await call('PUT', `/api/sessions/${a}`, { ...draft(r, '2026-11-10T10:00', '2026-11-10T12:00', 2, 3), confirm: true })).status).toBe(200);
    const covers = (await call('GET', `/api/leave/${leave.body.id}/covers`)).body;
    expect(covers).toEqual([expect.objectContaining({ sessionId: a, role: 'mc', coveredBy: ['MC B'], status: 'published', actor: 'Boss' })]);
    expect((await call('GET', `/api/leave/${leave.body.id}/covers`, undefined, 'mc.a@example.com')).status).toBe(403);

    const log = (await call('GET', '/api/session-log?month=2026-11')).body;
    expect(log[0].changes[0]).toEqual({ field: 'leaveCover', person: 'MC A', before: 'MC A', after: 'MC B' });
  });
});
