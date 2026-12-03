import React, { useCallback, useEffect, useState } from 'react';
import { useAuth } from '@clerk/react';
import { useApi, useMe } from '../utils/api';
import { useLiveEvent } from '../utils/live';
import { parseWhen, describeWhen } from '../utils/when';
import { dialog } from '../utils/dialog';
import { LogOn, shell, button, statusBar } from './TeamFiles';
import { IconLabel } from '../components/RetroIcon';
import AddFileButton from '../components/AddFileButton';
import { FileRef } from '../components/FilePicker';
import { uploadFiles } from '../utils/upload';
import { useWindowManager } from '../wm/manager';
import { showVerses } from './OpenVerses';
import { openMusic } from './Studio';

// Grants, residencies, open calls, gigs and jobs posted for the team. Post the link and the deadline; everyone
// hears about it; each person marks where they are with it; reminders go out a week and a day before.
// Most Wanted: asks from inside the team (a shoot, a mix check, a reel). One person claims it, hands in a file, the
// poster accepts it, and it counts on their track record. What they get back is plain text: nothing goes to the Ledger.
interface Opp {
  id: string;
  title: string;
  org: string;
  kind: string;
  amount: string;
  notes: string;
  link: string;
  deadline: string | null;
  fields: string[];
  people: Record<string, Status>;
  mine: Status | null;
  by: string;
  created: string;
  wanted?: boolean;
  claimedBy?: string | null;
  handIn?: FileRef | null;
  handInNote?: string;
  doneAt?: string | null;
}
type Status = 'interested' | 'applying' | 'applied' | 'no';
const STATUS: [Status, string][] = [
  ['interested', 'Interested'],
  ['applying', 'Applying'],
  ['applied', 'Applied'],
  ['no', 'Not for me'],
];
const today = () => new Date().toLocaleDateString('en-CA');
const daysLeft = (d: string) => Math.round((Date.parse(d) - Date.parse(today())) / 864e5);
const dueText = (d: string | null) => {
  if (!d) return 'Rolling / no deadline';
  const n = daysLeft(d);
  const date = new Date(`${d}T12:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  return n < 0 ? `Closed ${date}` : n === 0 ? `Due today (${date})` : n === 1 ? `Due tomorrow (${date})` : `Due in ${n} days (${date})`;
};

const Opportunities: React.FC = () => {
  const { isLoaded, isSignedIn } = useAuth();
  if (!isLoaded) return <div style={{ ...shell, padding: 16 }}>Connecting...</div>;
  if (!isSignedIn) return <LogOn name="Opportunities" />;
  return <Board />;
};

const Board: React.FC = () => {
  const api = useApi();
  const { me } = useMe();
  const [data, setData] = useState<{ items: Opp[]; fields: string[]; kinds: string[]; record: Record<string, number> } | null>(null);
  const [view, setView] = useState<'wanted' | 'leads'>('wanted');
  const { openWindow } = useWindowManager();
  const [field, setField] = useState('');
  const [showPast, setShowPast] = useState(false);
  const [adding, setAdding] = useState(false);
  const [msg, setMsg] = useState('');
  const load = useCallback(() => api('/api/opportunities').then(setData, (e) => setMsg(e.message)), [api]);
  useEffect(() => {
    load();
  }, [load]);
  useLiveEvent('opportunities', load);
  if (!data) return <div style={{ ...shell, padding: 16 }}>{msg || 'Loading...'}</div>;

  const patch = (o: Opp, body: object) =>
    api(`/api/opportunities/${o.id}`, { method: 'PATCH', body: JSON.stringify(body) }).then(load, (e) => setMsg(e.message));
  const copyPortfolio = () => {
    const url = `${location.origin}/portfolio`;
    navigator.clipboard?.writeText(url).then(
      () => setMsg(`Copied ${url}: paste it where the application asks for work samples.`),
      () => setMsg(url),
    );
  };
  const items = data.items
    .filter((o) => !o.wanted)
    .filter((o) => !field || o.fields.includes(field) || o.fields.includes('Any') || !o.fields.length)
    .filter((o) => showPast || !o.deadline || daysLeft(o.deadline) >= 0)
    .sort((a, b) => (a.deadline || '9999').localeCompare(b.deadline || '9999'));
  const open = data.items.filter((o) => !o.wanted && (!o.deadline || daysLeft(o.deadline) >= 0)).length;
  const wantedOpen = data.items.filter((o) => o.wanted && !o.doneAt).length;
  const tabs = (
    <div style={{ display: 'flex', gap: 4, padding: '4px 4px 0' }}>
      {(
        [
          ['wanted', `Most Wanted (${wantedOpen})`, 'Asks from the team: claim one, hand it in, build your record'],
          ...(me?.admin ? ([['leads', `Grants, calls & gigs (${open})`, 'Opportunities from outside (admins)']] as const) : []),
        ] as const
      ).map(([k, label, tip]) => (
        <button
          key={k}
          title={tip}
          style={{ ...button, ...(view === k ? { border: '2px inset #fff', fontWeight: 700 } : {}) }}
          onClick={() => setView(k)}
        >
          {label}
        </button>
      ))}
      <button
        style={button}
        title="Songs with an open verse: hop on, send a take, the poster picks one (opens in Projects)"
        onClick={() => {
          showVerses();
          openMusic(openWindow);
        }}
      >
        Open verses ›
      </button>
    </div>
  );
  if (view === 'wanted')
    return (
      <div style={shell}>
        {tabs}
        <Wanted items={data.items.filter((o) => o.wanted)} fields={data.fields} record={data.record || {}} reload={load} />
      </div>
    );

  return (
    <div style={shell}>
      {tabs}
      <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', padding: 4 }}>
        <button style={{ ...button, fontWeight: 700 }} onClick={() => setAdding(true)}>
          <IconLabel icon="plus">Post an opportunity...</IconLabel>
        </button>
        <select style={field_} value={field} onChange={(e) => setField(e.target.value)} title="Show only what fits">
          <option value="">All fields</option>
          {data.fields
            .filter((f) => f !== 'Any')
            .map((f) => (
              <option key={f}>{f}</option>
            ))}
        </select>
        <label style={{ display: 'flex', gap: 3, alignItems: 'center' }}>
          <input type="checkbox" checked={showPast} onChange={(e) => setShowPast(e.target.checked)} />
          Show past
        </label>
        <span style={{ flex: 1 }} />
        {me?.admin && (
          <button
            style={button}
            title="Adds the main Minnesota arts funders (once each) with an application checklist"
            onClick={() =>
              api('/api/opportunities?starter', { method: 'POST' }).then(
                (r: { added: number }) => (
                  setMsg(r.added ? `Added ${r.added} Minnesota funders.` : 'The Minnesota funders are already here.'),
                  load()
                ),
                (e) => setMsg(e.message),
              )
            }
          >
            Add Minnesota funders
          </button>
        )}
        <button style={button} onClick={copyPortfolio} title="Your portfolio page, for 'work samples' fields">
          Copy portfolio link
        </button>
      </div>
      <div style={{ flex: 1, overflow: 'auto', background: '#fff', border: '2px inset #808080', margin: '0 4px' }}>
        {!items.length && (
          <div style={{ padding: 16, color: '#555' }}>
            Nothing here yet. Found a grant, a residency, an open call or a gig? <b>Post an opportunity</b>: paste the link and the
            deadline, and the whole team hears about it.
          </div>
        )}
        {items.map((o) => {
          const who = Object.entries(o.people).filter(([, s]) => s === 'applying' || s === 'applied');
          const soon = o.deadline && daysLeft(o.deadline) >= 0 && daysLeft(o.deadline) <= 7;
          const past = o.deadline && daysLeft(o.deadline) < 0;
          const canEdit = !!me && (o.by === me.username || me.admin);
          return (
            <div key={o.id} style={{ padding: '8px 10px', borderBottom: '1px solid #ddd', opacity: past || o.mine === 'no' ? 0.55 : 1 }}>
              <div style={{ display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' }}>
                <span style={{ background: '#000', color: '#fff', padding: '0 5px', fontSize: 10 }}>{o.kind}</span>
                <b style={{ fontSize: 13 }}>{o.title}</b>
                {o.org && <span style={{ color: '#444' }}>{o.org}</span>}
                {o.amount && <span style={{ color: '#006000', fontWeight: 700 }}>{o.amount}</span>}
                <span style={{ flex: 1 }} />
                <span style={{ color: soon ? '#a00000' : '#444', fontWeight: soon ? 700 : 400 }}>{dueText(o.deadline)}</span>
              </div>
              {o.fields.length > 0 && <div style={{ color: '#666', fontSize: 10, marginTop: 2 }}>For: {o.fields.join(', ')}</div>}
              {o.notes && <div style={{ whiteSpace: 'pre-wrap', margin: '6px 0', lineHeight: 1.4 }}>{o.notes}</div>}
              <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', marginTop: 4 }}>
                {o.link && (
                  <a
                    href={o.link}
                    target="_blank"
                    rel="noopener noreferrer"
                    style={{ ...button, textDecoration: 'none', color: '#000', fontWeight: 700 }}
                  >
                    <IconLabel icon="external">Open & apply</IconLabel>
                  </a>
                )}
                {STATUS.map(([s, label]) => (
                  <button
                    key={s}
                    style={{ ...button, ...(o.mine === s ? { background: '#000', color: '#fff' } : {}) }}
                    onClick={() => patch(o, { status: o.mine === s ? null : s })}
                    title={s === 'interested' || s === 'applying' ? "You'll be reminded a week and a day before the deadline" : undefined}
                  >
                    {label}
                  </button>
                ))}
                <span style={{ color: '#444' }}>
                  {who.length ? `${who.map(([u, s]) => `${u}${s === 'applied' ? ' ✓' : ''}`).join(', ')} going for it` : ''}
                </span>
                <span style={{ flex: 1 }} />
                <span style={{ color: '#888', fontSize: 10 }}>posted by {o.by}</span>
                {canEdit && (
                  <button
                    style={button}
                    onClick={async () =>
                      (await dialog.confirm(`Take down "${o.title}"?`, { icon: 'warning' })) &&
                      api(`/api/opportunities/${o.id}`, { method: 'DELETE' }).then(load, (e) => setMsg(e.message))
                    }
                  >
                    Take down
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
      <div style={statusBar}>{msg || `${open} open opportunit${open === 1 ? 'y' : 'ies'}`}</div>
      {adding && (
        <PostForm
          fields={data.fields}
          kinds={data.kinds}
          onDone={(text) => {
            setAdding(false);
            if (text) setMsg(text);
            load();
          }}
        />
      )}
    </div>
  );
};

const PostForm: React.FC<{ fields: string[]; kinds: string[]; onDone: (msg?: string) => void }> = ({ fields, kinds, onDone }) => {
  const api = useApi();
  const [v, setV] = useState({ link: '', title: '', org: '', kind: 'Grant', when: '', amount: '', notes: '' });
  const [picked, setPicked] = useState<string[]>([]);
  const [err, setErr] = useState('');
  const parsed = parseWhen(v.when);
  const set = (k: keyof typeof v) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) =>
    setV({ ...v, [k]: e.target.value });
  const post = async () => {
    if (v.when.trim() && !parsed) return setErr(`Couldn't read "${v.when}" as a date. Try "oct 31" or "10/31".`);
    try {
      const o = await api('/api/opportunities', {
        method: 'POST',
        body: JSON.stringify({ ...v, link: v.link.trim(), deadline: parsed?.date ?? null, fields: picked }),
      });
      onDone(`Posted "${o.title}". The team has been told.`);
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  const row: React.CSSProperties = { display: 'grid', gridTemplateColumns: '90px 1fr', gap: 6, alignItems: 'center' };
  return (
    <div
      style={{
        position: 'absolute',
        inset: 0,
        background: 'rgba(0,0,0,0.25)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 20,
      }}
    >
      <div style={{ width: 'min(480px, 96%)', maxHeight: '96%', overflow: 'auto', background: '#fff', border: '2px outset #fff' }}>
        <div style={{ background: 'linear-gradient(90deg,#000,#000)', color: '#fff', fontWeight: 700, padding: '3px 6px' }}>
          Post an opportunity
        </div>
        <div style={{ padding: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
          <label style={row}>
            Link
            <input
              style={field_}
              value={v.link}
              onChange={set('link')}
              placeholder="https://... (where to read about it and apply)"
              autoFocus
            />
          </label>
          <label style={row}>
            Name
            <input style={field_} value={v.title} onChange={set('title')} placeholder="e.g. Creative Support for Individuals" />
          </label>
          <label style={row}>
            From
            <input style={field_} value={v.org} onChange={set('org')} placeholder="e.g. Minnesota State Arts Board" />
          </label>
          <label style={row}>
            Kind
            <select style={field_} value={v.kind} onChange={set('kind')}>
              {kinds.map((k) => (
                <option key={k}>{k}</option>
              ))}
            </select>
          </label>
          <label style={row}>
            Deadline
            <span style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
              <input style={{ ...field_, width: 130 }} value={v.when} onChange={set('when')} placeholder="oct 31 (optional)" />
              <span style={{ color: v.when && !parsed ? '#a00000' : '#000' }}>
                {parsed ? `→ ${describeWhen({ ...parsed, time: '' })}` : v.when ? "can't read that yet" : ''}
              </span>
            </span>
          </label>
          <label style={row}>
            Amount
            <input style={field_} value={v.amount} onChange={set('amount')} placeholder="e.g. up to $6,000 (optional)" />
          </label>
          <div style={row}>
            <span>For</span>
            <span style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {fields.map((f) => (
                <label key={f} style={{ display: 'flex', gap: 3, alignItems: 'center' }}>
                  <input
                    type="checkbox"
                    checked={picked.includes(f)}
                    onChange={(e) => setPicked(e.target.checked ? [...picked, f] : picked.filter((x) => x !== f))}
                  />
                  {f}
                </label>
              ))}
            </span>
          </div>
          <label style={{ ...row, alignItems: 'start' }}>
            What it asks
            <textarea
              style={{ ...field_, resize: 'vertical' }}
              rows={4}
              value={v.notes}
              onChange={set('notes')}
              placeholder="Who can apply, what to send (work samples, budget, statement...), anything to know."
            />
          </label>
          {err && <div style={{ color: '#a00000' }}>{err}</div>}
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
            <button style={button} onClick={() => onDone()}>
              Cancel
            </button>
            <button style={{ ...button, fontWeight: 700 }} disabled={!v.title.trim()} onClick={post}>
              Post and tell the team
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

const folderSafe = (s: string) =>
  s
    .replace(/[\\/:*?"<>|]+/g, ' ')
    .trim()
    .slice(0, 60);

/** Most Wanted: open asks first (soonest due), then claimed ones, then finished. */
const Wanted: React.FC<{ items: Opp[]; fields: string[]; record: Record<string, number>; reload: () => void }> = ({
  items,
  fields,
  record,
  reload,
}) => {
  const api = useApi();
  const { me } = useMe();
  const { getToken } = useAuth();
  const { openWindow } = useWindowManager();
  const [posting, setPosting] = useState(false);
  const [showDone, setShowDone] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const user = me?.username;
  const act = async (fn: () => Promise<unknown>, done: string, big = false) => {
    setBusy(true);
    try {
      await fn();
      setMsg(done);
      if (big) dialog.win(done);
      else dialog.done(done.split(/(?<=\.)\s/)[0]);
      reload();
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const patch = (o: Opp, body: object) => api(`/api/opportunities/${o.id}`, { method: 'PATCH', body: JSON.stringify(body) });
  const uploadSpace = () => (me?.spaces || []).find((s) => s.online && s.id !== 'me' && ['upload', 'edit'].includes(s.rights));
  const handInFile = async (o: Opp, file: File) => {
    const s = uploadSpace();
    if (!s) throw new Error("You can't add files to any team space. Ask an admin for upload rights.");
    const dir = ['Most Wanted', folderSafe(o.title) || o.id, user!];
    const [saved] = await uploadFiles(getToken, s.id, dir, [{ file, name: file.name, replace: false }], (n, of) =>
      setMsg(`Uploading ${file.name}... ${Math.round((n / of) * 100)}%`),
    );
    return { space: s.id, path: [...dir, saved].join('/') };
  };
  const handIn = (o: Opp, get: () => Promise<FileRef>) =>
    act(async () => {
      const ref = await get();
      const note = (await dialog.prompt('A note for them (optional)', '')) ?? '';
      await patch(o, { handIn: ref, note });
    }, `Handed in "${o.title}". ${o.by} has been told.`);
  const preview = (f: FileRef) => {
    const parts = f.path.split('/');
    openWindow({
      id: `preview-${f.space}-${f.path}`,
      title: parts[parts.length - 1],
      icon: '/images/icons/my-documents-16x16.png?v=2',
      appType: 'file-preview',
      appProps: { app: f.space, dir: parts.slice(0, -1), name: parts[parts.length - 1], siblings: [parts[parts.length - 1]] },
      width: 720,
      height: 520,
    });
  };
  const stage = (o: Opp) => (o.doneAt ? 3 : o.handIn ? 2 : o.claimedBy ? 1 : 0);
  const shown = items
    .filter((o) => showDone || !o.doneAt)
    .sort((a, b) => stage(a) - stage(b) || (a.deadline || '9999').localeCompare(b.deadline || '9999'));
  const top = Object.entries(record)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6);

  return (
    <>
      <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', padding: 4 }}>
        <button className="sk-signal" style={{ ...button, fontWeight: 700 }} onClick={() => setPosting(true)}>
          <IconLabel icon="plus">Post what you need...</IconLabel>
        </button>
        <label style={{ display: 'flex', gap: 3, alignItems: 'center' }}>
          <input type="checkbox" checked={showDone} onChange={(e) => setShowDone(e.target.checked)} />
          Show finished
        </label>
        <span style={{ flex: 1 }} />
        <span title="Accepted Most Wanted jobs per member">
          <b>Track record:</b> {top.length ? top.map(([u, n]) => `${u} ${n}`).join(' · ') : 'no finished jobs yet'}
        </span>
      </div>
      <div style={{ flex: 1, overflow: 'auto', background: '#fff', border: '2px inset #808080', margin: '0 4px' }}>
        {!shown.length && (
          <div style={{ padding: 16, color: '#555' }}>
            Nothing wanted right now. Need a 35mm shoot, a mix check, a cover, a garment graphic or a 15-second reel?{' '}
            <b>Post what you need</b> with a deadline and what you give back, and the team hears about it.
          </div>
        )}
        {shown.map((o) => {
          const mine = o.by === user;
          const claimedByMe = o.claimedBy === user;
          const canAccept = mine || !!me?.admin;
          const late = o.deadline && !o.doneAt && daysLeft(o.deadline) < 0;
          const state = o.doneAt
            ? `Finished by ${o.claimedBy} ✓`
            : o.handIn
              ? `${o.claimedBy} handed it in`
              : o.claimedBy
                ? `${claimedByMe ? 'You' : o.claimedBy} claimed it`
                : 'Open';
          return (
            <div key={o.id} style={{ padding: '8px 10px', borderBottom: '1px solid #ddd', opacity: o.doneAt ? 0.6 : 1 }}>
              <div style={{ display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' }}>
                <span style={{ background: '#000', color: '#fff', padding: '0 5px', fontSize: 10 }}>WANTED</span>
                <b style={{ fontSize: 13 }}>{o.title}</b>
                <span style={{ color: '#444' }}>for {mine ? 'you' : o.by}</span>
                {o.amount && <span style={{ fontWeight: 700 }}>In return: {o.amount}</span>}
                <span style={{ flex: 1 }} />
                <span style={{ fontWeight: 700 }}>{state}</span>
                {!o.doneAt && <span style={{ color: late ? '#a00000' : '#444', fontWeight: late ? 700 : 400 }}>{dueText(o.deadline)}</span>}
              </div>
              {o.fields.length > 0 && <div style={{ color: '#666', fontSize: 10, marginTop: 2 }}>Skills: {o.fields.join(', ')}</div>}
              {o.notes && <div style={{ whiteSpace: 'pre-wrap', margin: '6px 0', lineHeight: 1.4 }}>{o.notes}</div>}
              {o.handIn && (
                <div style={{ border: '1px dashed #000', padding: '3px 6px', margin: '4px 0' }}>
                  Handed in:{' '}
                  <a
                    href="#"
                    style={{ color: 'inherit', fontWeight: 700 }}
                    onClick={(e) => (e.preventDefault(), preview(o.handIn!))}
                    title="Open it (waveforms and pictures open with comments)"
                  >
                    {o.handIn.path.split('/').pop()}
                  </a>
                  {o.handInNote && <span style={{ whiteSpace: 'pre-wrap' }}> · {o.handInNote}</span>}
                </div>
              )}
              {!o.doneAt && (
                <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', marginTop: 4 }}>
                  {!o.claimedBy && !mine && (
                    <button
                      className="sk-signal"
                      style={{ ...button, fontWeight: 700 }}
                      disabled={busy}
                      onClick={() => act(() => patch(o, { claim: true }), `It's yours. Hand it in here when it's done.`)}
                    >
                      Claim it
                    </button>
                  )}
                  {claimedByMe && (
                    <AddFileButton
                      label={o.handIn ? 'Hand in again...' : 'Hand it in...'}
                      style={{ ...button, fontWeight: 700 }}
                      onDevice={([f]) => handIn(o, () => handInFile(o, f))}
                      onServer={(ref) => handIn(o, async () => ref)}
                    />
                  )}
                  {o.handIn && canAccept && (
                    <>
                      <button
                        className="sk-signal"
                        style={{ ...button, fontWeight: 700 }}
                        disabled={busy}
                        onClick={() => act(() => patch(o, { accept: true }), `Accepted. It's on ${o.claimedBy}'s track record.`, true)}
                      >
                        Accept
                      </button>
                      <button
                        style={button}
                        disabled={busy}
                        onClick={async () => {
                          const why = await dialog.prompt('What needs changing?', '');
                          if (why !== null) act(() => patch(o, { sendBack: why }), `Sent back to ${o.claimedBy}.`);
                        }}
                      >
                        Send back
                      </button>
                    </>
                  )}
                  {o.claimedBy && (claimedByMe || canAccept) && (
                    <button
                      style={button}
                      disabled={busy}
                      onClick={async () =>
                        (await dialog.confirm(claimedByMe ? `Let go of "${o.title}"?` : `Open "${o.title}" up for someone else?`)) &&
                        act(() => patch(o, { unclaim: true }), 'Open again.')
                      }
                    >
                      {claimedByMe ? 'Let go' : 'Open it up again'}
                    </button>
                  )}
                  <span style={{ flex: 1 }} />
                  {canAccept && (
                    <button
                      style={button}
                      onClick={async () =>
                        (await dialog.confirm(`Take down "${o.title}"?`, { icon: 'warning' })) &&
                        act(() => api(`/api/opportunities/${o.id}`, { method: 'DELETE' }), 'Taken down.')
                      }
                    >
                      Take down
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
      <div style={statusBar}>{msg || 'Claim one, hand it in, and it counts on your track record once it is accepted.'}</div>
      {posting && (
        <WantedForm
          fields={fields}
          onDone={(text) => {
            setPosting(false);
            if (text) setMsg(text);
            reload();
          }}
        />
      )}
    </>
  );
};

const WantedForm: React.FC<{ fields: string[]; onDone: (msg?: string) => void }> = ({ fields, onDone }) => {
  const api = useApi();
  const [v, setV] = useState({ title: '', when: '', amount: '', notes: '' });
  const [picked, setPicked] = useState<string[]>([]);
  const [err, setErr] = useState('');
  const parsed = parseWhen(v.when);
  const set = (k: keyof typeof v) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setV({ ...v, [k]: e.target.value });
  const post = async () => {
    if (v.when.trim() && !parsed) return setErr(`Couldn't read "${v.when}" as a date. Try "dec 12" or "12/12".`);
    try {
      const o = await api('/api/opportunities', {
        method: 'POST',
        body: JSON.stringify({
          wanted: true,
          title: v.title,
          amount: v.amount,
          notes: v.notes,
          deadline: parsed?.date ?? null,
          fields: picked,
        }),
      });
      onDone(`Posted "${o.title}". The team has been told.`);
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  const row: React.CSSProperties = { display: 'grid', gridTemplateColumns: '90px 1fr', gap: 6, alignItems: 'center' };
  return (
    <div
      style={{
        position: 'absolute',
        inset: 0,
        background: 'rgba(0,0,0,0.25)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 20,
      }}
    >
      <div style={{ width: 'min(480px, 96%)', maxHeight: '96%', overflow: 'auto', background: '#fff', border: '2px outset #fff' }}>
        <div style={{ background: '#000', color: '#fff', fontWeight: 700, padding: '3px 6px' }}>Most Wanted: post what you need</div>
        <div style={{ padding: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
          <label style={row}>
            What
            <input style={field_} value={v.title} onChange={set('title')} placeholder="e.g. 35mm shoot for the single cover" autoFocus />
          </label>
          <label style={row}>
            Due
            <span style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
              <input style={{ ...field_, width: 130 }} value={v.when} onChange={set('when')} placeholder="dec 12 (optional)" />
              <span style={{ color: v.when && !parsed ? '#a00000' : '#000' }}>
                {parsed ? `→ ${describeWhen({ ...parsed, time: '' })}` : v.when ? "can't read that yet" : ''}
              </span>
            </span>
          </label>
          <label style={row}>
            In return
            <input
              style={field_}
              value={v.amount}
              onChange={set('amount')}
              placeholder="e.g. credit on the release, I'll mix yours, $100"
            />
          </label>
          <div style={row}>
            <span>Skills</span>
            <span style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {fields
                .filter((f) => f !== 'Any')
                .map((f) => (
                  <label key={f} style={{ display: 'flex', gap: 3, alignItems: 'center' }}>
                    <input
                      type="checkbox"
                      checked={picked.includes(f)}
                      onChange={(e) => setPicked(e.target.checked ? [...picked, f] : picked.filter((x) => x !== f))}
                    />
                    {f}
                  </label>
                ))}
            </span>
          </div>
          <label style={{ ...row, alignItems: 'start' }}>
            Details
            <textarea
              style={{ ...field_, resize: 'vertical' }}
              rows={4}
              value={v.notes}
              onChange={set('notes')}
              placeholder="What it's for, the look or sound, length or size, the file you want back."
            />
          </label>
          {err && <div style={{ color: '#a00000' }}>{err}</div>}
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
            <button style={button} onClick={() => onDone()}>
              Cancel
            </button>
            <button style={{ ...button, fontWeight: 700 }} disabled={!v.title.trim()} onClick={post}>
              Post and tell the team
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

const field_: React.CSSProperties = {
  fontFamily: 'inherit',
  fontSize: 11,
  padding: '2px 3px',
  background: '#fff',
  border: '2px inset #808080',
};

export default Opportunities;
