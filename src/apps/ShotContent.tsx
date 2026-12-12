import React, { useEffect, useState } from 'react';
import { useAuth } from '@clerk/react';
import { useApi } from '../utils/api';
import { useOpenRef } from '../utils/refs';
import { useWindowManager } from '../wm/manager';
import { dialog } from '../utils/dialog';
import FilePicker, { FileRef } from '../components/FilePicker';
import { button, fileKind, hasThumb } from './fileTypes';
import { fileUrl } from './TeamFiles';

/**
 * Shot content: the clips, reels, videos and photos made for a song, or for a whole project, each with where it's at
 * (To shoot, Shot, Edited, Posted) and its file in a team space. ContentList edits one list; ContentBoard shows every
 * project's progress, song by song, with what's left to do.
 */
export interface ContentItem {
  id: string;
  kind: string;
  title: string;
  status: string;
  file: FileRef | null;
  /** The edited cut, attached by whoever marks it Edited. */
  edit?: FileRef | null;
  /** Where it went live (Posted), and which owner gave the OK (Approved). */
  link?: string;
  okBy?: string;
  due: string | null;
}
interface Song {
  id: string;
  release: string;
  n: number;
  title: string;
  content?: ContentItem[];
}
interface Project {
  id: string;
  title: string;
  kind: string;
  folder?: FileRef | null;
  content?: ContentItem[];
}

const KINDS = ['Clip', 'Video', 'Visualizer', 'BTS', 'Photos', 'Other'];
/** Approved = an owner of the project OK'd the edit; only then does it get posted. */
export const CONTENT_STEPS = ['To shoot', 'Shot', 'Edited', 'Approved', 'Posted'];
const NEXT: Record<string, string> = { 'To shoot': 'shoot', Shot: 'edit', Edited: 'get the OK on', Approved: 'post' };
/** The project's fixed folders for footage: raw from the shoot, the edits, and what went out. */
export const FOOTAGE_FOLDERS = { raw: 'Shoots', edit: 'Edits', posted: 'Posted' } as const;
/** A picker start inside one of them: a file picker opens in it, a folder picker on it. */
const inFolder = (folder: FileRef | null | undefined, sub: string, pickFolder = false): FileRef | null =>
  folder ? { space: folder.space, path: `${folder.path}/${sub}${pickFolder ? '' : '/'}` } : null;
const newId = () => Math.random().toString(36).slice(2, 10);
// iPhone photos that arrive as files (AirDrop, a card reader) are HEIC: footage too, even where they don't preview
const media = (n: string) => ['video', 'image'].includes(fileKind(n)) || /\.hei[cf]$/i.test(n);

/** Done share of a list: To shoot 0, Shot 1/3, Edited 2/3, Posted all of it. */
const progress = (items: ContentItem[]) =>
  items.length
    ? items.reduce((t, x) => t + Math.max(0, CONTENT_STEPS.indexOf(x.status)), 0) / (items.length * (CONTENT_STEPS.length - 1))
    : 0;

/** A 1-bit bar of ten cells, filled as far as the content has come. */
export const ContentBar: React.FC<{ items: ContentItem[]; width?: number }> = ({ items, width = 100 }) => {
  const p = progress(items);
  const filled = Math.round(p * 10);
  return (
    <span
      title={`${Math.round(p * 100)}% done: ${CONTENT_STEPS.map((s) => `${items.filter((x) => x.status === s).length} ${s.toLowerCase()}`).join(', ')}`}
      style={{ display: 'inline-flex', gap: 1, border: '1px solid #000', padding: 1, width, verticalAlign: 'middle' }}
    >
      {Array.from({ length: 10 }, (_, i) => (
        <span key={i} style={{ flex: 1, height: 8, background: i < filled ? '#000' : '#fff' }} />
      ))}
    </span>
  );
};

/** "2 to shoot · 3 shot · 1 posted" */
const counts = (items: ContentItem[]) =>
  CONTENT_STEPS.map((s) => [s, items.filter((x) => x.status === s).length] as const)
    .filter(([, n]) => n)
    .map(([s, n]) => `${n} ${s.toLowerCase()}`)
    .join(' · ') || 'nothing yet';

/** One song's (or project's) content: add, rename, move along, link the file. Saves every change. */
export const ContentList: React.FC<{
  items: ContentItem[];
  onSave: (items: ContentItem[]) => void;
  readOnly?: boolean;
  /** The project's folder: pickers open in its Shoots / Edits folders. */
  folder?: FileRef | null;
  /** An owner of the project (or an admin): can give the OK. */
  canApprove?: boolean;
}> = ({ items, onSave, readOnly, folder, canApprove }) => {
  const api = useApi();
  const openRef = useOpenRef();
  const [picking, setPicking] = useState<null | { id: string; folder: boolean; edit?: boolean } | 'many'>(null);
  const [names, setNames] = useState<Record<string, string>>({});
  const set = (id: string, patch: Partial<ContentItem>) => onSave(items.map((x) => (x.id === id ? { ...x, ...patch } : x)));
  const { openWindow } = useWindowManager();
  // A video goes straight into the Video Editor; anything else opens as usual
  const editVideo = (r: FileRef) =>
    openWindow({
      id: `video-editor-${r.space}-${r.path}`,
      title: `Video Editor - ${r.path.split('/').pop()}`,
      icon: '/images/icons/video-16x16.png?v=2',
      appType: 'video-editor',
      appProps: { clip: r },
      width: 960,
      height: 680,
    });
  const isVideo = (r?: FileRef | null) => !!r && /\.(mp4|m4v|mov|webm)$/i.test(r.path);
  const open = (r: FileRef) => {
    const parts = r.path.split('/');
    const name = parts[parts.length - 1];
    openRef({ kind: name.includes('.') ? 'file' : 'folder', title: name, app: r.space, dir: parts.slice(0, -1), name });
  };
  // Every clip and picture in a folder becomes one Shot item (the shoot's card dump, say)
  const addFolder = async (r: FileRef) => {
    const list = async (path: string) =>
      (await api(`/api/files/${r.space}/${path.split('/').map(encodeURIComponent).join('/')}?list`)).entries as {
        name: string;
        isDir: boolean;
      }[];
    // The folder's own files, then one level of subfolders: phone uploads from a play's day view land in
    // Shoots/<date> <play>, so picking Shoots itself still finds them
    const found: string[] = [];
    for (const e of await list(r.path)) {
      if (!e.isDir) found.push(`${r.path}/${e.name}`);
      else for (const f of await list(`${r.path}/${e.name}`).catch(() => [])) if (!f.isDir) found.push(`${r.path}/${e.name}/${f.name}`);
    }
    const have = new Set(items.map((x) => x.file && `${x.file.space}/${x.file.path}`));
    const added: ContentItem[] = found
      .filter((path) => media(path.split('/').pop()!) && !have.has(`${r.space}/${path}`))
      .map((path) => ({
        id: newId(),
        kind: fileKind(path) === 'image' ? 'Photos' : 'Clip',
        title: path
          .split('/')
          .pop()!
          .replace(/\.[^.]+$/, ''),
        status: 'Shot',
        file: { space: r.space, path },
        due: null,
      }));
    if (added.length) onSave([...items, ...added]);
    else dialog.alert('No new clips or pictures in that folder (or the folders inside it).');
  };
  const field: React.CSSProperties = {
    fontFamily: 'inherit',
    fontSize: 11,
    padding: '1px 3px',
    border: '1px solid #000',
    background: '#fff',
  };
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
        <ContentBar items={items} />
        <span>{counts(items)}</span>
        {!readOnly && (
          <span style={{ marginLeft: 'auto', display: 'flex', gap: 4 }}>
            <button
              style={button}
              onClick={() => onSave([...items, { id: newId(), kind: 'Clip', title: '', status: 'To shoot', file: null, due: null }])}
              title="Something to shoot, or something already shot"
            >
              + Add
            </button>
            <button style={button} onClick={() => setPicking('many')} title="Every clip and picture in a folder, marked Shot">
              From a folder...
            </button>
          </span>
        )}
      </div>
      {!!items.length && (
        <div>
          {items.map((x) => (
            <div
              key={x.id}
              style={{ display: 'flex', flexWrap: 'wrap', gap: 4, alignItems: 'center', padding: '2px 0', borderBottom: '1px solid #ddd' }}
            >
              <span style={{ display: 'flex', gap: 2 }}>
                <select style={field} value={x.kind} disabled={readOnly} onChange={(e) => set(x.id, { kind: e.target.value })}>
                  {KINDS.map((k) => (
                    <option key={k}>{k}</option>
                  ))}
                </select>
              </span>
              <span style={{ flex: '1 1 160px', minWidth: 0 }}>
                <input
                  style={{ ...field, width: '100%', boxSizing: 'border-box' }}
                  placeholder="What it is (e.g. hook in the car, 15 s)"
                  disabled={readOnly}
                  value={names[x.id] ?? x.title}
                  onChange={(e) => setNames({ ...names, [x.id]: e.target.value })}
                  onBlur={() => names[x.id] !== undefined && names[x.id] !== x.title && set(x.id, { title: names[x.id] })}
                />
              </span>
              <span style={{ display: 'flex', gap: 2 }}>
                <select
                  style={{ ...field, fontWeight: x.status === 'Posted' ? 400 : 700 }}
                  value={x.status}
                  disabled={readOnly}
                  onChange={async (e) => {
                    const to = e.target.value;
                    // Edited means there's an edited file: ask for it, and only mark it once one is picked
                    if (to === 'Edited' && !x.edit) return setPicking({ id: x.id, folder: x.kind === 'Photos', edit: true });
                    // Posted: where it went live
                    if (to === 'Posted') {
                      const link = await dialog.prompt('Link to the post (https://...):', x.link || 'https://');
                      if (link === null) return;
                      if (!/^https:\/\/\S+$/.test(link.trim())) return void dialog.alert('Paste the post link, starting with https://');
                      return set(x.id, { status: to, link: link.trim() });
                    }
                    set(x.id, { status: to });
                  }}
                >
                  {CONTENT_STEPS.map((s) => (
                    <option
                      key={s}
                      value={s}
                      // An owner gives the OK; nobody posts before it
                      disabled={
                        !canApprove &&
                        ((s === 'Approved' && x.status !== 'Approved') || (s === 'Posted' && !['Approved', 'Posted'].includes(x.status)))
                      }
                    >
                      {s === 'Approved' ? (x.okBy ? `Approved (${x.okBy})` : 'Approved (owner OK)') : s}
                    </option>
                  ))}
                </select>
              </span>
              <span style={{ display: 'flex', gap: 2 }}>
                <input
                  type="date"
                  style={field}
                  title="Due"
                  disabled={readOnly}
                  value={x.due || ''}
                  onChange={(e) => set(x.id, { due: e.target.value || null })}
                />
              </span>
              <span style={{ display: 'flex', gap: 2 }}>
                {x.file && (
                  <button style={button} onClick={() => open(x.file!)} title={x.file.path}>
                    Open
                  </button>
                )}
                {x.edit ? (
                  <button
                    style={button}
                    onClick={() => (isVideo(x.edit) ? editVideo(x.edit!) : open(x.edit!))}
                    title={isVideo(x.edit) ? `Open the edit in the Video Editor: ${x.edit.path}` : `Edited: ${x.edit.path}`}
                  >
                    Edit
                  </button>
                ) : (
                  !readOnly &&
                  isVideo(x.file) && (
                    <button style={button} onClick={() => editVideo(x.file!)} title="Cut this clip in the Video Editor">
                      Edit
                    </button>
                  )
                )}
                {x.link && (
                  <a
                    href={x.link}
                    target="_blank"
                    rel="noopener noreferrer"
                    style={{ ...button, color: 'inherit', textDecoration: 'none' }}
                    title={x.link}
                  >
                    Post ↗
                  </a>
                )}
                {!readOnly && x.edit && (
                  <button
                    style={button}
                    onClick={() => setPicking({ id: x.id, folder: x.kind === 'Photos', edit: true })}
                    title="Replace the edited file"
                  >
                    Edit file...
                  </button>
                )}
                {!readOnly && (
                  <button
                    style={button}
                    onClick={() => setPicking({ id: x.id, folder: x.kind === 'Photos' })}
                    title={x.kind === 'Photos' ? 'The folder of photos' : 'The clip or video in Files'}
                  >
                    {x.file ? 'File...' : 'Link file...'}
                  </button>
                )}
                {!readOnly && (
                  <button style={button} title="Remove" onClick={() => onSave(items.filter((y) => y.id !== x.id))}>
                    ✕
                  </button>
                )}
              </span>
            </div>
          ))}
        </div>
      )}
      {picking && (
        <FilePicker
          title={
            picking === 'many'
              ? 'The folder with the clips'
              : picking.edit
                ? picking.folder
                  ? 'The folder of edited photos'
                  : 'The edited cut'
                : picking.folder
                  ? 'The folder of photos'
                  : 'The clip or video'
          }
          mode={picking === 'many' || picking.folder ? 'folder' : 'file'}
          accept={media}
          start={
            picking === 'many'
              ? inFolder(folder, FOOTAGE_FOLDERS.raw, true)
              : picking.edit
                ? items.find((x) => x.id === picking.id)?.edit || inFolder(folder, FOOTAGE_FOLDERS.edit, picking.folder)
                : items.find((x) => x.id === picking.id)?.file || inFolder(folder, FOOTAGE_FOLDERS.raw, picking.folder)
          }
          onPick={(r) => {
            const p = picking;
            setPicking(null);
            if (!r) return;
            if (p === 'many') return void addFolder(r);
            const x = items.find((y) => y.id === p.id);
            if (p.edit) return set(p.id, { edit: r, status: x?.status === 'Posted' ? 'Posted' : 'Edited' });
            set(p.id, {
              file: r,
              title:
                x?.title ||
                r.path
                  .split('/')
                  .pop()!
                  .replace(/\.[^.]+$/, ''),
              status: x?.status === 'To shoot' ? 'Shot' : x?.status,
            });
          }}
        />
      )}
    </div>
  );
};

/** Footage as pictures: a tile per item, the edit if there is one (else what was shot), with where it's at on it.
 * Tap a video to watch it right here (Edit video takes it to the Video Editor); a picture opens in its viewer.
 * Nothing shot yet shows as an empty frame. */
export const FootageGrid: React.FC<{ items: { item: ContentItem; song?: string }[]; size?: number }> = ({ items, size = 150 }) => {
  const { getToken } = useAuth();
  const openRef = useOpenRef();
  const { openWindow } = useWindowManager();
  const [token, setToken] = useState('');
  const [watching, setWatching] = useState<string | null>(null); // the item playing above the grid
  useEffect(() => {
    getToken().then((x) => setToken(x || ''));
  }, [getToken]);
  const isVid = (r?: FileRef | null) => !!r && /\.(mp4|m4v|mov|webm)$/i.test(r.path);
  const fileOf = (x: ContentItem) => x.edit || x.file;
  const openFile = (r: FileRef) => {
    const parts = r.path.split('/');
    const name = parts[parts.length - 1];
    openRef({ kind: 'file', title: name, app: r.space, dir: parts.slice(0, -1), name });
  };
  const editVideo = (r: FileRef) =>
    openWindow({
      id: `video-editor-${r.space}-${r.path}`,
      title: `Video Editor - ${r.path.split('/').pop()}`,
      icon: '/images/icons/video-16x16.png?v=2',
      appType: 'video-editor',
      appProps: { clip: r },
      width: 960,
      height: 680,
    });
  const open = (x: ContentItem) => {
    const f = fileOf(x);
    if (!f) return;
    if (isVid(f)) return setWatching(watching === x.id ? null : x.id);
    openFile(f);
  };
  const videos = items.filter(({ item }) => isVid(fileOf(item)));
  const at = videos.findIndex(({ item }) => item.id === watching);
  const cur = at >= 0 ? videos[at] : null;
  const curFile = cur && fileOf(cur.item)!;
  if (!items.length) return null;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      {cur && curFile && (
        <div style={{ border: '1px solid #000', display: 'flex', flexDirection: 'column' }}>
          <div style={{ background: '#000', display: 'flex', justifyContent: 'center' }}>
            {token && (
              <video
                key={curFile.space + curFile.path}
                src={`${fileUrl(curFile.space, curFile.path.split('/'))}?t=${token}`}
                controls
                autoPlay
                playsInline
                style={{ display: 'block', width: '100%', maxHeight: 'min(60vh, 480px)', background: '#000' }}
              />
            )}
          </div>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center', padding: 6, flexWrap: 'wrap' }}>
            <b style={{ flex: 1, minWidth: 120, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={curFile.path}>
              {cur.item.title || curFile.path.split('/').pop()}
              <span style={{ fontWeight: 400, opacity: 0.7 }}> · {[cur.item.status, cur.song].filter(Boolean).join(' · ')}</span>
            </b>
            {videos.length > 1 && (
              <>
                <button style={button} disabled={at <= 0} onClick={() => setWatching(videos[at - 1].item.id)} title="The video before">
                  ‹
                </button>
                <button
                  style={button}
                  disabled={at >= videos.length - 1}
                  onClick={() => setWatching(videos[at + 1].item.id)}
                  title="The next video"
                >
                  ›
                </button>
              </>
            )}
            <button
              style={{ ...button, fontWeight: 700 }}
              onClick={() => {
                setWatching(null); // stop it playing under the editor
                editVideo(curFile);
              }}
              title="Cut it, add lyrics: picks up where it was left"
            >
              Edit video
            </button>
            <button style={button} onClick={() => openFile(curFile)} title="Open the file itself">
              Open file
            </button>
            <button style={button} onClick={() => setWatching(null)} title="Close">
              ✕
            </button>
          </div>
        </div>
      )}
      <div style={{ display: 'grid', gridTemplateColumns: `repeat(auto-fill, minmax(${size}px, 1fr))`, gap: 8 }}>
        {items.map(({ item: x, song }) => {
          const f = x.edit || x.file;
          const name = f?.path.split('/').pop() || '';
          const src = f && token ? `${fileUrl(f.space, f.path.split('/'))}?${hasThumb(name) ? 'thumb&' : ''}t=${token}` : '';
          const video = fileKind(name) === 'video';
          return (
            <button
              key={x.id}
              onClick={() => open(x)}
              disabled={!f}
              title={f ? (video ? `Watch ${name}` : `Open ${name}`) : `${x.title}: not shot yet`}
              style={{ all: 'unset', cursor: f ? 'pointer' : 'default', display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0 }}
            >
              <div
                style={{
                  aspectRatio: '4 / 5',
                  background: '#000',
                  border: f ? '1px solid #000' : '1px dashed #808080',
                  outline: x.id === watching ? '2px solid #000' : undefined,
                  outlineOffset: 1,
                  position: 'relative',
                  overflow: 'hidden',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  color: '#fff',
                }}
              >
                {src && video ? (
                  <video
                    src={`${src}#t=0.5`}
                    preload="metadata"
                    muted
                    playsInline
                    style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                  />
                ) : src && hasThumb(name) ? (
                  <img src={src} alt="" loading="lazy" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                ) : (
                  <span style={{ opacity: 0.7 }}>{f ? name.split('.').pop()?.toUpperCase() : 'to shoot'}</span>
                )}
                {video && (
                  <span style={{ position: 'absolute', left: 4, bottom: 4, background: '#000', color: '#fff', padding: '0 4px' }}>▶</span>
                )}
                <span
                  style={{
                    position: 'absolute',
                    right: 4,
                    top: 4,
                    background: '#fff',
                    color: '#000',
                    padding: '0 4px',
                    fontSize: 10,
                    fontWeight: 700,
                  }}
                >
                  {x.status.toUpperCase()}
                </span>
              </div>
              <b style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{x.title || name}</b>
              <span style={{ fontSize: 10, opacity: 0.7, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {[x.kind, song].filter(Boolean).join(' · ')}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
};

/** Every project's content, song by song: a bar each, what's left, and the list to edit right there. */
export const ContentBoard: React.FC<{
  releases: Project[];
  tracks: Song[];
  onSaveSong: (t: Song, items: ContentItem[]) => void;
  onSaveProject: (r: Project, items: ContentItem[]) => void;
  onOpenSong: (t: Song) => void;
  canApprove?: (r: Project) => boolean;
}> = ({ releases, tracks, onSaveSong, onSaveProject, onOpenSong, canApprove }) => {
  const [open, setOpen] = useState<string | null>(null); // a song id, or 'p:' + a project id
  const [showEmpty, setShowEmpty] = useState(false);
  const projects = releases
    .filter((r) => r.kind !== 'Playlist')
    .map((r) => {
      const songs = tracks.filter((t) => t.release === r.id).sort((a, b) => a.n - b.n);
      const all = [...(r.content || []), ...songs.flatMap((t) => t.content || [])];
      return { r, songs, all };
    })
    .sort((a, b) => Number(!a.all.length) - Number(!b.all.length) || a.r.title.localeCompare(b.r.title));
  const shown = projects.filter((p) => showEmpty || p.all.length);
  const left = (items: ContentItem[]) => {
    const todo = items.filter((x) => x.status !== 'Posted');
    if (!todo.length) return items.length ? 'All posted ✓' : '';
    const by = (s: string) => todo.filter((x) => x.status === s).length;
    return CONTENT_STEPS.slice(0, -1)
      .filter((s) => by(s))
      .map((s) => `${NEXT[s]} ${by(s)}`)
      .join(', ');
  };
  const row = (
    key: string,
    label: React.ReactNode,
    items: ContentItem[],
    save: (items: ContentItem[]) => void,
    r: Project,
    song?: Song,
  ) => (
    <React.Fragment key={key}>
      <tr tabIndex={0} onClick={() => setOpen(open === key ? null : key)} style={{ cursor: 'pointer' }} title="Show and edit its footage">
        <td style={td}>
          {open === key ? '▼' : '►'} {label}
        </td>
        <td style={td}>
          <ContentBar items={items} width={80} />
        </td>
        <td style={{ ...td, whiteSpace: 'normal' }}>{counts(items)}</td>
        <td style={{ ...td, whiteSpace: 'normal', fontWeight: 700 }}>{left(items)}</td>
      </tr>
      {open === key && (
        <tr>
          <td colSpan={4} style={{ padding: '4px 8px 8px 20px', borderBottom: '1px solid #000' }}>
            <ContentList items={items} onSave={save} folder={r.folder} canApprove={canApprove?.(r)} />
            {song && (
              <button style={{ ...button, marginTop: 4 }} onClick={() => onOpenSong(song)}>
                Song page
              </button>
            )}
          </td>
        </tr>
      )}
    </React.Fragment>
  );
  return (
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>
      <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
        <label style={{ marginLeft: 'auto', display: 'flex', gap: 4, alignItems: 'center' }}>
          <input type="checkbox" checked={showEmpty} onChange={(e) => setShowEmpty(e.target.checked)} />
          Projects with nothing yet
        </label>
      </div>
      <div style={{ flex: 1, overflow: 'auto', minWidth: 0, padding: 4 }}>
        {shown.map(({ r, songs, all }) => (
          <section key={r.id} style={{ marginBottom: 18 }}>
            <div
              style={{
                display: 'flex',
                gap: 8,
                alignItems: 'baseline',
                flexWrap: 'wrap',
                borderBottom: '1px solid #000',
                paddingBottom: 4,
                marginBottom: 8,
              }}
            >
              <b style={{ fontSize: 18 }}>{r.title}</b>
              <span style={{ opacity: 0.7 }}>{counts(all)}</span>
              {left(all) && <b style={{ marginLeft: 'auto' }}>Next: {left(all)}</b>}
            </div>
            <FootageGrid
              items={[
                ...(r.content || []).map((item) => ({ item })),
                ...songs.flatMap((t) => (t.content || []).map((item) => ({ item, song: t.title }))),
              ]}
            />
            {/* Moving footage along (shot, edited, OK'd, posted) and adding more: the lists, folded away */}
            <details style={{ marginTop: 8 }}>
              <summary style={{ cursor: 'pointer' }}>Add footage or move it along (shoot, edit, OK, post)</summary>
              <table style={{ width: '100%', borderCollapse: 'collapse', marginTop: 4 }}>
                <tbody>
                  {row(`p:${r.id}`, <i>Whole project</i>, r.content || [], (items) => onSaveProject(r, items), r)}
                  {songs.map((t) => row(t.id, t.title, t.content || [], (items) => onSaveSong(t, items), r, t))}
                </tbody>
              </table>
            </details>
          </section>
        ))}
        {!shown.length && <div style={{ padding: 16 }}>No footage yet. Tick "Projects with nothing yet" to add some to a project.</div>}
      </div>
    </div>
  );
};

const td: React.CSSProperties = { padding: '3px 6px', whiteSpace: 'nowrap', borderBottom: '1px solid #eee', verticalAlign: 'middle' };
