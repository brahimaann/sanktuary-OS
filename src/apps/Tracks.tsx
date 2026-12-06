import React, { useCallback, useEffect, useRef, useState } from 'react';
import RetroIcon, { IconLabel } from '../components/RetroIcon';
import { useAuth } from '@clerk/react';
import { useApi, useMe } from '../utils/api';
import { droppedItems, uploadFiles, UploadItem } from '../utils/upload';
import { useLiveEvent } from '../utils/live';
import { dialog } from '../utils/dialog';
import { useOpenRef } from '../utils/refs';
import { useWindowManager } from '../wm/manager';
import { fileKind, lightAudio } from './fileTypes';
import ShareDialog from './ShareDialog';
import { Ref } from '../utils/refs';
import { fileUrl, LogOn, shell, toolbar, button, statusBar } from './TeamFiles';
import MediaControls from '../components/MediaControls';
import FilePicker, { FileRef } from '../components/FilePicker';
import MembersPicker, { ArtistLinks, MemberOptions } from './MembersPicker';
import MoreMenu, { MenuHead, MenuItem } from '../components/MoreMenu';
import { ProjectInfo } from './ProjectPanel';
import { useProfiles } from '../utils/profiles';
import { Term } from '../utils/glossary';
import Campaign from './Campaign';
import OpenVerses, { takeVersesWish, Verse, VerseSlot } from './OpenVerses';
import { openSession, takeSongWish } from '../utils/songNav';
import { ContentBoard, ContentItem, ContentList, FootageGrid } from './ShotContent';
import { Comment, Comments } from '../components/FileComments';

interface Release {
  id: string;
  title: string;
  kind: string;
  date: string | null;
  members: string[] | null;
  owner: string;
  owners?: string[]; // co-owners: decide who sees, edits and listens, like whoever made it
  public?: boolean;
  folder?: FileRef | null;
  slug?: string; // its public page: /release/<slug>
  blurb?: string;
  story?: string | null;
  stores?: Record<string, string>; // where to listen / pre-save (https links), shown as buttons on the page
  pageUntil?: string | null; // a temporary page: gone after this day
  videoId?: string | null; // its music video on YouTube, shown on the public page
  artist?: string; // who it's by (asked first when it's made)
  upc?: string; // the release's barcode
  writers?: Partial<BmiWriter>[]; // its usual songwriters: each song's BMI sheet starts from these
  created?: string;
  cover?: FileRef | null; // found in Artwork by a scan
  listeners?: string[]; // can listen and comment, not change it
  everyone?: 'listen'; // new projects: the team listens; only owners and `editors` change it
  editors?: string[];
  items?: string[]; // a Playlist's songs (track ids from other projects)
  content?: ContentItem[]; // clips, reels, videos shot for the whole project
}
const STORES: [string, string][] = [
  ['presave', 'Pre-save link (shown until release day)'],
  ['spotify', 'Spotify'],
  ['appleMusic', 'Apple Music'],
  ['youtubeMusic', 'YouTube Music'],
  ['tidal', 'Tidal'],
  ['amazonMusic', 'Amazon Music'],
  ['deezer', 'Deezer'],
  ['soundcloud', 'SoundCloud'],
  ['bandcamp', 'Bandcamp'],
  ['audiomack', 'Audiomack'],
];
type PageBody = { blurb: string; story: string | null; stores: Record<string, string>; pageUntil: string | null; video: string };
interface Found {
  added: string[];
  bounces: string[];
  projects: number;
  stems: number;
  bpm: number;
  cover: boolean;
  offline?: boolean;
}
/** "Found 2 new track(s), 1 bounce(s)..." or "Nothing new in the folder." */
const foundText = (f: Found) => {
  if (f.offline) return "The project's drive is offline.";
  const bits = [
    f.added.length && `${f.added.length} new track(s)`,
    f.bounces.length && `${f.bounces.length} bounce(s)`,
    f.projects && `${f.projects} project(s)`,
    f.stems && `${f.stems} stems folder(s)`,
    f.bpm && `${f.bpm} BPM`,
    f.cover && 'the cover',
  ].filter(Boolean);
  return bits.length ? `Found ${bits.join(', ')}.` : 'Nothing new in the folder.';
};
interface Track {
  id: string;
  release: string;
  n: number;
  title: string;
  status: string;
  bpm: string;
  key: string;
  credits: string;
  notes: string;
  deadline: string | null;
  bounce: FileRef | null;
  /** Bounces it had before, newest first: earlier takes and mixes. */
  earlier?: (FileRef & { at: string; by: string })[];
  project: FileRef | null;
  stems: FileRef | null;
  links: Partial<Record<(typeof LINKS)[number][0], string>>;
  following: boolean;
  followers: number;
  history: { at: string; user: string; action: string }[];
  updated: string;
  updatedBy: string;
  onPage?: boolean; // shown on the release's public page
  previewAt?: number | null; // a 30-second public preview starts here (seconds)
  bmi?: Bmi | null; // BMI work registration / split sheet (team only)
  explicit?: boolean | null; // null / missing: not answered yet
  regs?: Record<string, string>; // registration -> the day it was done
  master?: Master | null; // who owns the recording, and their sign-offs
  content?: ContentItem[]; // clips, reels, videos, photos shot for this song
}
const mmss = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
const seconds = (v: string) => {
  const m = v.trim().match(/^(\d{1,2}):(\d{2})$|^(\d{1,4})$/);
  return m ? (m[3] !== undefined ? Number(m[3]) : Number(m[1]) * 60 + Number(m[2])) : null;
};

const STATUS_COLORS: Record<string, string> = {
  Idea: '#808080',
  Writing: '#800080',
  Recording: '#a05000',
  Mixing: '#000',
  Mastering: '#008080',
  Done: '#008000',
};
// Work-in-progress links, then where the finished song streams (shown on the public page and in CITIES)
const LINKS = [
  ['bandlab', 'BandLab'],
  ['untitled', 'Untitled'],
  ['soundcloud', 'SoundCloud'],
  ['other', 'Other'],
  ['spotify', 'Spotify'],
  ['appleMusic', 'Apple Music'],
  ['youtubeMusic', 'YouTube Music'],
  ['tidal', 'Tidal'],
  ['amazonMusic', 'Amazon Music'],
  ['deezer', 'Deezer'],
  ['audiomack', 'Audiomack'],
] as const;
const daysUntil = (d: string) => Math.round((Date.parse(d) - Date.parse(new Date().toLocaleDateString('en-CA'))) / 864e5);
const due = (d: string) => {
  const n = daysUntil(d);
  return n < 0 ? `${-n} day(s) late` : n === 0 ? 'today' : n === 1 ? 'tomorrow' : `in ${n} days`;
};

/**
 * Music: the team's projects (albums, EPs, singles) as a library of covers, like Untitled. Opening one shows every
 * song's bounce, project, stems, links, status and deadline in one place.
 */
const Tracks: React.FC = () => {
  const { isLoaded, isSignedIn } = useAuth();
  if (!isLoaded) return <div style={{ ...shell, padding: 16 }}>Connecting...</div>;
  if (!isSignedIn) return <LogOn name="Tracks" />;
  return <TracksApp />;
};

const TracksApp: React.FC = () => {
  const api = useApi();
  const { me } = useMe();
  const [data, setData] = useState<{ releases: Release[]; tracks: Track[]; statuses: string[]; kinds: string[] } | null>(null);
  const [releaseId, setReleaseId] = useState(''); // '' = the library
  // the library as covers, one list of every song by where it's at, or the open verses board
  const [view, setView] = useState<'' | 'songs' | 'verses' | 'content'>(() => (takeVersesWish() ? 'verses' : ''));
  useEffect(() => {
    const on = () => takeVersesWish() && (setView('verses'), setReleaseId(''));
    window.addEventListener('sk:open-verses', on);
    return () => window.removeEventListener('sk:open-verses', on);
  }, []);
  const [adding, setAdding] = useState<UploadItem[] | null>(null); // songs dropped or picked: new, or new versions?
  const songPicker = useRef<HTMLInputElement>(null);
  const [trackId, setTrackId] = useState<string | null>(null);
  const [msg, setMsg] = useState('');
  const [sharing, setSharing] = useState(false);
  const [pageSetup, setPageSetup] = useState(false);
  const [campaign, setCampaign] = useState(false);
  const [linking, setLinking] = useState(false);
  const [details, setDetails] = useState(false); // the project's kind, artists, writers and date, under the toolbar
  const filePicker = useRef<HTMLInputElement>(null);
  // Files that aren't songs: which project folder they go in (asked once per batch)
  const [routing, setRouting] = useState<{ names: string[]; release: Release; done: (sub: string | null) => void } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const { getToken } = useAuth();
  const { openWindow } = useWindowManager();
  const openRef = useOpenRef();
  const box = useRef<HTMLDivElement>(null);
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    if (!box.current) return;
    const ro = new ResizeObserver(([e]) => setNarrow(e.contentRect.width < 620));
    ro.observe(box.current);
    return () => ro.disconnect();
  }, [!!data]);

  const load = useCallback(() => api('/api/tracks').then(setData, (e) => setMsg(e.message)), [api]);
  useEffect(() => {
    load();
  }, [load]);
  useLiveEvent('tracks', load);
  useEffect(() => {
    const on = () => {
      const w = takeSongWish();
      if (!w) return;
      setView('');
      setReleaseId(w.release);
      setTrackId(w.track || null);
    };
    on();
    window.addEventListener('sk:tracks-song', on);
    return () => window.removeEventListener('sk:tracks-song', on);
  }, []);
  useEffect(() => {
    // The New... window just made or added to a release: show it
    const show = (e: Event) => pickRelease((e as CustomEvent<string>).detail);
    window.addEventListener('sk:tracks-release', show);
    return () => window.removeEventListener('sk:tracks-release', show);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const releases = data?.releases || [];
  const release = releases.find((r) => r.id === releaseId);
  const isPlaylist = release?.kind === 'Playlist';
  const playlists = releases.filter((r) => r.kind === 'Playlist');
  const byId = new Map((data?.tracks || []).map((t) => [t.id, t]));

  // ── Now playing: one player for the whole window, so music keeps going while you browse ──
  const player = useRef<HTMLAudioElement | null>(null);
  const [queue, setQueue] = useState<string[]>([]); // track ids; the one playing and what's next up
  const [nowId, setNowId] = useState<string | null>(null);
  const [nowSrc, setNowSrc] = useState('');
  const [queueOpen, setQueueOpen] = useState(false);
  const now = nowId ? byId.get(nowId) : undefined;
  useEffect(() => {
    const other = (e: Event) => e.target !== player.current && player.current?.pause(); // a song page's own player started
    document.addEventListener('play', other, true);
    return () => document.removeEventListener('play', other, true);
  }, []);
  const play = async (id: string) => {
    const t = byId.get(id);
    if (!t?.bounce) return;
    const b = t.bounce;
    setNowId(id);
    setNowSrc(`${fileUrl(b.space, b.path.split('/'))}?${lightAudio(b.path) ? 'preview&' : ''}t=${await getToken()}`);
  };
  const playAll = (ids: string[], start = ids[0]) => {
    const playable = ids.filter((i) => byId.get(i)?.bounce);
    if (!playable.length) return setMsg('Nothing to play yet: no bounces.');
    setQueue(playable);
    play(playable.includes(start) ? start : playable[0]);
  };
  const step = (by: number) => {
    const next = queue[queue.indexOf(nowId || '') + by];
    if (next) play(next);
  };
  const addNext = (id: string) => {
    if (!byId.get(id)?.bounce) return setMsg('That song has no bounce yet.');
    setQueue((q) => {
      const rest = q.filter((i) => i !== id);
      const at = rest.indexOf(nowId || '') + 1;
      return [...rest.slice(0, at), id, ...rest.slice(at)];
    });
    if (!nowId) play(id);
    setMsg(`${byId.get(id)!.title} is next up.`);
  };
  const addToPlaylist = (playlistId: string, id: string) => {
    const pl = releases.find((r) => r.id === playlistId);
    if (!pl) return;
    run(() =>
      api(`/api/tracks/release/${pl.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ items: [...(pl.items || []).filter((i) => i !== id), id] }),
      }),
    );
  };
  const newPlaylist = async (first?: string) => {
    const title = (await dialog.prompt('Name the playlist (e.g. march mixes):', '', { title: 'New playlist' }))?.trim();
    if (!title) return;
    run(async () => {
      const pl = await api('/api/tracks/release', { method: 'POST', body: JSON.stringify({ title, kind: 'Playlist' }) });
      if (first) await api(`/api/tracks/release/${pl.id}`, { method: 'PATCH', body: JSON.stringify({ items: [first] }) });
      if (!first) pickRelease(pl.id);
    });
  };
  const ownsIt = !!(release && me && (release.owner === me.username || release.owners?.includes(me.username) || me.admin));
  const listenOnly = !!(release && me && !ownsIt && !canEdit(release, me.username));
  const myInbox = (r: Release) => isInbox(r) && r.owner === me?.username;
  const { profiles } = useProfiles();
  const [ready, setReady] = useState<Readiness | null>(null);
  const [readyOpen, setReadyOpen] = useState(false);
  // Guided path off unless turned on (⋯ menu); the choice is remembered in this browser
  const [guided, setGuided] = useState(() => {
    try {
      return localStorage.getItem('sk_studio_guided') === 'on';
    } catch {
      return false;
    }
  });
  const guide = (on: boolean) => {
    setGuided(on);
    try {
      localStorage.setItem('sk_studio_guided', on ? 'on' : 'off');
    } catch {}
  };
  const [focus, setFocus] = useState<{ where: string; n: number } | null>(null);
  const artistBox = useRef<HTMLInputElement>(null);
  const goTo = (c: Readiness['checks'][number]) => {
    if (c.track) {
      setTrackId(c.track);
      setFocus({ where: whereFor(c), n: Date.now() });
    } else if (c.step === 'songs') addTrack();
    else if (c.step === 'artist') (setDetails(true), setTimeout(() => artistBox.current?.focus()));
    else setReadyOpen(true);
  };
  useEffect(() => {
    if (!release || NOT_MUSIC.includes(release.kind)) return setReady(null);
    api(`/api/tracks/release/${release.id}?ready`).then(setReady, () => setReady(null));
  }, [api, release?.id, data]); // eslint-disable-line react-hooks/exhaustive-deps
  const tracks = isPlaylist
    ? (release.items || []).flatMap((i) => byId.get(i) || [])
    : (data?.tracks || []).filter((t) => t.release === release?.id).sort((a, b) => a.n - b.n);
  const releaseOf = (t: Track) => releases.find((r) => r.id === t.release)!;
  const track = tracks.find((t) => t.id === trackId) || null;
  const pickRelease = (id: string) => {
    setReleaseId(id);
    setTrackId(null);
  };
  const run = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      setMsg(savedNote());
      await load();
    } catch (e) {
      setMsg((e as Error).message);
    }
  };

  const newRelease = () =>
    openWindow({
      id: 'new',
      title: 'New',
      icon: '/images/icons/file-32x32.png?v=2',
      appType: 'new',
      width: 460,
      height: 420,
      appProps: { kind: 'release' },
    });
  const scan = () =>
    run(async () => {
      const f: Found = await api(`/api/tracks/release/${release!.id}?scan`, { method: 'POST' });
      setTimeout(() => setMsg(foundText(f))); // after run() clears the message
    });

  // Drop files or folders on Tracks: they go into the release's folder (loose audio into Bounces, folders as they
  // are, so "Stems" / "Projects" folders land where the scan looks), then the folder is scanned.
  // A single folder dropped with no release selected (or on request) becomes a new release of its own.
  // Dropped on a project's cover (desktop): it opens and the files go into that project, same questions as inside it.
  const drop = async (e: React.DragEvent, onto?: Release) => {
    e.preventDefault();
    e.stopPropagation();
    setDragging(false);
    if (busy) return;
    const items = await droppedItems(e.dataTransfer); // reads the drop's entries before its first await
    if (!items.length) return;
    if (onto) {
      if (onto.kind === 'Playlist') return setMsg(`${onto.title} is a playlist: drop files on a project instead.`);
      if (me && !me.admin && onto.owner !== me.username && !onto.owners?.includes(me.username) && !canEdit(onto, me.username))
        return setMsg(`${onto.title} is listen only for you, so files can't go in it.`);
      pickRelease(onto.id);
    }
    // Loose songs: one quick question (new, or a new version of one already here?), then straight in
    const songsOnly = items.every((i) => !i.sub?.length && AUDIO.test(i.name));
    if (songsOnly && (onto || (!isPlaylist && !listenOnly))) return setAdding(items);
    const tops = new Set(items.map((i) => i.sub?.[0] ?? ''));
    const oneFolder = tops.size === 1 && !tops.has('') ? [...tops][0] : null;
    let target = onto || release;
    if (!target && !oneFolder)
      return setMsg("Drop these on a project's cover to file them in it, or drop one folder to make a new project.");
    if (
      !onto &&
      oneFolder &&
      (!release || (await dialog.confirm(`Make "${oneFolder}" a new project?`, { ok: 'New project', cancel: `Add to ${release.title}` })))
    ) {
      const space = uploadSpace();
      if (!space) return setMsg("You can't add files to any team space. Ask an admin for upload rights.");
      const name = folderSafe(oneFolder) || 'New release';
      try {
        target = await api('/api/tracks/release', {
          method: 'POST',
          body: JSON.stringify({ title: name, folder: { space: space.id, path: `Projects/${name}` }, setup: true }),
        });
      } catch (err) {
        return setMsg((err as Error).message);
      }
      items.forEach((i) => (i.sub = i.sub!.slice(1))); // the folder's contents go straight into the release folder
      pickRelease(target!.id);
    }
    if (target) await putInProject(items, target);
  };
  /** Files into a project's folder: loose songs into Bounces, folders as they are, and anything else where the
   * question below says (a shoot, artwork, stems...), then the folder is scanned. */
  const putInProject = async (items: UploadItem[], target: Release) => {
    let f: FileRef;
    try {
      f = await folderOf(target); // a project with no folder yet gets Projects/<title>
    } catch (err) {
      return setMsg((err as Error).message);
    }
    items.forEach((i) => !i.sub?.length && AUDIO.test(i.name) && (i.sub = ['Bounces']));
    const loose = items.filter((i) => !i.sub?.length);
    if (loose.length) {
      const sub = await new Promise<string | null>((done) => setRouting({ names: loose.map((i) => i.name), release: target, done }));
      setRouting(null);
      if (sub === null) return;
      loose.forEach((i) => (i.sub = sub ? sub.split('/') : []));
    }
    setBusy(true);
    try {
      const saved = await uploadFiles(getToken, f.space, f.path.split('/'), items, (s, n) =>
        setMsg(`Uploading ${items.length} file(s) to ${target!.title}... ${Math.round((s / n) * 100)}%`),
      );
      const found: Found = await api(`/api/tracks/release/${target.id}?scan`, { method: 'POST' });
      const footage = await addFootage(items, saved, target);
      await load();
      setMsg(`Uploaded ${items.length} file(s). ${foundText(found)}${footage ? ` ${footage} added to Footage.` : ''}`);
    } catch (err) {
      setMsg(`Upload stopped: ${(err as Error).message}`);
    } finally {
      setBusy(false);
    }
  };
  /** Clips and pictures dropped into Shoots (or a shoot's folder) become Shot footage; into Edits, Edited footage with
   * the file as its edit. A one-song project keeps them on the song's page, a bigger one on the whole project. */
  const addFootage = async (items: UploadItem[], saved: string[], target: Release) => {
    const made = items
      .map((i, n) => [i.sub?.[0], [target.folder!.path, ...(i.sub || []), saved[n]].join('/')] as const)
      .filter(([top, path]) => (top === 'Shoots' || top === 'Edits') && isFootage(path))
      .map(([, path]) => footageItem({ space: target.folder!.space, path }));
    return saveFootage(api, made, target);
  };
  const uploadSpace = () => {
    const spaces = (me?.spaces || []).filter((s) => s.online && s.id !== 'me' && ['upload', 'edit'].includes(s.rights));
    let last = '';
    try {
      last = localStorage.getItem('sk_new_space') || '';
    } catch {}
    return spaces.find((s) => s.id === last) || spaces[0];
  };
  /** A project's folder, made in a team space (Projects/<title>) if it has none yet. */
  const folderOf = async (r: Release): Promise<FileRef> => {
    if (r.folder) return r.folder;
    const space = uploadSpace();
    if (!space) throw new Error("You can't add files to any team space. Ask an admin for upload rights.");
    const x = await api(`/api/tracks/release/${r.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ folder: { space: space.id, path: `Projects/${folderSafe(r.title) || r.id}` }, setup: true }),
    });
    return x.folder;
  };
  /** Dropped or picked songs. New ones land in the open project (or New songs) titled by their file name;
   * a new version replaces the song's bounce. Everything else (album, BMI, links) comes later on the song's page. */
  const addSongs = async (items: UploadItem[], picks: (string | null)[], artists: string) => {
    setAdding(null);
    setBusy(true);
    try {
      const fresh = items.filter((_, i) => !picks[i]);
      if (fresh.length) {
        let target = release && !isPlaylist ? release : releases.find(myInbox);
        if (!target) {
          const space = uploadSpace();
          if (!space) throw new Error("You can't add files to any team space. Ask an admin for upload rights.");
          target = await api('/api/tracks/release', {
            method: 'POST',
            // Everyone has their own New songs folder, so keeping yours private never hides anyone else's songs
            body: JSON.stringify({
              title: `${INBOX} (${me!.username})`,
              kind: 'Folder',
              folder: { space: space.id, path: `Projects/${INBOX} (${me!.username})` },
              setup: true,
            }),
          });
        }
        const f = await folderOf(target!);
        await uploadFiles(getToken, f.space, [...f.path.split('/'), 'Bounces'], fresh, (s, n) =>
          setMsg(`Uploading ${fresh.length} song(s)... ${Math.round((s / n) * 100)}%`),
        );
        const found: Found = await api(`/api/tracks/release/${target!.id}?scan`, { method: 'POST' });
        if (artists) {
          const now: { tracks: Track[] } = await api('/api/tracks');
          for (const t of now.tracks.filter((t) => t.release === target!.id && !t.credits && found.added.includes(t.title)))
            await api(`/api/tracks/track/${t.id}`, { method: 'PATCH', body: JSON.stringify({ credits: `Artists: ${artists}` }) });
        }
        setTimeout(() => setMsg(`Added to ${target!.title}. ${foundText(found)}`));
      }
      for (const [i, id] of picks.entries()) {
        const t = id && byId.get(id);
        if (!t) continue;
        const f = await folderOf(releaseOf(t));
        const [saved] = await uploadFiles(getToken, f.space, [...f.path.split('/'), 'Bounces'], [items[i]], (s, n) =>
          setMsg(`Uploading the new version of ${t.title}... ${Math.round((s / n) * 100)}%`),
        );
        await api(`/api/tracks/track/${t.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ bounce: { space: f.space, path: `${f.path}/Bounces/${saved}` } }),
        });
        setTimeout(() => setMsg(`New version of ${t.title} added.`));
      }
    } catch (err) {
      setMsg(`Upload stopped: ${(err as Error).message}`);
    } finally {
      setBusy(false);
      load();
    }
  };
  /** A picked open-verse take becomes a song in New songs: the take as its bounce, who's on it in the credits.
   * No splits or Ledger rows: those are set when the song is published. */
  const pickVerse = async (v: Verse, s: VerseSlot) => {
    const target =
      releases.find(myInbox) ||
      (await api('/api/tracks/release', {
        method: 'POST',
        body: JSON.stringify({ title: `${INBOX} (${me!.username})`, kind: 'Folder' }),
      }));
    const t = await api('/api/tracks/track', { method: 'POST', body: JSON.stringify({ release: target.id, title: v.title }) });
    await api(`/api/tracks/track/${t.id}`, {
      method: 'PATCH',
      body: JSON.stringify({
        bounce: s.take,
        bpm: v.bpm,
        key: v.key,
        status: 'Recording',
        credits: `Artists: ${[v.by, s.by].filter((x, i, a) => x && a.indexOf(x) === i).join(', ')}\n${s.label}: ${s.by}`,
        notes: `From Open verses. Beat: ${v.beat.path}`,
      }),
    });
    await load();
    return t.id as string;
  };
  const addTrack = async () => {
    if (!release) return;
    const title = (await dialog.prompt('Track title:', '', { title: `Add a track to ${release.title}` }))?.trim();
    if (!title) return;
    run(async () => {
      const t = await api('/api/tracks/track', { method: 'POST', body: JSON.stringify({ release: release.id, title }) });
      setTrackId(t.id);
    });
  };
  const openFolder = () => {
    const parts = release!.folder!.path.split('/');
    openRef({
      kind: 'folder',
      title: parts[parts.length - 1],
      app: release!.folder!.space,
      dir: parts.slice(0, -1),
      name: parts[parts.length - 1],
    });
  };
  const patchRelease = (body: object) =>
    run(() => api(`/api/tracks/release/${release!.id}`, { method: 'PATCH', body: JSON.stringify(body) }));

  if (!data) return <div style={{ ...shell, padding: 16 }}>{msg || 'Loading...'}</div>;
  const done = tracks.filter((t) => t.status === 'Done').length;

  return (
    <div style={shell}>
      <div style={toolbar}>
        {release ? (
          <button style={button} onClick={() => pickRelease('')} title="Back to all projects">
            {narrow ? '◄' : '◄ Projects'}
          </button>
        ) : (
          <>
            <button
              style={{ ...button, fontWeight: 700 }}
              disabled={busy}
              onClick={() => songPicker.current?.click()}
              title="Or drop songs anywhere here. The file name becomes the title; the rest comes later."
            >
              <IconLabel icon="plus">Add songs...</IconLabel>
            </button>
            <button style={button} onClick={newRelease} title="An album, EP or single to gather songs into">
              New project...
            </button>
            {narrow ? (
              <MoreMenu title="More: playlists, all songs, open verses, footage, library">
                <MenuItem onClick={() => newPlaylist()}>New playlist...</MenuItem>
                <MenuItem onClick={() => window.dispatchEvent(new CustomEvent('sk:studio-tab', { detail: 'library' }))}>
                  Library (books, radio, archive)
                </MenuItem>
              </MoreMenu>
            ) : (
              <>
                <button style={button} onClick={() => newPlaylist()} title="Songs from any project, in your order">
                  New playlist...
                </button>
              </>
            )}
            {/* The three ways to look at the music: always visible, the one you're on pressed in */}
            <span style={{ display: 'inline-flex', marginLeft: 6 }}>
              {(
                [
                  ['', 'Projects', 'Every project as a cover'],
                  ['songs', 'All songs', 'Every song in one list: mixed, mastered, out, and what each needs next'],
                  ['content', 'Footage', 'The pictures and videos shot for each project, and what is left to edit or post'],
                ] as const
              ).map(([v, label, tip]) => (
                <button
                  key={v}
                  title={tip}
                  onClick={() => setView(v)}
                  style={{
                    ...button,
                    ...(view === v ? { fontWeight: 700, background: '#000', color: '#fff' } : {}),
                  }}
                >
                  {label}
                </button>
              ))}
            </span>
          </>
        )}
        {isPlaylist && !listenOnly && (
          <button style={button} onClick={() => setSharing(true)} title="Who can see this playlist, and who can edit it">
            {release.members ? `🔒 ${release.members.length + 1} people` : 'Everyone'}
            {listenersOf(
              release,
              profiles.map((p) => p.username),
            ).length
              ? `, ${
                  listenersOf(
                    release,
                    profiles.map((p) => p.username),
                  ).length
                } listening`
              : ''}
            ...
          </button>
        )}
        {listenOnly && (
          <span style={{ padding: '0 6px', opacity: 0.8 }} title="Owners add people under Can edit with the people button">
            🎧 {release!.title}: you can listen and comment. To add mixes or takes, ask{' '}
            {[release!.owner, ...(release!.owners || [])].filter(Boolean).join(' or ')} for Can edit.
          </span>
        )}
        {release && !listenOnly && !isPlaylist && (
          <>
            <button
              style={{ ...button, fontWeight: 700 }}
              disabled={busy}
              onClick={() => songPicker.current?.click()}
              title="Or drop songs here. The file name becomes the title."
            >
              <IconLabel icon="plus">Add songs...</IconLabel>
            </button>
            <span style={{ flex: 1 }} />
            {!narrow && (
              <button style={button} onClick={() => setSharing(true)} title="The project's owners, and who can see, edit or only listen">
                {release.members ? `🔒 ${release.members.length + 1}` : 'Everyone'}
                {listenersOf(
                  release,
                  profiles.map((p) => p.username),
                ).length
                  ? ` · ${
                      listenersOf(
                        release,
                        profiles.map((p) => p.username),
                      ).length
                    } listen`
                  : ''}
              </button>
            )}
            <MoreMenu title="More: add a track or files, scan, campaign, public page">
              <MenuItem on={details} onClick={() => setDetails((d) => !d)}>
                Details (kind, artists, writers, out date)
              </MenuItem>
              {ready && (
                <MenuItem onClick={() => setReadyOpen(true)} title="Everything it needs before it goes to your distributor">
                  Ready to release? {ready.ready}/{ready.of}
                </MenuItem>
              )}
              {release.folder ? (
                <MenuItem icon="external" onClick={openFolder}>
                  Open the folder
                </MenuItem>
              ) : (
                ownsIt && (
                  <MenuItem icon="link" onClick={() => setLinking(true)}>
                    Link a folder...
                  </MenuItem>
                )
              )}
              {narrow && (
                <MenuItem onClick={() => setSharing(true)}>
                  Who's on it ({release.members ? `${release.members.length + 1} people` : 'everyone'})...
                </MenuItem>
              )}
              <MenuItem icon="note" onClick={addTrack}>
                Add track (no file yet)...
              </MenuItem>
              <MenuItem icon="plus" disabled={busy || !release.folder} onClick={() => filePicker.current?.click()}>
                Add files (shoots, artwork, stems)...
              </MenuItem>
              {release.folder && (
                <MenuItem
                  icon="refresh"
                  disabled={busy}
                  onClick={scan}
                  title="Look for new bounces, projects, stems and artwork in the folder"
                >
                  Scan the folder
                </MenuItem>
              )}
              <MenuItem
                onClick={() => setCampaign(true)}
                title="Plan the singles and a 3-video campaign; pitches for radio, playlists and press"
              >
                Campaign...
              </MenuItem>
              <MenuItem on={guided} onClick={() => guide(!guided)}>
                Guided path
              </MenuItem>
              <MenuHead>Public</MenuHead>
              <MenuItem
                on={!!release.public}
                disabled={!!release.members}
                title="Announce it in the Welcome window visitors see (title, kind and release date only)"
                onClick={() => patchRelease({ public: !release.public })}
              >
                Announce publicly
              </MenuItem>
              {release.public && !release.members && (
                <MenuItem onClick={() => setPageSetup(true)} title="What the public page says: blurb and its story">
                  Public page...
                </MenuItem>
              )}
              {release.public && !release.members && release.slug && (
                <MenuItem icon="external" onClick={() => window.open(`/release/${release.slug}`, '_blank', 'noopener')}>
                  /release/{release.slug}
                </MenuItem>
              )}
            </MoreMenu>
          </>
        )}
      </div>
      {release && !listenOnly && !isPlaylist && details && (
        <div style={{ ...toolbar, borderTop: 'none' }}>
          <select value={release.kind} onChange={(e) => patchRelease({ kind: e.target.value })} style={input} title="Kind of project">
            {data.kinds
              .filter((k) => k !== 'Playlist')
              .map((k) => (
                <option key={k}>{k}</option>
              ))}
          </select>
          <input
            ref={artistBox}
            key={`artist-${release.id}`}
            list="sk-members"
            style={{ ...input, width: 140 }}
            defaultValue={release.artist || ''}
            placeholder="Artists"
            title="Who it's by, comma-separated. A member's name (or part of it, like hima) links to their profile."
            onBlur={(e) => e.target.value.trim() !== (release.artist || '') && patchRelease({ artist: e.target.value.trim() })}
          />
          <MemberOptions />
          <input
            key={`writers-${release.id}`}
            style={{ ...input, width: 140 }}
            defaultValue={(release.writers || []).map((w) => w.name).join(', ')}
            placeholder="Written by"
            title="Its songwriters, comma-separated (each song's BMI sheet starts with them)"
            onBlur={(e) => {
              const names = e.target.value
                .split(',')
                .map((n) => n.trim())
                .filter(Boolean);
              if (names.join(', ') === (release.writers || []).map((w) => w.name).join(', ')) return;
              // keep what's known about writers already listed (PRO, IPI, publisher)
              patchRelease({ writers: names.map((name) => release.writers?.find((w) => w.name === name) || { name, pro: 'BMI' }) });
            }}
          />
          <label title="Release date">
            Out{' '}
            <input type="date" value={release.date || ''} onChange={(e) => patchRelease({ date: e.target.value || null })} style={input} />
          </label>
        </div>
      )}
      {release && guided && ready && <GuidedStrip key={release.id} narrow={narrow} ready={ready} onGo={goTo} onHide={() => guide(false)} />}
      <div
        ref={box}
        style={{
          flex: 1,
          display: 'flex',
          minHeight: 0,
          gap: 4,
          padding: '0 2px',
          position: 'relative',
          outline: dragging ? '2px dashed #000' : undefined,
          outlineOffset: -2,
        }}
        onDragOver={(e) => {
          if (![...e.dataTransfer.types].includes('Files')) return;
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node) && setDragging(false)}
        onDrop={drop}
      >
        {!release && view === 'verses' ? (
          <OpenVerses
            me={me?.username}
            admin={me?.admin}
            space={uploadSpace}
            setMsg={setMsg}
            onPick={pickVerse}
            onOpenTrack={(id) => {
              const t = byId.get(id);
              if (!t) return setMsg('That song is gone from the tracker.');
              setView('');
              setReleaseId(t.release);
              setTrackId(t.id);
            }}
          />
        ) : !release && view === 'content' ? (
          <ContentBoard
            releases={releases}
            tracks={data.tracks}
            onSaveSong={(t, content) => run(() => api(`/api/tracks/track/${t.id}`, { method: 'PATCH', body: JSON.stringify({ content }) }))}
            onSaveProject={(r, content) =>
              run(() => api(`/api/tracks/release/${r.id}`, { method: 'PATCH', body: JSON.stringify({ content }) }))
            }
            canApprove={(r) => !!me && (me.admin || (r as Release).owner === me.username || !!(r as Release).owners?.includes(me.username))}
            onOpenSong={(t) => {
              setReleaseId(t.release);
              setTrackId(t.id);
            }}
          />
        ) : !release && view === 'songs' ? (
          <AllSongs
            tracks={data.tracks}
            releases={releases}
            onOpen={(t) => {
              setReleaseId(t.release);
              setTrackId(t.id);
            }}
            onStatus={(t, status) => run(() => api(`/api/tracks/track/${t.id}`, { method: 'PATCH', body: JSON.stringify({ status }) }))}
          />
        ) : !release ? (
          <Library
            releases={releases}
            tracks={data.tracks}
            me={me?.username}
            onOpen={pickRelease}
            onDropOn={narrow ? undefined : drop}
            onPlay={(r) =>
              playAll(
                r.kind === 'Playlist'
                  ? r.items || []
                  : data.tracks
                      .filter((t) => t.release === r.id)
                      .sort((a, b) => a.n - b.n)
                      .map((t) => t.id),
              )
            }
          />
        ) : (
          <div style={{ ...listBox, flex: track && !narrow ? '0 0 42%' : 1 }}>
            <ProjectPlayer
              release={release}
              tracks={tracks}
              isPlaylist={isPlaylist}
              listenOnly={listenOnly}
              nowId={nowId}
              openId={trackId}
              releaseOf={releaseOf}
              onPlay={(start, shuffle) => {
                const ids = tracks.map((x) => x.id);
                if (!shuffle) return playAll(ids, start);
                const mixed = [...ids].sort(() => Math.random() - 0.5);
                playAll(
                  mixed,
                  mixed.find((i) => byId.get(i)?.bounce),
                );
              }}
              onNext={addNext}
              onOpen={(id) => setTrackId(id === trackId ? null : id)}
              onRemove={(id) =>
                run(() =>
                  api(`/api/tracks/release/${release.id}`, {
                    method: 'PATCH',
                    body: JSON.stringify({ items: (release.items || []).filter((x) => x !== id) }),
                  }),
                )
              }
              onAdd={() => songPicker.current?.click()}
              onDetails={!listenOnly && !isPlaylist ? () => setDetails((d) => !d) : undefined}
              compact={!!track || narrow}
            />
            {!isPlaylist && (
              <ProjectFootage
                release={release}
                tracks={tracks}
                canEdit={!listenOnly}
                canApprove={!!me && (me.admin || release.owner === me.username || !!release.owners?.includes(me.username))}
                onChange={load}
              />
            )}
          </div>
        )}
        {track && (
          <TrackPage
            key={track.id}
            track={track}
            release={releaseOf(track)}
            playlists={playlists}
            projects={releases.filter((r) => r.kind !== 'Playlist')}
            onMove={(to) =>
              run(async () => {
                await api(`/api/tracks/track/${track.id}`, { method: 'PATCH', body: JSON.stringify({ release: to }) });
                setReleaseId(to);
              })
            }
            onAddToPlaylist={(pl) => (pl ? addToPlaylist(pl, track.id) : newPlaylist(track.id))}
            focus={focus}
            statuses={data.statuses}
            canRemove={!isPlaylist && ownsIt}
            overlay={narrow}
            onChange={load}
            onClose={() => setTrackId(null)}
            setMsg={setMsg}
          />
        )}
        {linking && release && (
          <FilePicker
            title={`Folder for ${release.title}`}
            mode="folder"
            onPick={(r) => {
              setLinking(false);
              if (r)
                run(async () => {
                  const x = await api(`/api/tracks/release/${release.id}`, { method: 'PATCH', body: JSON.stringify({ folder: r }) });
                  if (x.found) setTimeout(() => setMsg(foundText(x.found)));
                });
            }}
          />
        )}
        {pageSetup && release && (
          <PageSetup
            release={release}
            onSave={(body) => {
              setPageSetup(false);
              patchRelease(body);
            }}
            onClose={() => setPageSetup(false)}
          />
        )}
        <input
          ref={songPicker}
          type="file"
          multiple
          accept="audio/*,.wav,.aif,.aiff,.flac,.mp3,.m4a,.ogg"
          style={{ display: 'none' }}
          onChange={(e) => {
            const files = [...(e.target.files || [])];
            e.target.value = '';
            if (files.length) setAdding(files.map((file) => ({ file, name: file.name })));
          }}
        />
        <input
          ref={filePicker}
          type="file"
          multiple
          style={{ display: 'none' }}
          onChange={(e) => {
            const files = [...(e.target.files || [])];
            e.target.value = '';
            if (files.length && release)
              putInProject(
                files.map((file) => ({ file, name: file.name, sub: AUDIO.test(file.name) ? undefined : [] })),
                release,
              );
          }}
        />
        {routing && <WhereTo {...routing} />}
        {adding && (
          <AddSongs
            items={adding}
            tracks={data.tracks.filter((t) => releaseOf(t) && releaseOf(t).kind !== 'Playlist')}
            releaseOf={releaseOf}
            into={release && !isPlaylist ? release.title : INBOX}
            onAdd={addSongs}
            onClose={() => setAdding(null)}
          />
        )}
        {campaign && release && <Campaign release={release} tracks={tracks} full={narrow} onClose={() => setCampaign(false)} />}
        {readyOpen && release && (
          <ReadinessPanel release={release} ready={ready} onUpc={(upc) => patchRelease({ upc })} onClose={() => setReadyOpen(false)} />
        )}
        {sharing && release && (
          <MembersPicker
            title={`Who's on ${release.title}`}
            members={release.members}
            always={release.owner}
            listeners={listenersOf(
              release,
              profiles.map((p) => p.username),
            )}
            owners={ownsIt ? release.owners || [] : undefined}
            note="Everyone = every member. Pick people to keep it private (owners and admins always see it). Co-owner = decides who's on it, like you. Can edit = works on it. Can listen = play, comment and follow, but not change anything."
            onSave={(m, listeners, owners) =>
              patchRelease({
                members: m && m.filter((u) => u !== release.owner),
                listeners,
                // A listen-first project lists who can edit instead: everyone on it not set to Can listen
                ...(release.everyone === 'listen'
                  ? { editors: (m || profiles.map((p) => p.username)).filter((u) => !listeners.includes(u) && !owners.includes(u)) }
                  : {}),
                ...(ownsIt ? { owners } : {}),
              })
            }
            onClose={() => setSharing(false)}
          />
        )}
      </div>
      {now && (
        <div style={{ ...toolbar, flexDirection: 'column', alignItems: 'stretch', gap: 2, borderTop: '1px solid #808080' }}>
          <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
            <button style={button} disabled={queue.indexOf(now.id) <= 0} onClick={() => step(-1)} title="Previous">
              ⏮
            </button>
            <button style={button} disabled={queue.indexOf(now.id) >= queue.length - 1} onClick={() => step(1)} title="Next">
              ⏭
            </button>
            <b style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              ♪ {now.title} · <span style={{ fontWeight: 400 }}>{releaseOf(now)?.title}</span>
            </b>
            <button style={button} onClick={() => setQueueOpen((o) => !o)} title="What plays after this">
              Next up ({Math.max(0, queue.length - queue.indexOf(now.id) - 1)})
            </button>
            <button
              style={button}
              title="Stop and close the player"
              onClick={() => {
                player.current?.pause();
                setNowId(null);
                setQueue([]);
              }}
            >
              <RetroIcon name="close" />
            </button>
          </div>
          {queueOpen && (
            <div style={{ ...listBox, maxHeight: 110 }}>
              {queue.slice(queue.indexOf(now.id) + 1).map((id) => (
                <div key={id} style={{ display: 'flex', gap: 4, padding: '1px 6px', alignItems: 'center' }}>
                  <span style={{ flex: 1, cursor: 'pointer' }} onClick={() => play(id)} title="Play now">
                    {byId.get(id)?.title} <span style={{ color: '#666' }}>· {byId.get(id) && releaseOf(byId.get(id)!)?.title}</span>
                  </span>
                  <button style={rowButton} onClick={() => setQueue((q) => q.filter((x) => x !== id))} title="Take it out of Next up">
                    ✕
                  </button>
                </div>
              ))}
              {queue.indexOf(now.id) >= queue.length - 1 && <div style={{ padding: '1px 6px', color: '#666' }}>Nothing next up.</div>}
            </div>
          )}
          <audio ref={(el) => void (player.current = el)} src={nowSrc} autoPlay onEnded={() => step(1)} />
          <MediaControls media={player} src={nowSrc} />
        </div>
      )}
      <div style={statusBar}>
        {msg ||
          (release
            ? `${release.title} · ${tracks.length} track(s), ${done} done${release.date ? ` · out ${due(release.date)} (${release.date})` : ''}`
            : `${releases.length} project(s)`)}
      </div>
    </div>
  );
};

/** Every project as a cover card, newest first. Drop a folder anywhere on it to make a new project. */
const Library: React.FC<{
  releases: Release[];
  tracks: Track[];
  me?: string;
  onOpen: (id: string) => void;
  onPlay: (r: Release) => void;
  onDropOn?: (e: React.DragEvent, r: Release) => void; // desktop: drop files on a cover to put them in that project
}> = ({ releases, tracks, me, onOpen, onPlay, onDropOn }) => {
  const { getToken } = useAuth();
  const [over, setOver] = useState<string | null>(null);
  const [token, setToken] = useState('');
  useEffect(() => {
    getToken().then((x) => setToken(x || ''));
  }, [getToken]);
  if (!releases.length)
    return (
      <div style={{ ...listBox, flex: 1, padding: 16 }}>
        No songs yet. Drop your songs here (or click <b>Add songs...</b>): each file becomes a song named after it.
      </div>
    );
  const sorted = [...releases].sort((a, b) => (b.created || '').localeCompare(a.created || ''));
  return (
    <div
      style={{
        ...listBox,
        flex: 1,
        padding: 10,
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fill, minmax(140px, 1fr))',
        gap: 12,
        alignContent: 'start',
      }}
    >
      {sorted.map((r) => {
        const n = r.kind === 'Playlist' ? (r.items || []).length : tracks.filter((t) => t.release === r.id).length;
        const cover = r.cover && token ? `${fileUrl(r.cover.space, r.cover.path.split('/'))}?thumb&t=${token}` : '';
        return (
          <button
            key={r.id}
            onClick={() => onOpen(r.id)}
            title={onDropOn ? `Open ${r.title}, or drop files on it to add them` : `Open ${r.title}`}
            style={{ all: 'unset', cursor: 'pointer', display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0 }}
            onDragOver={
              onDropOn &&
              ((e) => {
                if (![...e.dataTransfer.types].includes('Files')) return;
                e.preventDefault();
                setOver(r.id);
              })
            }
            onDragLeave={onDropOn && ((e) => !e.currentTarget.contains(e.relatedTarget as Node) && setOver(null))}
            onDrop={
              onDropOn &&
              ((e) => {
                setOver(null);
                onDropOn(e, r);
              })
            }
          >
            <div
              style={{
                aspectRatio: '1',
                border: over === r.id ? '2px dashed #fff' : '2px outset #fff',
                background: over === r.id ? '#000' : cover ? `#000 url("${cover}") center / cover` : STATUS_COLORS.Mixing,
                color: '#fff',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                fontSize: 36,
                fontWeight: 700,
                position: 'relative',
              }}
            >
              {over === r.id ? (
                <span style={{ fontSize: 14, textAlign: 'center' }}>+ Drop to add to {r.title}</span>
              ) : (
                !cover && (r.kind === 'Playlist' ? '♫' : r.kind === 'Folder' ? '📁' : r.title.slice(0, 1).toUpperCase())
              )}
              <span
                role="button"
                title={`Play ${r.title}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onPlay(r);
                }}
                style={{
                  position: 'absolute',
                  right: 4,
                  bottom: 4,
                  fontSize: 12,
                  background: '#fff',
                  color: '#000',
                  border: '2px outset #fff',
                  padding: '1px 6px',
                }}
              >
                ▶
              </span>
            </div>
            <b style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {r.members ? '🔒 ' : ''}
              {r.title}
            </b>
            <span style={{ color: '#555' }}>
              {r.kind} · {n} track(s)
              {me && !canEdit(r, me) ? ' · listen only' : ''}
            </span>
          </button>
        );
      })}
    </div>
  );
};

/** A song's artists from its credits ("Artists: a, b"), else the project's. */
const artistsOf = (t: Track, r?: Release) => t.credits?.match(/^Artists?:\s*(.+)$/im)?.[1].trim() || r?.artist || '';

/** A project the way a streaming app shows an album: the cover, the title, Play and Shuffle, then the songs.
 * Tapping a song plays it from there; "Song" opens its page (versions, notes, links). */
const ProjectPlayer: React.FC<{
  release: Release;
  tracks: Track[];
  isPlaylist: boolean;
  listenOnly: boolean;
  nowId: string | null;
  openId: string | null;
  releaseOf: (t: Track) => Release;
  onPlay: (start?: string, shuffle?: boolean) => void;
  onNext: (id: string) => void;
  onOpen: (id: string) => void;
  onRemove: (id: string) => void;
  onAdd: () => void;
  onDetails?: () => void;
  compact: boolean;
}> = ({
  release: r,
  tracks,
  isPlaylist,
  listenOnly,
  nowId,
  openId,
  releaseOf,
  onPlay,
  onNext,
  onOpen,
  onRemove,
  onAdd,
  onDetails,
  compact,
}) => {
  const { getToken } = useAuth();
  const [token, setToken] = useState('');
  useEffect(() => {
    getToken().then((x) => setToken(x || ''));
  }, [getToken]);
  const cover = r.cover && token ? `${fileUrl(r.cover.space, r.cover.path.split('/'))}?thumb&t=${token}` : '';
  const playable = tracks.filter((t) => t.bounce).length;
  const size = compact ? 72 : 140;
  const year = r.date ? new Date(`${r.date}T12:00:00`) : null;
  const big: React.CSSProperties = { ...button, fontWeight: 700, fontSize: 13, padding: '4px 14px' };
  return (
    <div>
      <style>{`.sk-song:hover{background:rgba(128,128,128,.18)} .sk-song .sk-hov{display:none} .sk-song:hover .sk-hov{display:inline} .sk-song:hover .sk-num{display:none}`}</style>
      <div
        style={{
          display: 'flex',
          gap: compact ? 10 : 16,
          padding: compact ? 8 : 14,
          alignItems: 'flex-end',
          borderBottom: '1px solid #000',
        }}
      >
        <div
          style={{
            width: size,
            height: size,
            flex: 'none',
            border: '1px solid #000',
            background: cover ? `#000 url("${cover}") center / cover` : '#000',
            color: '#fff',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            fontSize: size / 2.6,
            fontWeight: 700,
          }}
        >
          {!cover && (isPlaylist ? '♫' : r.title.slice(0, 1).toUpperCase())}
        </div>
        <div style={{ minWidth: 0, flex: 1, display: 'flex', flexDirection: 'column', gap: compact ? 2 : 4 }}>
          <span style={{ fontSize: 10, textTransform: 'uppercase', letterSpacing: 1, opacity: 0.75 }}>
            {r.kind === 'Folder' ? 'Songs' : r.kind}
            {year
              ? ` · ${year > new Date() ? 'out ' + year.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : year.getFullYear()}`
              : ''}
          </span>
          <b style={{ fontSize: compact ? 16 : 24, lineHeight: 1.1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {r.title}
          </b>
          {!isPlaylist && r.artist && (
            <span style={{ overflow: 'hidden', whiteSpace: 'nowrap' }}>
              <ArtistLinks names={r.artist} />
            </span>
          )}
          <span style={{ opacity: 0.75 }}>
            {tracks.length} song{tracks.length === 1 ? '' : 's'}
            {playable < tracks.length ? ` · ${playable} to play` : ''}
            {onDetails && (
              <>
                {' · '}
                <a href="#" onClick={(e) => (e.preventDefault(), onDetails())} style={{ color: 'inherit' }}>
                  details
                </a>
              </>
            )}
          </span>
          <div style={{ display: 'flex', gap: 6, marginTop: compact ? 2 : 6, flexWrap: 'wrap' }}>
            <button style={big} disabled={!playable} onClick={() => onPlay()} title="Play every song, in order">
              ▶ Play
            </button>
            <button style={big} disabled={playable < 2} onClick={() => onPlay(undefined, true)} title="Play every song in a random order">
              ⤮ Shuffle
            </button>
          </div>
        </div>
      </div>
      {tracks.map((t, i) => {
        const playing = t.id === nowId;
        const by = isPlaylist ? releaseOf(t)?.title : artistsOf(t, r);
        return (
          <div
            key={t.id}
            className="sk-song"
            onClick={() => (t.bounce ? onPlay(t.id) : onOpen(t.id))}
            title={t.bounce ? `Play ${t.title}` : `${t.title} has no bounce yet: open it`}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              padding: '6px 8px',
              cursor: 'pointer',
              borderBottom: '1px solid rgba(128,128,128,.25)',
              ...(t.id === openId ? { outline: '1px solid #000', outlineOffset: -1 } : {}),
            }}
          >
            <span style={{ width: 22, textAlign: 'right', flex: 'none', opacity: t.bounce ? 1 : 0.5 }}>
              {playing ? (
                '🔊'
              ) : (
                <>
                  <span className="sk-num">{isPlaylist ? i + 1 : t.n}</span>
                  <span className="sk-hov">{t.bounce ? '▶' : '·'}</span>
                </>
              )}
            </span>
            <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
              <b
                style={{
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  textDecoration: playing ? 'underline' : undefined,
                }}
              >
                {t.title}
              </b>
              <span style={{ fontSize: 10, opacity: 0.7, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {by || (t.bounce ? '' : 'No bounce yet')}
                {t.earlier?.length ? `${by ? ' · ' : ''}${t.earlier.length + 1} versions` : ''}
              </span>
            </span>
            {t.status !== 'Done' && !compact && <StatusChip s={t.status} />}
            <span style={{ display: 'flex', gap: 2, flex: 'none' }} onClick={(e) => e.stopPropagation()}>
              {t.bounce && !compact && (
                <button style={rowButton} title="Play after the current song" onClick={() => onNext(t.id)}>
                  + Next up
                </button>
              )}
              <button style={rowButton} title="Its versions, notes, links and credits" onClick={() => onOpen(t.id)}>
                Song ›
              </button>
              {isPlaylist && !listenOnly && (
                <button style={rowButton} title="Take it off this playlist (the song itself stays)" onClick={() => onRemove(t.id)}>
                  ✕
                </button>
              )}
            </span>
          </div>
        );
      })}
      {!tracks.length && (
        <div style={{ padding: 16 }}>
          {isPlaylist ? (
            <>
              No songs yet. Open a song in any project and pick this playlist under <b>Add to playlist</b>.
            </>
          ) : listenOnly ? (
            'No songs here yet.'
          ) : (
            <>
              No songs yet. Drop your bounces here or{' '}
              <button style={button} onClick={onAdd}>
                Add songs...
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
};

/** Footage in a project folder: any video, and pictures from a shoot or an edit (not the cover or artwork). */
const isFootage = (path: string) => {
  const kind = fileKind(path);
  return kind === 'video' || (kind === 'image' && /(^|\/)(Shoots|Edits|Posted)\//.test(path));
};
/** One footage item for a file: anything in Edits or Posted counts as Edited (the file is the edit), the rest as Shot. */
const footageItem = (file: FileRef): ContentItem => {
  const edited = /(^|\/)(Edits|Posted)\//.test(file.path);
  const image = fileKind(file.path) === 'image';
  return {
    id: Math.random().toString(36).slice(2, 10),
    kind: image ? 'Photos' : edited ? 'Video' : 'Clip',
    title: file.path
      .split('/')
      .pop()!
      .replace(/\.[^.]+$/, ''),
    status: edited ? 'Edited' : 'Shot',
    file,
    edit: edited ? file : null,
    due: null,
  };
};
const fileKey = (f: FileRef | null | undefined) => (f ? `${f.space}/${f.path}` : '');
/** Saves new footage on the project: on its song when it has just one, else on the whole project. Skips files it has. */
const saveFootage = async (api: ReturnType<typeof useApi>, made: ContentItem[], target: Release) => {
  if (!made.length) return 0;
  const now: { releases: Release[]; tracks: Track[] } = await api('/api/tracks');
  const songs = now.tracks.filter((t) => t.release === target.id);
  const r = now.releases.find((x) => x.id === target.id);
  const have = new Set([...(r?.content || []), ...songs.flatMap((t) => t.content || [])].map((x) => fileKey(x.file)));
  const fresh = made.filter((x) => !have.has(fileKey(x.file)));
  if (!fresh.length) return 0;
  const owner = songs.length === 1 ? songs[0] : r;
  await api(songs.length === 1 ? `/api/tracks/track/${songs[0].id}` : `/api/tracks/release/${target.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ content: [...(owner?.content || []), ...fresh] }),
  });
  return fresh.length;
};

/** Under a project's songs: its whole-project footage, and any videos sitting in its folder that Footage doesn't list
 * yet (added from Files, dropped as a folder, or uploaded before footage was tracked), with one click to add them. */
const ProjectFootage: React.FC<{
  release: Release;
  tracks: Track[];
  canEdit: boolean;
  canApprove: boolean;
  onChange: () => void;
}> = ({ release, tracks, canEdit, canApprove, onChange }) => {
  const api = useApi();
  const [loose, setLoose] = useState<FileRef[]>([]);
  const [note, setNote] = useState('');
  const listed = [...(release.content || []), ...tracks.flatMap((t) => t.content || [])].map((x) => fileKey(x.file));
  const listedKey = listed.join('|');
  useEffect(() => {
    const f = release.folder;
    if (!f) return setLoose([]);
    let gone = false;
    const have = new Set(listedKey.split('|'));
    const found: FileRef[] = [];
    // The project folder and three levels down (Shoots/<day>/<camera>), skipping where songs and sessions live
    const walk = async (path: string, depth: number): Promise<void> => {
      const d: { entries: { name: string; isDir: boolean }[] } = await api(
        `/api/files/${f.space}/${path.split('/').map(encodeURIComponent).join('/')}?list`,
      ).catch(() => ({ entries: [] }));
      for (const e of d.entries) {
        const p = `${path}/${e.name}`;
        if (e.isDir) {
          if (depth < 3 && !/^(Bounces|Stems|Projects|Artwork|\.)/.test(e.name)) await walk(p, depth + 1);
        } else if (isFootage(p.slice(f.path.length + 1)) && !have.has(`${f.space}/${p}`)) found.push({ space: f.space, path: p });
      }
    };
    walk(f.path, 0).then(() => !gone && setLoose(found));
    return () => {
      gone = true;
    };
  }, [api, release.folder, listedKey]);
  const addLoose = async () => {
    try {
      const n = await saveFootage(api, loose.map(footageItem), release);
      setNote(`${n} added to Footage${tracks.length === 1 ? ` on ${tracks[0].title}` : ''}.`);
      onChange();
    } catch (e) {
      setNote((e as Error).message);
    }
  };
  const songsWith = tracks.filter((t) => t.content?.length);
  if (!loose.length && !release.content?.length && !songsWith.length && !note) return null;
  return (
    <div style={{ borderTop: '1px solid #000', padding: 6, display: 'flex', flexDirection: 'column', gap: 4 }}>
      <b style={{ fontSize: 14 }}>Footage</b>
      {!!loose.length && canEdit && (
        <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
          <span>
            {loose.length} {loose.length === 1 ? 'file' : 'files'} in the project folder {loose.length === 1 ? "isn't" : "aren't"} in
            Footage yet (
            {loose
              .slice(0, 3)
              .map((x) => x.path.split('/').pop())
              .join(', ')}
            {loose.length > 3 ? ', ...' : ''}).
          </span>
          <button style={{ ...button, fontWeight: 700 }} onClick={addLoose}>
            Add {loose.length === 1 ? 'it' : 'them'}
          </button>
        </div>
      )}
      {note && <span>{note}</span>}
      <FootageGrid
        size={120}
        items={[
          ...(release.content || []).map((item) => ({ item })),
          ...tracks.flatMap((t) => (t.content || []).map((item) => ({ item, song: t.title }))),
        ]}
      />
      {/* Each song's footage is moved along on its page (Song ›); the project's own here, folded away */}
      {(!!release.content?.length || tracks.length !== 1) && (
        <details>
          <summary style={{ cursor: 'pointer' }}>
            Footage for the whole project: add, move along (shoot, edit, OK, post)
            {songsWith.length ? ". A song's own footage is on its page (Song ›)" : ''}
          </summary>
          <ContentList
            items={release.content || []}
            readOnly={!canEdit}
            folder={release.folder}
            canApprove={canApprove}
            onSave={(content) =>
              api(`/api/tracks/release/${release.id}`, { method: 'PATCH', body: JSON.stringify({ content }) }).then(onChange, (e) =>
                setNote((e as Error).message),
              )
            }
          />
        </details>
      )}
    </div>
  );
};

const AUDIO = /\.(wav|aiff?|flac|mp3|m4a|ogg)$/i;
const INBOX = 'New songs'; // where dropped songs wait until they find their album
/** Projects that aren't music releases: no ISRC, splits or release-day checks. */
const NOT_MUSIC = ['Folder', 'Playlist', 'Video', 'Photos'];
const isInbox = (r: Release) => r.kind === 'Folder' && r.title.startsWith(INBOX);
/** Same rule as canEditRelease on the server (owners and admins aside). */
const canEdit = (r: Release, me: string) =>
  r.owner === me || !!r.owners?.includes(me) || !!r.editors?.includes(me) || (r.everyone !== 'listen' && !r.listeners?.includes(me));
/** Who only listens: for a listen-first project, everyone on it who isn't an owner or editor. */
const listenersOf = (r: Release, all: string[]) =>
  r.everyone === 'listen'
    ? (r.members || all).filter((u) => u !== r.owner && !r.owners?.includes(u) && !r.editors?.includes(u))
    : r.listeners || [];
const folderSafe = (name: string) =>
  name
    .replace(/[<>:"|?*\\/\x00-\x1f]/g, '')
    .trim()
    .replace(/[. ]+$/, '');
/** A master ("Keep Going master 2.wav", "mastered") rather than a mix: the two are only ever compared with their own kind. */
const isMasterFile = (path: string) => /\bmaster(ed)?\b/i.test(path.split('/').pop() || '');
/** "03 Summer Nights v2 (master).wav" -> "summernights": to guess which song a new version belongs to. */
const songKey = (name: string) =>
  name
    .replace(/\.[^.]+$/, '')
    .replace(/\s\(\d{1,2}\)$/, '') // "Song (2).wav": a second upload under the same name
    .toLowerCase()
    .replace(/\b(take|alt|attempt|mix|bounce|master(?:ed)?)[\s#.-]*\d{1,3}\b/g, (m, _w, _at, all) =>
      /[a-z]/.test(all.replace(m, '')) ? ' ' : m,
    )
    .replace(/^\d{1,2}[\s._-]+/, '')
    .replace(/\b(v\d+|version\s*\d+|final|master(ed)?|mix(ed)?|rough|demo|bounce|redo(ne)?|revised|revision|fixed|updated)\b/g, '')
    .replace(/[^a-z0-9]/g, '');

/** The one question when songs come in: new songs, or a new version of one already here (and which)? */
const AddSongs: React.FC<{
  items: UploadItem[];
  tracks: Track[];
  releaseOf: (t: Track) => Release;
  into: string;
  onAdd: (items: UploadItem[], picks: (string | null)[], artists: string) => void;
  onClose: () => void;
}> = ({ items, tracks, releaseOf, into, onAdd, onClose }) => {
  const guess = (name: string) => {
    const k = songKey(name);
    return (k && tracks.find((t) => songKey(t.title) === k)?.id) || '';
  };
  const guesses = items.map((i) => guess(i.name));
  const [update, setUpdate] = useState(guesses.some(Boolean));
  const [picks, setPicks] = useState<string[]>(guesses);
  const [artists, setArtists] = useState(() => {
    try {
      return localStorage.getItem('sk_song_artists') || '';
    } catch {
      return '';
    }
  });
  const sorted = [...tracks].sort((a, b) => a.title.localeCompare(b.title));
  const go = () => {
    try {
      localStorage.setItem('sk_song_artists', artists.trim());
    } catch {}
    onAdd(items, update ? picks.map((p) => p || null) : items.map(() => null), artists.trim());
  };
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
      <div style={{ width: 'min(460px, 96%)', background: '#fff', border: '2px outset #fff' }}>
        <div style={{ background: '#000', color: '#fff', fontWeight: 700, padding: '3px 6px' }}>
          Add {items.length} song{items.length === 1 ? '' : 's'}
        </div>
        <div style={{ padding: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
          <label style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <input type="radio" checked={!update} onChange={() => setUpdate(false)} />
            New song{items.length === 1 ? '' : 's'}
          </label>
          <label style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <input type="radio" checked={update} disabled={!tracks.length} onChange={() => setUpdate(true)} />A new version of a song
            already here
          </label>
          {update ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 3, maxHeight: 200, overflow: 'auto' }}>
              {items.map((it, i) => (
                <div key={i} style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                  <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={it.name}>
                    {it.name}
                  </span>
                  <select
                    style={{ ...input, maxWidth: 220 }}
                    value={picks[i]}
                    onChange={(e) => setPicks(picks.map((p, j) => (j === i ? e.target.value : p)))}
                  >
                    <option value="">(a new song)</option>
                    {sorted.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.title} · {releaseOf(t)?.title}
                      </option>
                    ))}
                  </select>
                </div>
              ))}
            </div>
          ) : (
            <div style={{ color: '#555' }}>
              Each one is named after its file and goes into <b>{into}</b>. Album, credits and release details come later on the song's
              page.
            </div>
          )}
          {(!update || picks.some((p) => !p)) && (
            <label style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
              Artists
              <input
                style={{ ...input, flex: 1 }}
                value={artists}
                onChange={(e) => setArtists(e.target.value)}
                placeholder="e.g. Hima, Prince"
                onKeyDown={(e) => e.key === 'Enter' && go()}
              />
            </label>
          )}
          <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
            <button style={{ ...button, fontWeight: 700 }} onClick={go}>
              Add
            </button>
            <button style={button} onClick={onClose}>
              Cancel
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

/** Where a project's non-song files can go: its fixed subfolders (see RELEASE_SUBFOLDERS on the server). */
const DESTINATIONS: [string, string][] = [
  ['Shoots', 'From a shoot (raw photos or video)'],
  ['Edits', 'Edited photos or video'],
  ['Posted', 'What went out (posted)'],
  ['Shows', 'From a show'],
  ['Events', 'From an event or listening party'],
  ['Artwork', 'Artwork (cover, visuals)'],
  ['Stems', 'Stems'],
  ['Projects', 'Session files (Ableton, FL Studio)'],
  ['Bounces', 'A mix or master'],
  ['', 'Just the project folder'],
];
/** The likely answer from the file names: video, RAW and HEIC from a shoot, DAW sets as session files, images as artwork. */
const guessWhere = (names: string[]) => {
  const ext = (n: string) => n.split('.').pop()!.toLowerCase();
  if (names.every((n) => /^(als|flp|ptx|logicx|rpp|cpr|band|zip)$/.test(ext(n)))) return 'Projects';
  if (names.some((n) => /^(mov|mp4|m4v|cr2|cr3|nef|arw|raf|dng|orf|rw2|heic)$/.test(ext(n)))) return 'Shoots';
  if (names.every((n) => /^(png|psd|jpg|jpeg|webp|gif|svg|ai)$/.test(ext(n)))) return 'Artwork';
  return '';
};

/** Asks once per batch what the files are, so they land in the right folder (or a play's own folder). */
const WhereTo: React.FC<{ names: string[]; release: Release; done: (sub: string | null) => void }> = ({ names, release, done }) => {
  const api = useApi();
  const [where, setWhere] = useState(() => guessWhere(names));
  // Plays and events of this project that have their own folder (made by New... or the Board's calendar)
  const [plays, setPlays] = useState<{ id: string; kind: string; title: string; start: string; folder: FileRef }[]>([]);
  useEffect(() => {
    api('/api/timeline').then(
      (d: {
        items: { id: string; kind: string; title: string; start: string; release?: string; folder?: FileRef | null; source?: string }[];
      }) =>
        setPlays(
          d.items
            .filter((e) => !e.source && e.release === release.id && e.folder?.path.startsWith(`${release.folder!.path}/`))
            .map((e) => ({ ...e, folder: e.folder! }))
            .sort((a, b) => b.start.localeCompare(a.start)),
        ),
      () => {},
    );
  }, [api, release]);
  const opt = (value: string, text: string) => (
    <label key={value} style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
      <input type="radio" checked={where === value} onChange={() => setWhere(value)} />
      {text}
    </label>
  );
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
      <div style={{ width: 'min(420px, 96%)', maxHeight: '96%', overflow: 'auto', background: '#fff', border: '2px solid #000' }}>
        <div style={{ background: '#000', color: '#fff', fontWeight: 700, padding: '3px 6px' }}>
          What {names.length === 1 ? `is ${names[0]}` : `are these ${names.length} files`}?
        </div>
        <div style={{ padding: 8, display: 'flex', flexDirection: 'column', gap: 4 }}>
          {plays.length > 0 && <b>For a play</b>}
          {plays.map((p) => opt(p.folder.path.slice(release.folder!.path.length + 1), `${p.kind}: ${p.title} (${p.start.slice(5)})`))}
          {plays.length > 0 && <b style={{ marginTop: 4 }}>Or</b>}
          {DESTINATIONS.map(([v, t]) => opt(v, t))}
          <div style={{ color: '#555' }}>
            They go in {release.folder!.path}
            {where ? `/${where}` : ''}.
          </div>
          <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
            <button style={{ ...button, fontWeight: 700 }} onClick={() => done(where)}>
              Upload
            </button>
            <button style={button} onClick={() => done(null)}>
              Cancel
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

const STREAMING = LINKS.slice(LINKS.findIndex(([k]) => k === 'spotify')).map(([k]) => k);
const STEPS = ['To finish', 'To mix', 'To master', 'Ready to drop', 'Out'] as const;
/** Where a song is: mixed once it's at Mastering, mastered at Done, out once it streams or its release day has passed. */
const songStage = (t: Track, r?: Release) => {
  const mixed = ['Mastering', 'Done'].includes(t.status);
  const mastered = t.status === 'Done';
  const streams = STREAMING.some((k) => t.links?.[k]);
  const dropped = !!r?.date && !NOT_MUSIC.includes(r.kind) && daysUntil(r.date) <= 0;
  const out = streams || (mastered && dropped);
  const step: (typeof STEPS)[number] = out
    ? 'Out'
    : mastered
      ? 'Ready to drop'
      : mixed
        ? 'To master'
        : t.status === 'Mixing'
          ? 'To mix'
          : 'To finish';
  return { mixed, mastered, out, step };
};

/** Every song from every project, with mixed / mastered / out ticks and what it needs next, so the team sees the work. */
const AllSongs: React.FC<{
  tracks: Track[];
  releases: Release[];
  onOpen: (t: Track) => void;
  onStatus: (t: Track, status: string) => void;
}> = ({ tracks, releases, onOpen, onStatus }) => {
  const [step, setStep] = useState('');
  const [q, setQ] = useState('');
  const rel = new Map(releases.map((r) => [r.id, r]));
  const rows = tracks
    .filter((t) => rel.has(t.release) && rel.get(t.release)!.kind !== 'Playlist')
    .map((t) => ({ t, r: rel.get(t.release)!, ...songStage(t, rel.get(t.release)) }));
  const count = (s: string) => rows.filter((x) => x.step === s).length;
  const shown = rows
    .filter((x) => (!step || x.step === step) && (!q || `${x.t.title} ${x.r.title}`.toLowerCase().includes(q.toLowerCase())))
    .sort((a, b) => STEPS.indexOf(a.step) - STEPS.indexOf(b.step) || a.r.title.localeCompare(b.r.title) || a.t.n - b.t.n);
  const tick = (on: boolean, title: string, set?: () => void) => (
    <td style={{ ...td, textAlign: 'center' }} onClick={(e) => e.stopPropagation()}>
      <input type="checkbox" checked={on} disabled={!set} onChange={set} title={title} />
    </td>
  );
  return (
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>
      <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', alignItems: 'center' }}>
        {['', ...STEPS].map((s) => (
          <button
            key={s}
            style={{ ...button, ...(step === s ? { border: '2px inset #fff', fontWeight: 700 } : {}) }}
            onClick={() => setStep(s)}
          >
            {s || 'All'} ({s ? count(s) : rows.length})
          </button>
        ))}
        <input
          style={{ ...input, marginLeft: 'auto', width: 140 }}
          placeholder="Find a song"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
      </div>
      <div style={{ ...listBox, flex: 1 }}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead>
            <tr>
              {['Song', 'Project', 'Status', 'Mixed', 'Mastered', 'Out', 'Next'].map((h) => (
                <th key={h} style={th}>
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {shown.map(({ t, r, mixed, mastered, out, step: s }) => (
              <tr key={t.id} onClick={() => onOpen(t)} title={`Open ${t.title}`} style={{ cursor: 'pointer' }}>
                <td style={{ ...td, fontWeight: 700 }}>
                  {t.title}
                  {t.bounce ? ' ♪' : ''}
                </td>
                <td style={td}>{r.title}</td>
                <td style={td}>
                  <StatusChip s={t.status} />
                </td>
                {tick(mixed, mixed ? 'Mixed (untick: back to Mixing)' : 'Tick when the mix is done: moves it to Mastering', () =>
                  onStatus(t, mixed ? 'Mixing' : 'Mastering'),
                )}
                {tick(mastered, mastered ? 'Mastered (untick: back to Mastering)' : 'Tick when the master is done: moves it to Done', () =>
                  onStatus(t, mastered ? 'Mastering' : 'Done'),
                )}
                {tick(
                  out,
                  out ? 'Out: it has a streaming link or its release day has passed' : 'Open the song and add its Spotify (or other) link',
                )}
                <td style={{ ...td, fontWeight: s === 'Out' ? 400 : 700 }}>{s === 'Out' ? 'Out ✓' : s}</td>
              </tr>
            ))}
            {!shown.length && (
              <tr>
                <td style={td} colSpan={7}>
                  {rows.length ? 'No songs here.' : 'No songs yet. Drop your songs here, or click Add songs.'}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
};

/** Shown in the status bar after every change, so saving on click-away is never silent. */
const savedNote = () => `Saved ✓ ${new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;

const StatusChip: React.FC<{ s: string }> = ({ s }) => (
  <span style={{ background: STATUS_COLORS[s] || '#808080', color: '#fff', padding: '0 5px', fontSize: 10, whiteSpace: 'nowrap' }}>
    {s}
  </span>
);

/** One song: bounce player, project check-out state, stems, links, credits, notes, deadline, history. */
const TrackPage: React.FC<{
  track: Track;
  release: Release;
  statuses: string[];
  canRemove: boolean;
  overlay: boolean; // narrow window: cover the track list instead of sitting beside it
  onChange: () => void;
  onClose: () => void;
  setMsg: (m: string) => void;
  focus?: { where: string; n: number } | null; // from the guided strip's Go
  playlists: Release[];
  onAddToPlaylist: (playlistId: string) => void; // '' = a new playlist
  projects: Release[];
  onMove: (releaseId: string) => void;
}> = ({
  track: t,
  release,
  statuses,
  canRemove,
  overlay,
  onChange,
  onClose,
  setMsg,
  focus,
  playlists,
  onAddToPlaylist,
  projects,
  onMove,
}) => {
  const api = useApi();
  const openRef = useOpenRef();
  const { openWindow } = useWindowManager();
  const { getToken } = useAuth();
  const [draft, setDraft] = useState(t);
  const [picking, setPicking] = useState<null | 'bounce' | 'project' | 'stems'>(null);
  const [token, setToken] = useState('');
  const [versions, setVersions] = useState<{ name: string; modified: string }[]>([]);
  const [notes, setNotes] = useState<Comment[]>([]); // the notesheet of the version playing
  const [comparing, setComparing] = useState<string | null>(null); // the earlier bounce playing in place of the current one
  // A/B: swap what the player plays, keeping the moment in the song and whether it was playing
  const abSwitch = (src: string) => {
    const el = media.current;
    if (!el) return;
    const at = el.currentTime;
    const playing = !el.paused || at === 0; // from the start: just play it
    el.src = src;
    el.addEventListener(
      'loadedmetadata',
      () => {
        el.currentTime = Math.min(at, el.duration || at);
        if (playing) el.play();
      },
      { once: true },
    );
  };
  const [project, setProject] = useState<ProjectInfo | null>(null);
  const [bmiOpen, setBmiOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const { me } = useMe();
  const syncKit = async () => {
    try {
      const l = await api('/api/links', {
        method: 'POST',
        body: JSON.stringify({ space: t.stems!.space, path: t.stems!.path, days: 30, download: true }),
      });
      const list = (rows: { name: string; share: number }[] | undefined, extra: (r: any) => string) =>
        (rows || []).map((r) => `${r.name} (${extra(r)}) ${r.share}%`).join(', ');
      const text = [
        `"${t.title}"${release.artist ? ` by ${release.artist}` : ''}`,
        [t.bpm && `${t.bpm} BPM`, t.key, t.explicit === true ? 'Explicit' : t.explicit === false ? 'Clean' : '']
          .filter(Boolean)
          .join(' · '),
        t.bmi?.isrc && `ISRC ${t.bmi.isrc}`,
        t.bmi?.writers.length && `Writers: ${list(t.bmi.writers, (w) => w.pro)}`,
        t.master?.splits.length && `Master: ${list(t.master.splits, (r) => r.role)}`,
        `Stems: ${location.origin}${l.url} (download link, works for 30 days)`,
      ]
        .filter(Boolean)
        .join('\n');
      await navigator.clipboard.writeText(text).then(
        () => setMsg('Sync kit copied: paste it into the pitch.'),
        () => dialog.alert(text, { title: 'Sync kit' }),
      );
    } catch (e) {
      setMsg((e as Error).message);
    }
  };
  const page = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!focus) return;
    if (focus.where === 'bmi') return setBmiOpen(true);
    setTimeout(() => page.current?.querySelector(`[data-step="${focus.where}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }));
  }, [focus]);
  const media = useRef<HTMLMediaElement | null>(null);
  useEffect(() => setComparing(null), [t.id, t.bounce?.path]);

  useEffect(() => setDraft(t), [t]);
  useEffect(() => {
    getToken().then((x) => setToken(x || ''));
  }, [getToken, t.bounce?.path]);
  useEffect(() => {
    setVersions([]);
    if (t.bounce) api(`${fileUrl(t.bounce.space, t.bounce.path.split('/'))}?versions`).then(setVersions, () => {});
  }, [api, t.bounce?.space, t.bounce?.path]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    setProject(null);
    if (t.project)
      api(`/api/projects?space=${encodeURIComponent(t.project.space)}&path=${encodeURIComponent(t.project.path)}`).then(
        setProject,
        () => {},
      );
  }, [api, t.project?.space, t.project?.path]); // eslint-disable-line react-hooks/exhaustive-deps

  const save = async (body: Partial<Track> | { follow: boolean }) => {
    try {
      await api(`/api/tracks/track/${t.id}`, { method: 'PATCH', body: JSON.stringify(body) });
      setMsg(savedNote());
      onChange();
    } catch (e) {
      setMsg((e as Error).message);
    }
  };
  // Text fields save when you leave them, only if they changed
  const text = (k: 'title' | 'bpm' | 'key' | 'credits' | 'notes') => ({
    value: draft[k],
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setDraft({ ...draft, [k]: e.target.value }),
    onBlur: () => draft[k] !== t[k] && save({ [k]: draft[k] }),
  });
  const openFolder = (r: FileRef) => {
    const parts = r.path.split('/');
    openRef({ kind: 'folder', title: parts[parts.length - 1], app: r.space, dir: parts.slice(0, -1), name: parts[parts.length - 1] });
  };
  const bounceSrc = t.bounce && token ? `${fileUrl(t.bounce.space, t.bounce.path.split('/'))}?t=${token}` : '';

  return (
    <div
      ref={page}
      style={{
        ...listBox,
        flex: 1,
        background: '#fff',
        padding: 8,
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        ...(overlay ? { position: 'absolute', inset: 0, zIndex: 5 } : {}),
      }}
    >
      <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
        <input
          style={{ ...input, width: 34 }}
          type="number"
          min={1}
          value={draft.n}
          onChange={(e) => setDraft({ ...draft, n: Number(e.target.value) })}
          onBlur={() => draft.n !== t.n && save({ n: draft.n })}
          title="Track number"
        />
        <input style={{ ...input, flex: 1, fontWeight: 700, fontSize: 13 }} {...text('title')} />
        <button
          style={button}
          onClick={() => openSession(openWindow, t.id)}
          title="This song's recording sessions in Foundry: tempo, key, vocal checklist, lyrics"
        >
          Session
        </button>
        <button style={button} onClick={onClose} title="Close the track page">
          <RetroIcon name="close" />
        </button>
      </div>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
        Status
        <select value={t.status} onChange={(e) => save({ status: e.target.value })} style={input}>
          {statuses.map((s) => (
            <option key={s}>{s}</option>
          ))}
        </select>
        BPM <input style={{ ...input, width: 44 }} {...text('bpm')} />
        Key <input style={{ ...input, width: 60 }} placeholder="e.g. F#m" {...text('key')} />
        Due
        <input type="date" value={t.deadline || ''} onChange={(e) => save({ deadline: e.target.value || null })} style={input} />
        <label
          style={{ display: 'flex', gap: 3, alignItems: 'center' }}
          title="Get notified about status changes, new bounces and the deadline"
        >
          <input type="checkbox" checked={t.following} onChange={(e) => save({ follow: e.target.checked })} />
          Follow
        </label>
        <select
          style={input}
          value=""
          title="Put this song on a playlist (it stays in this project too)"
          onChange={(e) => onAddToPlaylist(e.target.value === 'new' ? '' : e.target.value)}
        >
          <option value="" disabled>
            Add to playlist...
          </option>
          {playlists.map((p) => (
            <option key={p.id} value={p.id} disabled={p.items?.includes(t.id)}>
              {p.title}
              {p.items?.includes(t.id) ? ' ✓' : ''}
            </option>
          ))}
          <option value="new">New playlist...</option>
        </select>
        <select
          style={input}
          value=""
          title="Move this song into an album, EP or single (its files stay where they are)"
          onChange={(e) => e.target.value && onMove(e.target.value)}
        >
          <option value="" disabled>
            Move to project...
          </option>
          {projects
            .filter((p) => p.id !== release.id)
            .map((p) => (
              <option key={p.id} value={p.id}>
                {p.title} ({p.kind})
              </option>
            ))}
        </select>
      </div>

      <Section title="Current bounce" step="bounce">
        {t.bounce ? (
          <>
            <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
              <b style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {t.bounce.path.split('/').pop()}
              </b>
              <button
                style={button}
                onClick={() => {
                  const parts = t.bounce!.path.split('/');
                  openWindow({
                    id: `preview-${t.bounce!.space}-${t.bounce!.path}`,
                    title: parts[parts.length - 1],
                    icon: '/images/icons/media-player-16x16.png?v=2',
                    appType: 'file-preview',
                    appProps: {
                      app: t.bounce!.space,
                      dir: parts.slice(0, -1),
                      name: parts[parts.length - 1],
                      siblings: [parts[parts.length - 1]],
                    },
                    width: 720,
                    height: 520,
                  });
                }}
                title="Waveform with timestamped comments"
              >
                <IconLabel icon="chat">Comments...</IconLabel>
              </button>
              <button style={button} onClick={() => setShareOpen(true)} title="A link to listen without an account, or send it in Messages">
                <IconLabel icon="link">Share...</IconLabel>
              </button>
              <button style={button} onClick={() => setPicking('bounce')}>
                Change...
              </button>
            </div>
            {shareOpen && (
              <ShareDialog
                item={
                  {
                    kind: 'file',
                    title: t.bounce.path.split('/').pop(),
                    app: t.bounce.space,
                    dir: t.bounce.path.split('/').slice(0, -1),
                    name: t.bounce.path.split('/').pop(),
                  } as Ref
                }
                onClose={(sent) => {
                  setShareOpen(false);
                  if (sent) setMsg(`Sent ${t.title} to ${sent}.`);
                }}
              />
            )}
            {bounceSrc && fileKind(t.bounce.path) === 'audio' && (
              <>
                <audio ref={(el) => void (media.current = el)} src={bounceSrc} preload="metadata" />
                <MediaControls media={media} src={bounceSrc} />
                {/* The notesheet follows the version playing: A/B to an earlier one and its notes come up */}
                {(() => {
                  const on = t.earlier?.find((e) => e.path === comparing) || t.bounce;
                  return (
                    <div style={{ display: 'flex', flexDirection: 'column', border: '1px solid #000', marginTop: 4 }}>
                      <div style={{ padding: '2px 4px', fontWeight: 700 }}>
                        Notes on {on.path.split('/').pop()}
                        {on === t.bounce ? '' : ' (earlier version)'}
                      </div>
                      <Comments
                        key={on.space + on.path}
                        app={on.space}
                        path={on.path}
                        comments={notes}
                        setComments={setNotes}
                        media={media}
                        timed
                        onSeek={(at) => {
                          if (!media.current) return;
                          media.current.currentTime = at;
                          media.current.play();
                        }}
                      />
                    </div>
                  );
                })()}
              </>
            )}
            {!!t.earlier?.length &&
              // Mixes are compared with mixes and masters with masters, never across: each group A/Bs against its
              // newest (the song's bounce when it's that kind, else the newest earlier one of that kind)
              (['Masters', 'Mixes'] as const).map((group) => {
                const kind = (path: string) => (isMasterFile(path) ? 'Masters' : 'Mixes');
                const all = t.earlier!.filter((e) => kind(e.path) === group);
                if (!all.length) return null;
                const cur = t.bounce && kind(t.bounce.path) === group ? null : all[0]; // null: the bounce is this group's newest
                const rows = cur ? all.slice(1) : all;
                const srcOf = (e: { space: string; path: string }) => `${fileUrl(e.space, e.path.split('/'))}?t=${token}`;
                const refSrc = cur ? srcOf(cur) : bounceSrc!;
                const latest = group === 'Masters' ? 'latest master' : 'latest mix';
                return (
                  <details open key={group}>
                    <summary>
                      Earlier {group.toLowerCase()} ({rows.length})
                    </summary>
                    {cur && (
                      <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                        <span
                          style={{
                            flex: 1,
                            fontWeight: comparing === cur.path ? 700 : 400,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                          title={cur.path}
                        >
                          {cur.path.split('/').pop()}
                          <span style={{ opacity: 0.7 }}>
                            {' '}
                            · {latest}
                            {comparing === cur.path ? ' (playing)' : ''}
                          </span>
                        </span>
                        <button
                          style={button}
                          title={`Play the ${latest}, then A/B the earlier ones against it`}
                          onClick={() => {
                            const on = comparing === cur.path;
                            abSwitch(on ? bounceSrc! : refSrc);
                            setComparing(on ? null : cur.path);
                          }}
                        >
                          {comparing === cur.path ? 'Back to current' : 'Play'}
                        </button>
                        <button
                          style={button}
                          title="Make this the song's bounce"
                          onClick={() => save({ bounce: { space: cur.space, path: cur.path } })}
                        >
                          Use this
                        </button>
                      </div>
                    )}
                    {rows.map((e) => {
                      const on = comparing === e.path;
                      return (
                        <div key={e.space + e.path} style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                          <span
                            style={{
                              flex: 1,
                              fontWeight: on ? 700 : 400,
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                            title={e.path}
                          >
                            {e.path.split('/').pop()}
                            <span style={{ opacity: 0.7 }}>
                              {' '}
                              · {new Date(e.at).toLocaleDateString()}
                              {on ? ' (playing)' : ''}
                            </span>
                          </span>
                          <button
                            style={button}
                            title={`Flip between this one and the ${cur ? latest : 'current bounce'} at the same moment in the song`}
                            onClick={() => {
                              abSwitch(on ? refSrc : srcOf(e));
                              setComparing(on ? (cur ? cur.path : null) : e.path);
                            }}
                          >
                            {on ? `Back to ${cur ? latest : 'current'}` : 'A/B'}
                          </button>
                          <button
                            style={button}
                            title="Make this the song's bounce again"
                            onClick={() => save({ bounce: { space: e.space, path: e.path } })}
                          >
                            Use this
                          </button>
                        </div>
                      );
                    })}
                  </details>
                );
              })}
            {versions.length > 0 && (
              <details>
                <summary>Earlier bounces ({versions.length})</summary>
                {versions
                  .sort((a, b) => b.name.localeCompare(a.name))
                  .map((v) => (
                    <div key={v.name} style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                      <span style={{ flex: 1, fontWeight: comparing === v.name ? 700 : 400 }}>
                        {new Date(v.modified).toLocaleString()}
                        {comparing === v.name ? ' (playing)' : ''}
                      </span>
                      <button
                        style={button}
                        title="Flip between this bounce and the current one at the same moment in the song"
                        onClick={() => {
                          const back = comparing === v.name;
                          abSwitch(
                            back
                              ? bounceSrc!
                              : `${fileUrl(t.bounce!.space, t.bounce!.path.split('/'))}?version=${encodeURIComponent(v.name)}&t=${token}`,
                          );
                          setComparing(back ? null : v.name);
                        }}
                      >
                        {comparing === v.name ? 'Back to current' : 'A/B'}
                      </button>
                    </div>
                  ))}
              </details>
            )}
          </>
        ) : (
          <button style={button} onClick={() => setPicking('bounce')}>
            <IconLabel icon="note">Choose the bounce...</IconLabel>
          </button>
        )}
      </Section>

      <Section title="Credits">
        <textarea
          rows={3}
          style={{ ...input, width: '100%', resize: 'vertical' }}
          placeholder="Produced by..., vocals..., mixed by..."
          {...text('credits')}
        />
      </Section>
      <Section title="Ideas">
        <textarea
          rows={4}
          style={{ ...input, width: '100%', resize: 'vertical' }}
          placeholder="Lyrics, ideas, what's left to do..."
          {...text('notes')}
        />
      </Section>

      {/* The listening comes first; what a release needs (stems, footage, links, BMI, splits) waits in here */}
      <details open={focus ? true : undefined} style={{ marginTop: 6 }}>
        <summary style={{ fontWeight: 700, cursor: 'pointer', padding: '4px 0' }}>
          Release details: stems, footage, links, public page, BMI, splits
        </summary>
        <Section title="Project and stems">
          <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
            <span style={{ minWidth: 48 }}>Project</span>
            {t.project ? (
              <>
                <span style={{ flex: 1 }}>
                  <b>{t.project.path.split('/').pop()}</b>
                  {project && (
                    <span style={{ color: '#444' }}>
                      {' '}
                      · {project.kind} ·{' '}
                      {project.lock ? `🔒 checked out by ${project.lock.user}` : project.turn ? `${project.turn.user}'s turn` : 'free'}
                    </span>
                  )}
                </span>
                <button style={button} onClick={() => openFolder(t.project!)}>
                  <IconLabel icon="external">Open</IconLabel>
                </button>
              </>
            ) : (
              <span style={{ flex: 1, color: '#666' }}>none</span>
            )}
            <button style={button} onClick={() => setPicking('project')}>
              {t.project ? 'Change...' : 'Choose...'}
            </button>
          </div>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
            <span style={{ minWidth: 48 }}>Stems</span>
            <span style={{ flex: 1 }}>
              {t.stems ? <b>{t.stems.path.split('/').pop()}</b> : <span style={{ color: '#666' }}>none</span>}
            </span>
            {t.stems && (
              <button style={button} onClick={() => openFolder(t.stems!)}>
                <IconLabel icon="external">Open</IconLabel>
              </button>
            )}
            {t.stems && (
              <button
                style={button}
                onClick={syncKit}
                title="A 30-day download link to the stems plus the song's facts and splits, to paste into a sync pitch"
              >
                Copy sync kit
              </button>
            )}
            <button style={button} onClick={() => setPicking('stems')}>
              {t.stems ? 'Change...' : 'Choose...'}
            </button>
          </div>
        </Section>

        <Section title="Footage">
          <ContentList
            items={t.content || []}
            onSave={(content) => save({ content })}
            folder={release.folder}
            canApprove={!!me && (me.admin || release.owner === me.username || !!release.owners?.includes(me.username))}
          />
        </Section>

        <Section title="Public page">
          <label style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <input type="checkbox" checked={!!t.onPage} onChange={(e) => save({ onPage: e.target.checked })} />
            Show on the release's public page (title, credits, links)
          </label>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', opacity: t.onPage ? 1 : 0.5 }}>
            <label style={{ display: 'flex', gap: 3, alignItems: 'center' }}>
              <input
                type="checkbox"
                disabled={!t.onPage || !t.bounce}
                checked={t.previewAt !== null && t.previewAt !== undefined}
                onChange={(e) => save({ previewAt: e.target.checked ? 30 : null })}
              />
              30-second preview, starting at
            </label>
            <input
              key={t.previewAt ?? 'none'}
              style={{ ...input, width: 52 }}
              disabled={t.previewAt === null || t.previewAt === undefined}
              defaultValue={mmss(t.previewAt ?? 30)}
              onBlur={(e) => {
                const v = seconds(e.target.value);
                if (v === null) setMsg('Preview start looks like 1:15');
                else if (v !== t.previewAt) save({ previewAt: v });
              }}
              title="Minutes:seconds into the bounce"
            />
            {!t.bounce && <span style={{ color: '#666' }}>(needs a bounce)</span>}
          </div>
          <div style={{ color: '#555' }}>Visitors only ever hear the 30 seconds; the bounce itself stays private.</div>
        </Section>

        <Section title="Links">
          {LINKS.map(([k, label]) => (
            <div key={k} style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
              <span style={{ minWidth: 70 }}>{label}</span>
              <input
                style={{ ...input, flex: 1 }}
                placeholder="https://..."
                value={draft.links[k] || ''}
                onChange={(e) => setDraft({ ...draft, links: { ...draft.links, [k]: e.target.value } })}
                onBlur={() => (draft.links[k] || '') !== (t.links[k] || '') && save({ links: draft.links })}
              />
              {t.links[k] && (
                <a href={t.links[k]} target="_blank" rel="noopener noreferrer" style={{ ...button, textDecoration: 'none', color: '#000' }}>
                  <IconLabel icon="external">Open</IconLabel>
                </a>
              )}
            </div>
          ))}
        </Section>

        <Section title="BMI registration" step="bmi">
          <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
            <span>{bmiStatus(t.bmi)}</span>
            <button style={button} onClick={() => setBmiOpen(true)}>
              BMI sheet...
            </button>
          </div>
        </Section>
        <Section title={<Term>Explicit</Term>} step="explicit">
          <div style={{ display: 'flex', gap: 12 }}>
            {([false, true] as const).map((v) => (
              <label key={String(v)} style={{ display: 'flex', gap: 3, alignItems: 'center' }}>
                <input type="radio" checked={t.explicit === v} onChange={() => save({ explicit: v })} />
                {v ? 'Explicit' : 'Clean'}
              </label>
            ))}
            {(t.explicit === undefined || t.explicit === null) && <span style={{ color: '#a00000' }}>Distributors ask for this.</span>}
          </div>
        </Section>
        <MasterSplits
          track={t}
          me={me?.username || ''}
          save={save}
          signOff={() => api(`/api/tracks/track/${t.id}?signoff`, { method: 'POST' }).then(onChange, (e) => setMsg((e as Error).message))}
        />
        <Registrations track={t} save={save} />
      </details>
      {bmiOpen && (
        <BmiSheet
          track={t}
          release={release}
          onClose={() => setBmiOpen(false)}
          onSave={async (bmi) => {
            try {
              await api(`/api/tracks/track/${t.id}`, { method: 'PATCH', body: JSON.stringify({ bmi }) });
              onChange();
              return true;
            } catch (e) {
              setMsg((e as Error).message);
              return false;
            }
          }}
        />
      )}

      <details>
        <summary>History</summary>
        {t.history.map((h, i) => (
          <div key={i}>
            <span style={{ color: '#666' }}>{new Date(h.at).toLocaleString()}</span> <b>{h.user}</b> {h.action}
          </div>
        ))}
      </details>
      {canRemove && (
        <div>
          <button
            style={button}
            onClick={async () =>
              (await dialog.confirm(`Remove "${t.title}" from the project? Its files are not touched.`, { icon: 'warning' })) &&
              api(`/api/tracks/track/${t.id}`, { method: 'DELETE' }).then(
                () => (onClose(), onChange()),
                (e) => setMsg(e.message),
              )
            }
          >
            <IconLabel icon="close">Remove track</IconLabel>
          </button>
        </div>
      )}

      {picking && (
        <FilePicker
          title={
            picking === 'bounce'
              ? 'Choose the current bounce'
              : picking === 'project'
                ? 'Choose the project folder'
                : 'Choose the stems folder'
          }
          mode={picking === 'bounce' ? 'file' : 'folder'}
          accept={picking === 'bounce' ? (n) => ['audio', 'video'].includes(fileKind(n)) : undefined}
          start={t[picking]}
          onPick={(r) => {
            const k = picking;
            setPicking(null);
            if (r) save({ [k]: r });
          }}
        />
      )}
    </div>
  );
};

interface BmiWriter {
  name: string;
  pro: string;
  ipi: string;
  share: number;
  publisher: string;
  publisherIpi: string;
}
interface Bmi {
  altTitle: string;
  artist: string;
  duration: string;
  isrc: string;
  iswc: string;
  samples: string;
  workId: string;
  registered: string | null;
  writers: BmiWriter[];
}
const PROS = ['BMI', 'ASCAP', 'SESAC', 'GMR', 'SOCAN', 'PRS', 'Other', 'None'];

/**
 * Prints the song's split sheet or master agreement as the server renders it, with any signatures so far.
 * The window opens straight away (browsers block pop-ups opened after waiting on the network); `before` can save first.
 */
const printSheet = (api: ReturnType<typeof useApi>, id: string, kind: 'bmi' | 'master', before = async () => true) => {
  const w = window.open('');
  if (!w) return void dialog.alert('Your browser blocked the new window. Allow pop-ups for this site and try again.');
  before()
    .then((ok) => (ok ? api(`/api/tracks/track/${id}?sheet=${kind}`) : Promise.reject(null)))
    .then(
      (html: string) => {
        w.document.write(html);
        w.document.close();
        w.print();
      },
      (e) => {
        w.close();
        if (e) dialog.alert((e as Error).message);
      },
    );
};

/** A sign link per person on the saved sheet, to text or email them. Optional: nothing waits on signatures. */
const SignLinks: React.FC<{ id: string; kind: 'bmi' | 'master' }> = ({ id, kind }) => {
  const api = useApi();
  const [links, setLinks] = useState<{ name: string; url: string; signed: string | null }[] | null>(null);
  const [note, setNote] = useState('');
  const load = () => api(`/api/tracks/track/${id}?signlinks=${kind}`).then(setLinks, (e) => setNote((e as Error).message));
  if (!links)
    return (
      <>
        <button style={button} onClick={load} title="A link for each person to read and sign on their phone, no account needed">
          Sign links
        </button>
        {note && <span style={{ color: '#a00000' }}>{note}</span>}
      </>
    );
  return (
    <div style={{ flexBasis: '100%', display: 'flex', flexDirection: 'column', gap: 2 }}>
      {links.map((l) => (
        <div key={l.url} style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          <span style={{ minWidth: 120 }}>{l.name}</span>
          {l.signed ? (
            <span style={{ color: '#006000' }}>✓ signed {new Date(l.signed).toLocaleDateString()}</span>
          ) : (
            <button
              style={button}
              onClick={() =>
                navigator.clipboard.writeText(l.url).then(
                  () => setNote(`Copied ${l.name}'s link.`),
                  () => setNote(l.url),
                )
              }
            >
              Copy link
            </button>
          )}
        </div>
      ))}
      <span style={{ color: '#555' }}>{note || 'Links stop working if the shares change; open this again for new ones.'}</span>
    </div>
  );
};
const NEW_WRITER: BmiWriter = { name: '', pro: 'BMI', ipi: '', share: 0, publisher: '', publisherIpi: '' };
const emptyBmi = (): Bmi => ({
  altTitle: '',
  artist: '',
  duration: '',
  isrc: '',
  iswc: '',
  samples: '',
  workId: '',
  registered: null,
  writers: [{ ...NEW_WRITER, share: 100 }],
});
/** 100% split between writers, to the cent, adding up to exactly 100 (the last one takes the rounding). */
const evenShares = <T extends { share: number }>(ws: T[]) => {
  const each = Math.floor(10000 / Math.max(1, ws.length)) / 100;
  return ws.map((w, i) => ({ ...w, share: i === ws.length - 1 ? Math.round((100 - each * (ws.length - 1)) * 100) / 100 : each }));
};
const shareTotal = (b: Bmi) => Math.round(b.writers.reduce((n, w) => n + (Number(w.share) || 0), 0) * 100) / 100;
/** What's missing before it can go into BMI's work registration. */
const bmiChecks = (b: Bmi) => {
  const out: string[] = [];
  const total = shareTotal(b);
  if (total !== 100) out.push(`Writer shares add up to ${total}%, not 100%.`);
  b.writers.forEach((w, i) => {
    const who = w.name || `Writer ${i + 1}`;
    if (!w.name) out.push(`Writer ${i + 1} has no name.`);
    if (w.pro !== 'None' && !w.ipi) out.push(`${who}: add their IPI/CAE number (on their ${w.pro} account).`);
    if (w.publisher && !w.publisherIpi) out.push(`${who}'s publisher ${w.publisher}: add its IPI number.`);
  });
  if (!b.duration) out.push('Add the duration (m:ss).');
  return out;
};

/** "Registered: BMI work #...", "Draft: 2 thing(s) to fill in" or "Not started." */
const bmiStatus = (b?: Bmi | null) => {
  if (!b) return 'Not started.';
  if (b.workId) return `Registered: BMI work #${b.workId}${b.registered ? ` (${b.registered})` : ''}.`;
  const n = bmiChecks({ ...emptyBmi(), ...b }).length;
  return n ? `Draft: ${n} thing(s) to fill in.` : 'Ready to register.';
};

/** The song's BMI work registration, laid out in the order BMI's form asks, plus a printable split sheet. */
const BmiSheet: React.FC<{ track: Track; release: Release; onSave: (bmi: Bmi) => Promise<boolean>; onClose: () => void }> = ({
  track,
  release,
  onSave,
  onClose,
}) => {
  // A new sheet starts with the release's artist and songwriters, shares split evenly
  const [b, setB] = useState<Bmi>(() =>
    track.bmi
      ? { ...emptyBmi(), ...track.bmi }
      : {
          ...emptyBmi(),
          artist: release.artist || '',
          writers: release.writers?.length ? evenShares(release.writers.map((w) => ({ ...NEW_WRITER, ...w }))) : emptyBmi().writers,
        },
  );
  const [note, setNote] = useState('');
  const api = useApi();
  const set = (k: keyof Bmi, v: string) => setB({ ...b, [k]: v });
  const setW = (i: number, k: keyof BmiWriter, v: string | number) =>
    setB({ ...b, writers: b.writers.map((w, j) => (j === i ? { ...w, [k]: v } : w)) });
  const checks = bmiChecks(b);
  const asText = () =>
    [
      `Title: ${track.title}`,
      b.altTitle ? `Alternate title: ${b.altTitle}` : null,
      `Duration: ${b.duration}`,
      b.artist ? `Performing artist: ${b.artist}` : null,
      b.isrc ? `ISRC: ${b.isrc}` : null,
      b.iswc ? `ISWC: ${b.iswc}` : null,
      '',
      ...b.writers.map(
        (w) =>
          `Writer: ${w.name} | ${w.pro}${w.ipi ? ` IPI ${w.ipi}` : ''} | ${w.share}%` +
          (w.publisher ? ` | Publisher: ${w.publisher}${w.publisherIpi ? ` IPI ${w.publisherIpi}` : ''}` : ' | no publisher'),
      ),
      b.samples ? `\nSamples / interpolations: ${b.samples}` : null,
    ]
      .filter((l) => l !== null)
      .join('\n');
  const field = (k: keyof Bmi, label: React.ReactNode, hint = '') => (
    <label style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
      {label}
      <input style={input} value={(b[k] as string) || ''} placeholder={hint} onChange={(e) => set(k, e.target.value)} />
    </label>
  );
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
      <div style={{ width: 'min(720px, 98%)', maxHeight: '96%', overflow: 'auto', background: '#fff', border: '2px outset #fff' }}>
        <div style={{ background: 'linear-gradient(90deg,#000,#000)', color: '#fff', fontWeight: 700, padding: '3px 6px' }}>
          BMI sheet: {track.title}
        </div>
        <div style={{ padding: 8, display: 'flex', flexDirection: 'column', gap: 8 }}>
          <Section title="The work">
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 6 }}>
              {field('altTitle', 'Alternate title')}
              {field('duration', 'Duration', '3:25')}
              {field('artist', 'Performing artist')}
              {field(
                'isrc',
                <>
                  <Term>ISRC</Term> (recording)
                </>,
                'US-ABC-26-00001',
              )}
              {field(
                'iswc',
                <>
                  <Term>ISWC</Term> (if BMI gave one)
                </>,
                'T-123.456.789-0',
              )}
            </div>
          </Section>
          <Section title={`Writers and publishers (shares: ${shareTotal(b)}%)`}>
            <div style={{ overflowX: 'auto' }}>
              <table style={{ borderCollapse: 'collapse', width: '100%' }}>
                <thead>
                  <tr style={{ textAlign: 'left' }}>
                    <th>Writer</th>
                    <th>
                      <Term>PRO</Term>
                    </th>
                    <th>
                      <Term k="IPI">IPI/CAE #</Term>
                    </th>
                    <th>Share %</th>
                    <th>Publisher</th>
                    <th>
                      Publisher <Term>IPI</Term>
                    </th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {b.writers.map((w, i) => (
                    <tr key={i}>
                      <td>
                        <input style={{ ...input, width: 120 }} value={w.name} onChange={(e) => setW(i, 'name', e.target.value)} />
                      </td>
                      <td>
                        <select style={input} value={w.pro} onChange={(e) => setW(i, 'pro', e.target.value)}>
                          {PROS.map((p) => (
                            <option key={p}>{p}</option>
                          ))}
                        </select>
                      </td>
                      <td>
                        <input style={{ ...input, width: 100 }} value={w.ipi} onChange={(e) => setW(i, 'ipi', e.target.value)} />
                      </td>
                      <td>
                        <input
                          style={{ ...input, width: 56 }}
                          type="number"
                          min={0}
                          max={100}
                          step="0.01"
                          value={w.share}
                          onChange={(e) => setW(i, 'share', +e.target.value)}
                        />
                      </td>
                      <td>
                        <input
                          style={{ ...input, width: 110 }}
                          value={w.publisher}
                          placeholder="(none)"
                          onChange={(e) => setW(i, 'publisher', e.target.value)}
                        />
                      </td>
                      <td>
                        <input
                          style={{ ...input, width: 100 }}
                          value={w.publisherIpi}
                          onChange={(e) => setW(i, 'publisherIpi', e.target.value)}
                        />
                      </td>
                      <td>
                        <button style={button} title="Remove" onClick={() => setB({ ...b, writers: b.writers.filter((_, j) => j !== i) })}>
                          ×
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              <button
                style={button}
                disabled={b.writers.length >= 12}
                onClick={() => setB({ ...b, writers: [...b.writers, { ...NEW_WRITER }] })}
              >
                Add writer
              </button>
              <button
                style={button}
                disabled={!b.writers.length}
                title="Split 100% evenly between everyone listed"
                onClick={() => setB({ ...b, writers: evenShares(b.writers) })}
              >
                Split evenly
              </button>
            </div>
          </Section>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            Samples or interpolations (what, whose, cleared?)
            <textarea
              rows={2}
              style={{ ...input, resize: 'vertical' }}
              value={b.samples}
              onChange={(e) => set('samples', e.target.value)}
            />
          </label>
          <Section title="Registered">
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
              BMI work #
              <input style={{ ...input, width: 110 }} value={b.workId} onChange={(e) => set('workId', e.target.value)} />
              on
              <input type="date" style={input} value={b.registered || ''} onChange={(e) => set('registered', e.target.value)} />
            </div>
          </Section>
          <div style={{ background: checks.length ? '#ffffe1' : '#e0ffe0', border: '1px solid #808080', padding: 6 }}>
            {checks.length
              ? checks.map((c) => <div key={c}>• {c}</div>)
              : 'Ready to register at BMI (Online Services > Works > Register a work).'}
          </div>
          <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end', flexWrap: 'wrap', alignItems: 'center' }}>
            {note && <span style={{ marginRight: 'auto' }}>{note}</span>}
            <button
              style={button}
              onClick={() =>
                navigator.clipboard.writeText(asText()).then(
                  () => setNote('Copied: paste it next to the BMI form.'),
                  () => setNote('Could not copy.'),
                )
              }
            >
              Copy for BMI
            </button>
            <button
              style={button}
              onClick={() => printSheet(api, track.id, 'bmi', () => onSave(b))}
              title="Saves, then prints a split sheet everyone can sign"
            >
              Print split sheet
            </button>
            {track.bmi && <SignLinks id={track.id} kind="bmi" />}
            <button style={button} onClick={onClose}>
              Close
            </button>
            <button
              style={{ ...button, fontWeight: 700 }}
              onClick={async () => {
                if (await onSave(b)) setNote('Saved.');
              }}
            >
              Save
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

interface MasterSplit {
  name: string;
  role: string;
  share: number;
  member: string; // their Sanktuary username, if they have one (then they sign off here)
}
interface Master {
  splits: MasterSplit[];
  hash: string;
  signoffs: { user?: string; party?: string; at: string; hash: string }[];
}
const MASTER_ROLES = ['Artist', 'Featured artist', 'Producer', 'Co-producer', 'Engineer', 'Label', 'Other'];
const REGISTRATIONS: [key: string, label: string, link: string, term: string][] = [
  ['mlc', 'The MLC (mechanicals)', 'https://portal.themlc.com', 'MLC'],
  ['soundexchange', 'SoundExchange (digital radio)', 'https://www.soundexchange.com', 'SoundExchange'],
  ['contentId', 'YouTube Content ID (through your distributor)', '', 'Content ID'],
];

/**
 * Who owns the recording (the master) and in what shares: separate from the songwriters on the BMI sheet.
 * Members on the split sign off here; changing the splits puts their sign-off out of date.
 */
const MasterSplits: React.FC<{
  track: Track;
  me: string;
  save: (body: object) => Promise<void>;
  signOff: () => Promise<void>;
}> = ({ track: t, me, save, signOff }) => {
  const { profiles } = useProfiles();
  const api = useApi();
  const [rows, setRows] = useState<MasterSplit[]>(t.master?.splits || []);
  useEffect(() => setRows(t.master?.splits || []), [t.master?.hash]); // eslint-disable-line react-hooks/exhaustive-deps
  const total = Math.round(rows.reduce((n, r) => n + (Number(r.share) || 0), 0) * 100) / 100;
  const dirty = JSON.stringify(rows) !== JSON.stringify(t.master?.splits || []);
  const set = (i: number, k: keyof MasterSplit, v: string | number) => setRows(rows.map((r, j) => (j === i ? { ...r, [k]: v } : r)));
  // In the app (by account) or by sign link (by their name on the split)
  const signed = (u: string) =>
    t.master?.signoffs.find((x) => x.hash === t.master!.hash && (x.user === u || x.party === rows.find((r) => r.member === u)?.name));
  const stale = (u: string) => t.master?.signoffs.some((x) => x.user === u && x.hash !== t.master!.hash);
  const mine = !dirty && t.master?.splits.some((r) => r.member === me) && !signed(me);
  return (
    <Section
      title={
        <>
          <Term>Master splits</Term> ({total}%)
        </>
      }
      step="master"
    >
      {rows.map((r, i) => (
        <div key={i} style={{ display: 'flex', gap: 4, alignItems: 'center', flexWrap: 'wrap' }}>
          <input style={{ ...input, width: 110 }} placeholder="Name" value={r.name} onChange={(e) => set(i, 'name', e.target.value)} />
          <select style={input} value={r.role} onChange={(e) => set(i, 'role', e.target.value)}>
            {MASTER_ROLES.map((x) => (
              <option key={x}>{x}</option>
            ))}
          </select>
          <input
            style={{ ...input, width: 56 }}
            type="number"
            min={0}
            max={100}
            step="0.01"
            value={r.share}
            onChange={(e) => set(i, 'share', +e.target.value)}
          />
          %
          <select
            style={input}
            value={r.member}
            onChange={(e) => set(i, 'member', e.target.value)}
            title="Their Sanktuary account: they sign off here"
          >
            <option value="">(no account)</option>
            {profiles.map((p) => (
              <option key={p.username} value={p.username}>
                @{p.username}
              </option>
            ))}
          </select>
          {r.member && !dirty && (
            <span style={{ color: signed(r.member) ? '#006000' : '#a00000' }}>
              {signed(r.member)
                ? `✓ signed ${new Date(signed(r.member)!.at).toLocaleDateString()}`
                : stale(r.member)
                  ? 'splits changed: needs to sign again'
                  : 'needs to sign off'}
            </span>
          )}
          <button style={button} title="Remove" onClick={() => setRows(rows.filter((_, j) => j !== i))}>
            ×
          </button>
        </div>
      ))}
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
        <button
          style={button}
          onClick={() => setRows([...rows, { name: '', role: rows.length ? 'Producer' : 'Artist', share: 0, member: '' }])}
        >
          Add person
        </button>
        <button style={button} disabled={!rows.length} onClick={() => setRows(evenShares(rows))}>
          Split evenly
        </button>
        {dirty && (
          <button style={{ ...button, fontWeight: 700 }} onClick={() => save({ master: rows })}>
            Save splits
          </button>
        )}
        {mine && (
          <button
            style={{ ...button, fontWeight: 700 }}
            disabled={total !== 100}
            title={total !== 100 ? 'The splits need to add up to 100% first' : 'Records that you agree to these splits, with the time'}
            onClick={signOff}
          >
            Sign off on these splits
          </button>
        )}
        {!dirty && total === 100 && !!t.master?.splits.length && (
          <>
            <button
              style={button}
              onClick={() => printSheet(api, t.id, 'master')}
              title="A master-retaining net-profit agreement from these splits (whoever is listed as Label keeps the master), to sign"
            >
              Print agreement
            </button>
            <SignLinks id={t.id} kind="master" />
          </>
        )}
        {total !== 100 && rows.length > 0 && <span style={{ color: '#a00000' }}>Shares add up to {total}%, not 100%.</span>}
      </div>
      {!rows.length && (
        <div style={{ color: '#555' }}>
          Who owns the recording: artist, featured artists, producers' points, the label. Separate from the songwriters on the BMI sheet.
        </div>
      )}
    </Section>
  );
};

/** After it's out: the registrations that collect the money streaming payouts don't include. */
const Registrations: React.FC<{ track: Track; save: (body: object) => Promise<void> }> = ({ track: t, save }) => (
  <Section title="Registrations" step="regs">
    <div style={{ display: 'grid', gridTemplateColumns: 'auto auto 1fr', gap: 4, alignItems: 'center' }}>
      <span>BMI</span>
      <span style={{ color: t.bmi?.workId || t.bmi?.registered ? '#006000' : '#555' }}>
        {t.bmi?.workId ? `work #${t.bmi.workId}` : t.bmi?.registered ? `on ${t.bmi.registered}` : 'on the BMI sheet'}
      </span>
      <span />
      {REGISTRATIONS.map(([k, label, link, term]) => (
        <React.Fragment key={k}>
          <span>
            <Term k={term}>{label}</Term>
          </span>
          <input
            type="date"
            style={input}
            value={t.regs?.[k] || ''}
            onChange={(e) => save({ regs: { ...t.regs, [k]: e.target.value || null } })}
            title="The day it was registered"
          />
          {link ? (
            <a href={link} target="_blank" rel="noopener noreferrer">
              open
            </a>
          ) : (
            <span />
          )}
        </React.Fragment>
      ))}
    </div>
  </Section>
);

interface Readiness {
  checks: { ok: boolean; text: string; step: string; song: string | null; track: string | null; later: boolean }[];
  ready: number;
  of: number;
  out: boolean;
}

// Studio's guided path: the release's stages in order, done or not, and the one next thing to do. It never hides
// anything (experts skip around); it only points. Built from the server's readiness check.
const STAGES: [step: string, label: string][] = [
  ['artist', 'Artist & date'],
  ['songs', 'Songs & masters'],
  ['credits', 'ISRC & explicit'],
  ['splits', 'Splits'],
  ['artwork', 'Cover & UPC'],
  ['register', 'Register'],
];
/** Which part of the song page a readiness item is about (see the data-step sections in TrackPage). */
const whereFor = (c: Readiness['checks'][number]) =>
  /^(ISRC|Songwriter)/.test(c.text) || c.text.includes('BMI')
    ? 'bmi'
    : c.text.startsWith('Explicit')
      ? 'explicit'
      : c.text.startsWith('Master audio')
        ? 'bounce'
        : c.step === 'register'
          ? 'regs'
          : 'master';

const GuidedStrip: React.FC<{ ready: Readiness; narrow?: boolean; onGo: (c: Readiness['checks'][number]) => void; onHide: () => void }> = ({
  ready,
  narrow,
  onGo,
  onHide,
}) => {
  const due = (c: Readiness['checks'][number]) => !c.ok && (!c.later || ready.out);
  const next = STAGES.map(([st]) => ready.checks.find((c) => c.step === st && due(c))).find(Boolean);
  // A stage that turns done while you watch gets a word from the S (not the ones already done when the page opened)
  const doneNow = STAGES.filter(([st]) => ready.checks.some((c) => c.step === st) && ready.checks.every((c) => c.step !== st || c.ok));
  const was = useRef<string[] | null>(null);
  useEffect(() => {
    const fresh = was.current && doneNow.find(([st]) => !was.current!.includes(st));
    was.current = doneNow.map(([st]) => st);
    if (!fresh) return;
    const after = STAGES.find(([st]) => !was.current!.includes(st) && ready.checks.some((c) => c.step === st));
    dialog.win(`${fresh[1]}: done.${after ? ` Next, ${after[1].toLowerCase()}.` : ' Every stage is done.'}`);
  });
  return (
    <div style={{ display: 'flex', gap: 4, alignItems: 'center', flexWrap: 'wrap', padding: '3px 6px', borderBottom: '1px solid #808080' }}>
      {/* On a phone only the next step shows; the stages are in each one's tooltip on a computer */}
      {!narrow &&
        STAGES.map(([st, label], i) => {
          const mine = ready.checks.filter((c) => c.step === st);
          const done = mine.length > 0 && mine.every((c) => c.ok);
          return (
            <React.Fragment key={st}>
              {i > 0 && <span style={{ color: '#808080' }}>›</span>}
              <span
                style={{ color: done ? '#006000' : st === 'register' && !ready.out ? '#808080' : '#000' }}
                title={mine.map((c) => `${c.ok ? '✓' : '○'} ${c.song ? `${c.song}: ` : ''}${c.text}`).join('\n')}
              >
                {done ? '✓ ' : ''}
                {label}
              </span>
            </React.Fragment>
          );
        })}
      <span style={{ marginLeft: 'auto', display: 'flex', gap: 6, alignItems: 'center' }}>
        {next ? (
          <>
            <span>
              <b>Next:</b> {next.song ? `${next.song}: ` : ''}
              {next.text}
            </span>
            <button style={{ ...button, fontWeight: 700 }} onClick={() => onGo(next)}>
              Go
            </button>
          </>
        ) : (
          <b style={{ color: '#006000' }}>{ready.out ? 'All done, registrations included.' : 'Ready for your distributor.'}</b>
        )}
        <button
          style={{ ...button, padding: '0 6px' }}
          title="Hide the guided path (bring it back with Guide in the toolbar)"
          onClick={onHide}
        >
          ×
        </button>
      </span>
    </div>
  );
};
/** Everything the release needs before it goes to the distributor, then the registrations once it's out. */
const ReadinessPanel: React.FC<{ release: Release; ready: Readiness | null; onUpc: (upc: string) => void; onClose: () => void }> = ({
  release,
  ready,
  onUpc,
  onClose,
}) => {
  const groups = new Map<string, Readiness['checks']>();
  for (const c of ready?.checks || []) {
    const g = c.later ? (ready!.out ? 'Now that it is out: register it' : 'Once it is out: register it') : c.song || 'The release';
    groups.set(g, [...(groups.get(g) || []), c]);
  }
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
      <div style={{ width: 'min(560px, 98%)', maxHeight: '96%', overflow: 'auto', background: '#fff', border: '2px outset #fff' }}>
        <div style={{ background: 'linear-gradient(90deg,#000,#000)', color: '#fff', fontWeight: 700, padding: '3px 6px' }}>
          Ready to release? {release.title}
        </div>
        <div style={{ padding: 8, display: 'flex', flexDirection: 'column', gap: 8 }}>
          {!ready ? (
            'Checking...'
          ) : (
            <b>
              {ready.ready} of {ready.of} done{ready.ready === ready.of ? ': ready for your distributor.' : '.'}
            </b>
          )}
          <label style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <Term>UPC</Term>
            <input
              key={release.upc || ''}
              style={{ ...input, width: 150 }}
              defaultValue={release.upc || ''}
              placeholder="12 digits"
              onBlur={(e) => e.target.value.replace(/\D/g, '') !== (release.upc || '') && onUpc(e.target.value)}
            />
            <span style={{ color: '#555' }}>the release's barcode, from your distributor</span>
          </label>
          {[...groups].map(([g, cs]) => (
            <Section key={g} title={g}>
              {cs.map((c, i) => (
                <div key={i} style={{ color: c.ok ? '#006000' : c.later ? '#555' : '#a00000' }}>
                  {c.ok ? '✓' : c.later ? '○' : '✗'} {c.text}
                </div>
              ))}
            </Section>
          ))}
          <div style={{ color: '#555' }}>
            ISRC, songwriter splits and registrations are on each song (BMI sheet, Master splits, Registrations). Missing ISRCs and
            forgotten registrations are how released music quietly loses money.
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <button style={button} onClick={onClose}>
              Close
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

/** A release's public page: a few lines about it, and the Story that is its visual world. */
const PageSetup: React.FC<{ release: Release; onSave: (body: PageBody) => void; onClose: () => void }> = ({ release, onSave, onClose }) => {
  const api = useApi();
  const { me } = useMe();
  const [blurb, setBlurb] = useState(release.blurb || '');
  const [story, setStory] = useState(release.story || '');
  const [stores, setStores] = useState<Record<string, string>>(release.stores || {});
  const [findUrl, setFindUrl] = useState('');
  const [finding, setFinding] = useState('');
  const [pageUntil, setPageUntil] = useState(release.pageUntil || '');
  const [video, setVideo] = useState(release.videoId ? `https://youtu.be/${release.videoId}` : '');
  const [stories, setStories] = useState<{ slug: string; title: string }[]>([]);
  useEffect(() => {
    // Stories are listed publicly once published (and admins can pick drafts)
    (me?.admin ? api('/api/stories') : api('/api/public/directory').then((d) => d.stories || [])).then(setStories, () => {});
  }, [api, me?.admin]);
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
      <div style={{ width: 'min(460px, 96%)', background: '#fff', border: '2px outset #fff' }}>
        <div style={{ background: 'linear-gradient(90deg,#000,#000)', color: '#fff', fontWeight: 700, padding: '3px 6px' }}>
          Public page for {release.title}
        </div>
        <div style={{ padding: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
          About it
          <textarea
            rows={5}
            style={{ ...input, resize: 'vertical' }}
            value={blurb}
            onChange={(e) => setBlurb(e.target.value)}
            placeholder="A few lines about the record: what it is, who made it, what it sounds like."
          />
          <label style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            Its story
            <select style={input} value={story} onChange={(e) => setStory(e.target.value)}>
              <option value="">(none)</option>
              {stories.map((st) => (
                <option key={st.slug} value={st.slug}>
                  {st.title}
                </option>
              ))}
            </select>
          </label>
          <div style={{ color: '#555' }}>
            The story (e.g. Heart of the Cities) gets an "Enter the world" button on the page once it's published.
          </div>
          <Section title="Where to listen (paste the links from your distributor)">
            <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
              <input
                style={{ ...input, flex: 1 }}
                placeholder="Or paste one link to the album or single, on any platform"
                value={findUrl}
                onChange={(e) => setFindUrl(e.target.value)}
              />
              <button
                style={button}
                disabled={!findUrl.trim() || finding === 'Looking it up...'}
                onClick={() => {
                  setFinding('Looking it up...');
                  api(`/api/tracks/release/${release.id}?links`, { method: 'POST', body: JSON.stringify({ url: findUrl.trim() }) }).then(
                    (d: { stores: Record<string, string>; songs: number; profile: { username: string; added: string[] } | null }) => {
                      setStores((s) => ({ ...s, ...d.stores }));
                      const names = d.profile?.added.map((k) => STORES.find(([s]) => s === k)?.[1] || k).join(', ');
                      setFinding(
                        (d.songs > 1
                          ? `Found the album. Each song's links are being filled in; you'll get a notification when it's done.`
                          : 'Found it.') + (d.profile ? ` Added ${names} to ${d.profile.username}'s profile.` : ''),
                      );
                    },
                    (e) => setFinding((e as Error).message),
                  );
                }}
              >
                Find streaming links
              </button>
            </div>
            {finding && <div style={{ color: '#555' }}>{finding}</div>}
            <div
              style={{ display: 'grid', gridTemplateColumns: 'auto 1fr', gap: 4, alignItems: 'center', maxHeight: 180, overflow: 'auto' }}
            >
              {STORES.map(([k, label]) => (
                <React.Fragment key={k}>
                  <span>{label}</span>
                  <input
                    style={input}
                    value={stores[k] || ''}
                    placeholder="https://..."
                    onChange={(e) => setStores((s) => ({ ...s, [k]: e.target.value }))}
                  />
                </React.Fragment>
              ))}
            </div>
            <div style={{ color: '#555' }}>
              Before the release date the page counts down and shows only Pre-save; from release day it shows the rest.
            </div>
          </Section>
          <label style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
            Music video
            <input
              style={{ ...input, flex: 1, minWidth: 200 }}
              placeholder="YouTube link (youtu.be/... or youtube.com/watch?v=...)"
              value={video}
              onChange={(e) => setVideo(e.target.value)}
            />
            <span style={{ color: '#555' }}>(played on the page; set by itself when you post a video from Files)</span>
          </label>
          <label style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            Page ends on
            <input type="date" style={input} value={pageUntil} onChange={(e) => setPageUntil(e.target.value)} />
            <span style={{ color: '#555' }}>(optional: for a temporary page)</span>
          </label>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
            <button style={button} onClick={onClose}>
              Cancel
            </button>
            <button
              style={{ ...button, fontWeight: 700 }}
              onClick={() => onSave({ blurb, story: story || null, stores, pageUntil: pageUntil || null, video })}
            >
              Save
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

const Section: React.FC<{ title: React.ReactNode; step?: string; children: React.ReactNode }> = ({ title, step, children }) => (
  <fieldset
    data-step={step}
    style={{ border: '2px groove #fff', margin: 0, padding: '4px 8px 8px', display: 'flex', flexDirection: 'column', gap: 6 }}
  >
    <legend>{title}</legend>
    {children}
  </fieldset>
);

const rowButton: React.CSSProperties = { fontFamily: 'inherit', fontSize: 10, padding: '0 4px', marginRight: 2 };
const listBox: React.CSSProperties = { overflow: 'auto', background: '#fff', border: '2px inset #808080', minWidth: 0 };
const th: React.CSSProperties = {
  position: 'sticky',
  top: 0,
  textAlign: 'left',
  fontWeight: 400,
  padding: '1px 6px',
  background: '#fff',
  borderRight: '1px solid #808080',
  borderBottom: '1px solid #808080',
};
const td: React.CSSProperties = { padding: '3px 6px', whiteSpace: 'nowrap', cursor: 'default', borderBottom: '1px solid #eee' };
const input: React.CSSProperties = {
  fontFamily: 'inherit',
  fontSize: 11,
  padding: '1px 3px',
  background: '#fff',
  border: '2px inset #808080',
};

export default Tracks;
