import { useEffect, useState } from 'react';
import { api, type LogChange, type LogEntry } from './api';
import { hasString, t, type Lang, type StringKey } from './i18n';
import { thisMonth } from './Hours';
import { cancelKey } from './LeaveExtras';

const bkk = (iso: string) => new Date(new Date(iso).getTime() + 7 * 3_600_000).toISOString();
const stamp = (iso: string) => {
  const d = bkk(iso);
  return `${d.slice(8, 10)}/${d.slice(5, 7)} ${d.slice(11, 16)}`;
};
const slot = (e: LogEntry) => {
  if (!e.start || !e.end) return '';
  if (e.action === 'publish') return '';
  return `${stamp(e.start)}-${bkk(e.end).slice(11, 16)}`;
};

// Status words come from the server as codes; show them in the reader's language.
const statusKeys: Record<string, StringKey> = { draft: 'draft', published: 'published', cancelled: 'cancelled' };

/** Admin / operation page: who changed which published live, when, and how. */
export function ChangeLogPage({ lang }: { lang: Lang }) {
  const [month, setMonth] = useState(thisMonth());
  const [by, setBy] = useState<'session' | 'change'>('session');
  const [rows, setRows] = useState<LogEntry[]>();
  const [failed, setFailed] = useState(false);
  const [q, setQ] = useState('');

  useEffect(() => {
    setRows(undefined);
    setFailed(false);
    api.sessionLog(month, by).then(setRows, () => setFailed(true));
  }, [month, by]);

  const value = (c: LogChange, v: string | null) => {
    if (v === null || v === '') return '-';
    if (c.field === 'status' && statusKeys[v]) return t(lang, statusKeys[v]);
    if (c.field === 'cancelReason') {
      const [code, ...rest] = v.split(': ');
      const key = cancelKey[code as keyof typeof cancelKey];
      if (key) return [t(lang, key), rest.join(': ')].filter(Boolean).join(': ');
    }
    return v;
  };
  const label = (key: string) => (hasString(key) ? t(lang, key) : key);

  const needle = q.trim().toLowerCase();
  const shown = (rows ?? []).filter(
    (e) =>
      !needle ||
      [e.actor, e.room, ...e.changes.flatMap((c) => [c.person, c.before, c.after])].some((x) => x?.toLowerCase().includes(needle)),
  );

  return (
    <div className="page fill">
      <div className="page-head">
        <h1>{t(lang, 'changeLogNav')}</h1>
        <div className="inline-form">
          <label className="inline">
            {t(lang, 'month')}
            <input type="month" value={month} onChange={(e) => e.target.value && setMonth(e.target.value)} />
          </label>
          <div className="segmented">
            <button className={by === 'session' ? 'active' : ''} onClick={() => setBy('session')}>
              {t(lang, 'logBySession')}
            </button>
            <button className={by === 'change' ? 'active' : ''} onClick={() => setBy('change')}>
              {t(lang, 'logByChange')}
            </button>
          </div>
          <input placeholder={t(lang, 'logSearch')} value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
      </div>
      <p className="hint">{t(lang, 'changeLogHint')}</p>
      {failed && <p className="error">{t(lang, 'loadFailed')}</p>}
      {!rows && !failed && <p className="muted">{t(lang, 'loading')}</p>}
      {rows && shown.length === 0 && <p className="muted">{t(lang, 'logNone')}</p>}
      {shown.length > 0 && (
        <section className="grow">
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr>
                  <th>{t(lang, 'logChangedAt')}</th>
                  <th>{t(lang, 'logBy')}</th>
                  <th>{t(lang, 'logLive')}</th>
                  <th>{t(lang, 'logWhat')}</th>
                  <th>{t(lang, 'logBefore')}</th>
                  <th>{t(lang, 'logAfter')}</th>
                </tr>
              </thead>
              <tbody>
                {shown.flatMap((e) =>
                  e.changes.map((c, i) => (
                    <tr key={`${e.id}-${i}`}>
                      {i === 0 && (
                        <>
                          <td rowSpan={e.changes.length}>{stamp(e.at)}</td>
                          <td rowSpan={e.changes.length}>{e.actor ?? t(lang, 'logSystem')}</td>
                          <td rowSpan={e.changes.length}>
                            <strong>{label(`act_${e.action}`)}</strong>
                            <br />
                            <span className="muted">
                              {[e.room, slot(e)].filter(Boolean).join(' · ')}
                            </span>
                          </td>
                        </>
                      )}
                      <td>
                        {label(`fld_${c.field}`)}
                        {c.person ? `: ${c.person}` : ''}
                      </td>
                      <td className="muted">{value(c, c.before)}</td>
                      <td>{value(c, c.after)}</td>
                    </tr>
                  )),
                )}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
