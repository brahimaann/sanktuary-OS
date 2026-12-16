import React, { useState, useEffect, useRef } from 'react';
import { useWindowManager, AppType } from '../wm/manager';
import { vfs } from '../vfs/fs';
import { useApi, useMe } from '../utils/api';
import { useAuth } from '@clerk/react';
import { startLive } from '../utils/live';
import { dialog } from '../utils/dialog';
import { attachAccountState } from '../utils/accountState';
import LeadOffer from './LeadOffer';

type Cell = [col: number, row: number];
const GRID = 82; // Win98 desktop spacing
const PAD = 16;

// The safe-area insets (iPhone status bar, notch, home indicator) in px, all 0 on other screens
const safeInsets = () => {
  const el = document.createElement('div');
  el.style.cssText =
    'position:fixed;visibility:hidden;padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)';
  document.body.appendChild(el);
  const cs = getComputedStyle(el);
  const r = { top: parseFloat(cs.paddingTop) || 0, right: parseFloat(cs.paddingRight) || 0, left: parseFloat(cs.paddingLeft) || 0 };
  el.remove();
  return r;
};
const toPx = ([c, r]: Cell) => ({ x: PAD + c * GRID, y: PAD + r * GRID });

interface DesktopIconDef {
  id: string;
  title: string;
  icon: string;
  appType: AppType;
  appProps?: any;
  width?: number;
  height?: number;
}

const I = (name: string) => `/images/icons/${name}-32x32.png?v=2`;
const app = {
  new: { id: 'new', title: 'New...', icon: I('file'), appType: 'new', width: 460, height: 420 },
  // Operations (Studio window): Music (projects, songs, bounces, like Untitled), calendar, to-do boards, opportunities and outreach in one window
  studio: {
    id: 'studio',
    title: 'Operations',
    icon: I('media-player'),
    appType: 'studio',
    appProps: { tab: 'board' },
    width: 960,
    height: 620,
  },
  // Projects and Board: two doors into the one Operations window (its Projects and Board desks)
  projects: {
    id: 'studio-projects',
    title: 'Projects',
    icon: I('media-player'),
    appType: 'studio',
    appProps: { tab: 'music' },
    width: 960,
    height: 620,
  },
  board: {
    id: 'studio-board',
    title: 'Board',
    icon: '/images/icons/calendar-32x32.svg?v=2',
    appType: 'studio',
    appProps: { tab: 'board' },
    width: 960,
    height: 620,
  },
  calendar: {
    id: 'calendar',
    title: 'Calendar',
    icon: '/images/icons/calendar-32x32.svg?v=2',
    appType: 'studio',
    appProps: { tab: 'calendar' },
    width: 960,
    height: 620,
  },
  moodboards: { id: 'moodboards', title: 'Moodboards', icon: I('paint'), appType: 'boards', width: 560, height: 420 },
  teams: { id: 'teams', title: 'Messages', icon: I('outlook-express'), appType: 'teams', width: 300, height: 520 },
  files: { id: 'sanktuary-network', title: 'Team Files', icon: I('network'), appType: 'network', width: 560, height: 420 },
  // Foundry: the making workspace (Producer window): Session cockpit, Analyze, Compare, To WAV, Guide
  producer: { id: 'producer', title: 'Foundry', icon: I('convert-audio'), appType: 'producer', width: 960, height: 620 },
  rapidraw: {
    id: 'rapidraw',
    title: 'SANKTUARY RAW',
    icon: '/images/icons/paint-file-32x32-higher-color.png?v=2',
    appType: 'iframe',
    appProps: { src: '/apps/rapidraw/' },
    width: 1100,
    height: 720,
  },
  // Darkroom workspace: editing only, Photos (the editor), RAW and Video as tabs in one window
  darkroom: {
    id: 'darkroom',
    title: 'Darkroom',
    icon: I('kodak-imaging'),
    appType: 'darkroom',
    appProps: { workspace: 'edit' },
    width: 1100,
    height: 720,
  },
  // Files: one place list (Moodboards, Notes, team spaces), no tabs
  filesWorkspace: {
    id: 'files-workspace',
    title: 'Files',
    icon: I('network'),
    appType: 'darkroom',
    appProps: { workspace: 'files' },
    width: 760,
    height: 520,
  },
  videoEditor: { id: 'video-editor', title: 'Video Editor', icon: I('video'), appType: 'video-editor', width: 960, height: 680 },
  notepad: { id: 'notepad', title: 'Notepad', icon: I('notepad'), appType: 'notepad', width: 480, height: 360 },
  // CITIES, the public journal; drafts from Write are published by admins in Admin Panel > CITIES
  blog: { id: 'blog', title: 'CITIES', icon: I('news'), appType: 'iframe', appProps: { src: '/cities' }, width: 760, height: 560 },
  magazine: {
    id: 'magazine',
    title: 'CITIES Vol. 1',
    icon: I('help'),
    appType: 'iframe',
    appProps: { src: '/magazine' },
    // Shaped like an open spread plus the page controls, so the pages fill it
    width: 840,
    height: 700,
  },
  write: {
    id: 'write',
    title: 'Write for CITIES',
    icon: I('notepad'),
    appType: 'iframe',
    appProps: { src: '/write' },
    width: 760,
    height: 600,
  },
  // The landing page, sanktuary.studio/welcome: MRND, MHOTC, Shop
  welcome: {
    id: 'welcome-page',
    title: 'Welcome',
    icon: I('help'),
    appType: 'iframe',
    appProps: { src: '/welcome' },
    width: 900,
    height: 640,
  },
  // The public directory: people, releases, events, writing, shop
  computer: { id: 'my-computer', title: 'My Computer', icon: I('my-computer'), appType: 'directory', width: 680, height: 500 },
  // Every Sanktuary city on a hologram globe, and each city's skyline
  nodes: { id: 'nodes', title: 'Nodes', icon: I('zone-internet'), appType: 'nodes', width: 720, height: 540 },
  shop: { id: 'shop', title: 'Shop', icon: I('favorites'), appType: 'iframe', appProps: { src: '/shop' }, width: 760, height: 560 },
  ie: {
    id: 'ie',
    title: 'Internet Explorer',
    icon: I('internet-explorer'),
    appType: 'internet-explorer',
    appProps: { src: 'https://en.m.wikipedia.org/wiki/African_history' },
    width: 900,
    height: 640,
  },
  africaonly: { id: 'africaonly', title: 'AfricaOnly.TV', icon: I('video'), appType: 'africaonly', width: 900, height: 620 },
  pong: { id: 'pong', title: 'Pong', icon: I('pinball'), appType: 'pong', width: 520, height: 380 },
  // Sundiata Protocol, the ASCII action game (built from brahimaann/AFRO-ASCII-); phones get its own touch controls
  sundiata: {
    id: 'sundiata',
    title: 'Sundiata Protocol',
    icon: I('sundiata'),
    appType: 'iframe',
    appProps: { src: '/programs/sundiata/index.html' },
    width: 960,
    height: 600,
  },
  recycle: {
    id: 'recycle',
    title: 'Recycle Bin',
    icon: I('recycle-bin'),
    appType: 'explorer',
    appProps: { path: 'C:/Recycled' },
    width: 640,
    height: 480,
  },
  // Ledger: the songs each member claims space on and their own invoices; admins also get Business (two-step on the server).
  admin: { id: 'admin-panel', title: 'Admin Panel', icon: I('settings'), appType: 'admin', width: 760, height: 540 },
  business: { id: 'business', title: 'Ledger', icon: I('my-documents-folder'), appType: 'business', width: 860, height: 600 },
} satisfies Record<string, DesktopIconDef>;

// A desktop folder: a small window of icons, so a phone screen holds the whole desktop
const folder = (id: string, title: string, icon: string, items: DesktopIconDef[]): DesktopIconDef => ({
  id,
  title,
  icon: I(icon),
  appType: 'folder',
  appProps: { items },
  width: 420,
  height: 300,
});

// Logged on: the five everyday doors (Projects, Board, Foundry, Darkroom, CITIES), then one More folder for the rest.
// The group chat stays the team's chat, so Messages lives in More; Ledger is on hold, so only admins see it (Admin folder).
const memberIcons = (admin: boolean): DesktopIconDef[] => [
  app.projects,
  app.board,
  app.producer,
  app.darkroom,
  folder('folder-cities', 'CITIES', 'internet-folder', [app.blog, app.magazine, app.write]),
  folder('folder-more', 'More', 'programs-folder', [
    app.new,
    app.filesWorkspace,
    app.teams,
    // The public front door, as visitors see it
    app.welcome,
    app.computer,
    app.nodes,
    app.shop,
    app.ie,
    app.africaonly,
    app.pong,
    app.sundiata,
    app.recycle,
  ]),
  ...(admin ? [folder('folder-admin', 'Admin', 'tools-folder', [app.admin, app.business])] : []),
];
const visitorIcons: DesktopIconDef[] = [
  app.welcome,
  app.computer,
  app.nodes,
  app.calendar,
  app.producer,
  folder('folder-cities', 'CITIES', 'internet-folder', [app.blog, app.magazine]),
  app.shop,
  folder('folder-create', 'Create', 'programs-folder', [
    app.rapidraw,
    { ...app.darkroom, appProps: {}, width: 900, height: 600 },
    app.notepad,
  ]),
  folder('folder-extras', 'Extras', 'folder', [app.africaonly, app.pong, app.sundiata]),
  app.recycle,
];

// Window settings for a desktop or folder icon (small icon in the title bar). Projects, Board and Calendar are desks of
// the one Operations window: they open (or switch) it to their desk.
const windowFor = (d: DesktopIconDef) => {
  if (d.appType !== 'studio') return windowSpec(d);
  window.dispatchEvent(new CustomEvent('sk:studio-tab', { detail: d.appProps?.tab }));
  return { ...windowSpec(d), id: 'studio', title: 'Operations', icon: '/images/icons/media-player-16x16.png?v=2' };
};
const windowSpec = (d: DesktopIconDef) => ({
  id: d.id,
  title: d.title,
  appType: d.appType,
  icon: d.icon.replace('-32x32', '-16x16'),
  appProps: d.appProps || {},
  width: d.width || 400,
  height: d.height || 300,
});

export const Folder: React.FC<{ items: DesktopIconDef[] }> = ({ items }) => {
  const { openWindow } = useWindowManager();
  return (
    <div className="flex flex-wrap content-start gap-1 p-2 h-full overflow-auto bg-white">
      {items.map((d) => (
        <button
          key={d.id}
          className="w-[80px] p-1 flex flex-col items-center gap-1 text-center text-[11px] leading-tight [overflow-wrap:anywhere]"
          style={{ border: 0, borderImage: 'none', background: 'transparent' }} // icons in a folder, not buttons
          onClick={() => openWindow(windowFor(d))}
        >
          <img src={d.icon} alt="" className="w-[32px] h-[32px] image-render-pixelated" />
          {d.title}
        </button>
      ))}
    </div>
  );
};

export const Desktop: React.FC = () => {
  const { openWindow, wallpaper, bgColor } = useWindowManager();
  // Sky wallpapers get the live sky: the photo drifts slowly and soft clouds float across (styles in system.css)
  const liveSky = /custom-wallpaper|clouds/.test(wallpaper);
  const { me } = useMe();
  const { isLoaded, isSignedIn } = useAuth();
  // Visitors without an account land on the landing page, full screen over the desktop (once per visit)
  useEffect(() => {
    if (!isLoaded || isSignedIn) return;
    try {
      if (sessionStorage.getItem('sk_welcomed')) return;
      sessionStorage.setItem('sk_welcomed', '1');
    } catch {}
    openWindow({
      id: 'welcome-page',
      title: 'Welcome to Sanktuary',
      icon: '/images/icons/network-16x16.png?v=2',
      appType: 'iframe',
      appProps: { src: '/welcome' },
      width: 900,
      height: 640,
      isMaximized: true,
    });
  }, [isLoaded, isSignedIn]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    // Members land on their projects (once per visit), not on an empty desktop; a share or crew link goes first
    if (!isSignedIn || /[?&](share|play)=/.test(location.search)) return;
    try {
      if (sessionStorage.getItem('sk_landed')) return;
      sessionStorage.setItem('sk_landed', '1');
    } catch {
      return;
    }
    openWindow({ ...windowFor(app.projects), isMaximized: true });
  }, [isSignedIn]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    // Members: the studio tour opens once, the first time they're logged on in this browser
    if (!isSignedIn) return;
    try {
      if (localStorage.getItem('sk_member_tour')) return;
      localStorage.setItem('sk_member_tour', '1');
    } catch {
      return;
    }
    openWindow({
      id: 'welcome',
      title: 'Welcome to Sanktuary',
      icon: '/images/icons/help-16x16.png?v=2',
      appType: 'welcome',
      appProps: { tour: true },
      width: 520,
      height: 560,
    });
  }, [isSignedIn]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    // The service worker makes Sanktuary installable with a place in the phone's share menu (and does push)
    if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
    // Arrived from the share menu: show what was shared and ask where it goes
    const q = new URLSearchParams(location.search);
    const play = q.get('play'); // a crew link to a play's day view
    if (play && /^[\w-]{1,20}$/.test(play)) {
      history.replaceState(null, '', location.pathname);
      return openWindow({
        id: `play-day-${play}`,
        title: 'Play day',
        icon: '/images/icons/video-16x16.png?v=2',
        appType: 'play-day',
        appProps: { id: play },
        width: 420,
        height: 640,
      });
    }
    if (!q.has('share')) return;
    history.replaceState(null, '', location.pathname);
    openWindow({
      id: 'share-in',
      title: 'Share to Sanktuary',
      icon: '/images/icons/network-16x16.png?v=2',
      appType: 'share-in',
      appProps: { missed: q.get('share') === 'missed' },
      width: 440,
      height: 460,
    });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (me) startLive();
  }, [me]);
  const api = useApi();
  // Theme, window places, icon layout, tabs and views follow the signed-in person to every device
  useEffect(() => (me ? attachAccountState(api) : undefined), [me?.username]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    // Notes (.txt files) are kept in each person's account, so the ones they made on another device show up here
    if (!me) return vfs.detachAccount();
    let live = true;
    const say = (e: Error) => dialog.alert(`That note didn't save to your account: ${e.message}`);
    const remote = {
      put: (path: string, content: string) =>
        api('/api/notes', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ path, content }),
        }).catch(say),
      del: (path: string) => api(`/api/notes?path=${encodeURIComponent(path)}`, { method: 'DELETE' }).catch(say),
    };
    api('/api/notes').then(({ notes }) => {
      if (!live) return;
      let first = false; // this browser's notes from before accounts held them go to the first person who signs in
      try {
        first = !localStorage.getItem('sk_notes_moved');
        localStorage.setItem('sk_notes_moved', me.username);
      } catch {}
      vfs.attachAccount(remote, notes, first);
    }, console.error);
    return () => {
      live = false;
    };
  }, [me?.username]); // eslint-disable-line react-hooks/exhaustive-deps
  const [vfsIcons, setVfsIcons] = useState<DesktopIconDef[]>([]);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [marquee, setMarquee] = useState<{ startX: number; startY: number; currentX: number; currentY: number } | null>(null);

  // Icons sit in grid cells, one icon per cell. Each person's arrangement is kept per user (and in their account).
  const layoutKey = `sk_desktop_${me?.username || 'guest'}`;
  const [cells, setCells] = useState<Record<string, Cell>>({});
  const [size, setSize] = useState({ w: window.innerWidth, h: window.innerHeight, ...safeInsets() });
  const [drag, setDrag] = useState<{ ids: string[]; sx: number; sy: number; dx: number; dy: number; moved: boolean } | null>(null);

  // Custom right click context menu state
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; visible: boolean } | null>(null);
  const [iconContextMenu, setIconContextMenu] = useState<{ x: number; y: number; icon: DesktopIconDef } | null>(null);
  const [activeSubMenu, setActiveSubMenu] = useState<string | null>(null);

  const desktopRef = useRef<HTMLDivElement>(null);
  const iconRefs = useRef<{ [key: string]: HTMLDivElement | null }>({});

  const loadVfsDesktopFiles = () => {
    try {
      const files = vfs.readdir('C:/Desktop');
      const loaded: DesktopIconDef[] = files.map((file) => {
        const title = file.name;
        const id = `vfs-desktop-${title.replace(/[^a-zA-Z0-9]/g, '-')}`;
        const isTxt = title.endsWith('.txt');
        const icon = isTxt ? '/images/icons/notepad-file-32x32.png?v=2' : '/images/icons/folder-32x32.png?v=2';
        const appType = isTxt ? 'notepad' : 'explorer';
        const appProps = isTxt ? { filePath: `C:/Desktop/${title}` } : { path: `C:/Desktop/${title}` };
        return {
          id,
          title,
          icon,
          appType,
          appProps,
          width: isTxt ? 480 : 640,
          height: isTxt ? 360 : 480,
        };
      });
      setVfsIcons(loaded);
    } catch (err) {
      console.error('Failed to read C:/Desktop directory:', err);
    }
  };

  // Custom Win98 Confirm Dialog state
  const [confirmDialog, setConfirmDialog] = useState<{
    isOpen: boolean;
    title: string;
    message: string;
    icon?: DesktopIconDef;
    onConfirm: () => void;
  } | null>(null);

  const handleDeleteIcon = (icon: DesktopIconDef) => {
    setIconContextMenu(null);
    setConfirmDialog({
      isOpen: true,
      title: 'Confirm File Delete',
      message: `Are you sure you want to send '${icon.title}' to the Recycle Bin?`,
      icon,
      onConfirm: () => {
        try {
          const path = `C:/Desktop/${icon.title}`;
          if (vfs.exists(path)) {
            const stat = vfs.stat(path);
            if (stat?.isDirectory) {
              vfs.rmdir(path);
            } else {
              vfs.unlink(path);
            }
          }
        } catch (err: any) {
          console.error(err);
        }
        setConfirmDialog(null);
      },
    });
  };

  useEffect(() => {
    loadVfsDesktopFiles();
    const unsubscribe = vfs.subscribe(() => {
      loadVfsDesktopFiles();
    });
    return unsubscribe;
  }, []);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Delete' && selectedIds.length > 0) {
        const vfsSelected = vfsIcons.filter((icon) => selectedIds.includes(icon.id));
        if (vfsSelected.length > 0) {
          vfsSelected.forEach((icon) => handleDeleteIcon(icon));
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [selectedIds, vfsIcons]);

  const allIcons = [...(isSignedIn ? memberIcons(!!me?.admin) : visitorIcons), ...vfsIcons];

  // Marquee Selection Logic / Clicking background
  const handlePointerDown = (e: React.PointerEvent) => {
    const target = e.target as HTMLElement;

    // Do not dismiss if clicking inside the context menu
    if (target.closest('.context-menu')) {
      return;
    }

    // Dismiss context menu
    setContextMenu(null);
    setIconContextMenu(null);
    setActiveSubMenu(null);

    if (e.button !== 0) return; // Only left click
    if (target.closest('.desktop-icon') || target.closest('.start-menu') || target.closest('.taskbar')) {
      return;
    }

    const rect = desktopRef.current?.getBoundingClientRect();
    if (!rect) return;

    setSelectedIds([]);
    const startX = e.clientX - rect.left;
    const startY = e.clientY - rect.top;

    setMarquee({ startX, startY, currentX: startX, currentY: startY });

    const handlePointerMove = (moveEvent: PointerEvent) => {
      const currentX = moveEvent.clientX - rect.left;
      const currentY = moveEvent.clientY - rect.top;
      setMarquee((prev) => (prev ? { ...prev, currentX, currentY } : null));

      // Compute intersection
      const x1 = Math.min(startX, currentX);
      const x2 = Math.max(startX, currentX);
      const y1 = Math.min(startY, currentY);
      const y2 = Math.max(startY, currentY);

      const newlySelected: string[] = [];
      allIcons.forEach((icon) => {
        const element = iconRefs.current[icon.id];
        if (element) {
          const elementRect = element.getBoundingClientRect();
          const desktopRect = desktopRef.current!.getBoundingClientRect();
          const elX1 = elementRect.left - desktopRect.left;
          const elX2 = elementRect.right - desktopRect.left;
          const elY1 = elementRect.top - desktopRect.top;
          const elY2 = elementRect.bottom - desktopRect.top;

          // Check overlap
          const overlaps = !(x2 < elX1 || x1 > elX2 || y2 < elY1 || y1 > elY2);
          if (overlaps) {
            newlySelected.push(icon.id);
          }
        }
      });
      setSelectedIds(newlySelected);
    };

    const handlePointerUp = () => {
      setMarquee(null);
      document.removeEventListener('pointermove', handlePointerMove);
      document.removeEventListener('pointerup', handlePointerUp);
    };

    document.addEventListener('pointermove', handlePointerMove);
    document.addEventListener('pointerup', handlePointerUp);
  };

  useEffect(() => {
    const load = () => {
      try {
        setCells(JSON.parse(localStorage.getItem(layoutKey) || '{}'));
      } catch {
        setCells({});
      }
    };
    load();
    window.addEventListener('sk-state', load); // the account's saved layout arrived
    return () => window.removeEventListener('sk-state', load);
  }, [layoutKey]);

  useEffect(() => {
    const el = desktopRef.current;
    if (!el) return;
    // The desktop runs under an iPhone's status bar and rounded corners; icons keep to the safe area inside it
    const ro = new ResizeObserver(() => {
      const s = safeInsets();
      setSize({ w: el.clientWidth - s.left - s.right, h: el.clientHeight - s.top, ...s });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Where every icon goes: saved cells first (if still on screen and free), then the rest fill the first free
  // cells top-to-bottom, column by column. No two icons ever share a cell.
  // Reserve 34px for taskbar + PAD so icons never overlap the taskbar or top of screen
  const availHeight = Math.max(100, size.h - 34 - PAD);
  const rows = Math.max(1, Math.floor((availHeight - 75) / GRID) + 1);
  const cols = Math.max(1, Math.floor((size.w - PAD - 75) / GRID) + 1);
  const key = ([c, r]: Cell) => `${c},${r}`;
  const layout: Record<string, Cell> = {};
  {
    const taken = new Set<string>();
    for (const { id } of allIcons) {
      const c = cells[id];
      if (Array.isArray(c) && c[0] >= 0 && c[1] >= 0 && c[0] < cols && c[1] < rows && !taken.has(key(c))) {
        layout[id] = [c[0], c[1]];
        taken.add(key(c));
      }
    }
    let n = 0;
    for (const { id } of allIcons) {
      if (layout[id]) continue;
      while (taken.has(key([Math.floor(n / rows), n % rows]))) n++;
      layout[id] = [Math.floor(n / rows), n % rows];
      taken.add(key(layout[id]));
    }
  }

  const saveCells = (next: Record<string, Cell>) => {
    setCells(next);
    try {
      localStorage.setItem(layoutKey, JSON.stringify(next));
    } catch {}
  };

  // Dropped: each moved icon takes the cell under it, or the nearest free one if another icon is there
  const dropIcons = (ids: string[], dx: number, dy: number) => {
    const taken = new Set(allIcons.filter((i) => !ids.includes(i.id)).map((i) => key(layout[i.id])));
    const next = { ...layout };
    const clamp = (v: number, max: number) => Math.min(max - 1, Math.max(0, v));
    for (const id of ids) {
      const want: Cell = [clamp(Math.round(layout[id][0] + dx / GRID), cols), clamp(Math.round(layout[id][1] + dy / GRID), rows)];
      let best: Cell | null = taken.has(key(want)) ? null : want;
      // ponytail: scans every cell per icon; fine for a desktop's few dozen icons
      let d = best ? 0 : Infinity;
      for (let i = 0; i < cols; i++)
        for (let j = 0; j < rows; j++) {
          const dist = (i - want[0]) ** 2 + (j - want[1]) ** 2;
          if (dist < d && !taken.has(key([i, j]))) [d, best] = [dist, [i, j]];
        }
      next[id] = best || layout[id]; // screen full: stays where it was
      taken.add(key(next[id]));
    }
    saveCells(next);
  };

  const handleIconPointerDown = (id: string, e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    setContextMenu(null);
    setActiveSubMenu(null);
    if (e.ctrlKey) {
      setSelectedIds((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
      return;
    }
    // Pressing on a highlighted icon drags the whole highlighted group, like Windows
    const ids = selectedIds.includes(id) ? selectedIds : [id];
    setSelectedIds(ids);
    e.currentTarget.setPointerCapture(e.pointerId);
    setDrag({ ids, sx: e.clientX, sy: e.clientY, dx: 0, dy: 0, moved: false });
  };

  const handleIconPointerMove = (e: React.PointerEvent) => {
    if (!drag) return;
    const dx = e.clientX - drag.sx;
    const dy = e.clientY - drag.sy;
    setDrag({ ...drag, dx, dy, moved: drag.moved || Math.hypot(dx, dy) > 4 });
  };

  const handleIconPointerUp = (id: string, e: React.PointerEvent) => {
    if (!drag) return;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch (_) {}
    if (drag.moved) dropIcons(drag.ids, drag.dx, drag.dy);
    else {
      setSelectedIds([id]); // a plain click on one of several highlighted icons picks just that one
      if (e.pointerType === 'touch') {
        // Phones: a tap opens the icon (double-tap is unreliable on touch screens)
        const iconDef = allIcons.find((i) => i.id === id);
        if (iconDef) handleIconDoubleClick(iconDef);
      }
    }
    setDrag(null);
  };

  const handleIconDoubleClick = (iconDef: DesktopIconDef) => {
    if (iconDef.appType === 'explorer') {
      const path = iconDef.appProps?.path || 'C:/';
      try {
        const contents = vfs.readdir(path);
        if (contents.length === 0) {
          dialog.alert('This folder is empty. Conserving energy by not opening it.');
          return;
        }
      } catch (err) {
        // ignore
      }
    }

    openWindow(windowFor(iconDef));
  };

  // Right click Desktop Menu
  const handleContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    const target = e.target as HTMLElement;
    if (target.closest('.desktop-icon') || target.closest('.start-menu') || target.closest('.taskbar')) {
      return;
    }
    const rect = desktopRef.current?.getBoundingClientRect();
    if (!rect) return;

    setContextMenu({
      x: e.clientX - rect.left,
      y: e.clientY - rect.top,
      visible: true,
    });
  };

  const handleIconContextMenu = (e: React.MouseEvent, icon: DesktopIconDef) => {
    e.preventDefault();
    e.stopPropagation();
    setSelectedIds([icon.id]);
    setContextMenu(null);
    const rect = desktopRef.current?.getBoundingClientRect();
    if (!rect) return;

    setIconContextMenu({
      x: e.clientX - rect.left,
      y: e.clientY - rect.top,
      icon,
    });
  };

  const handleCreateNewFolder = () => {
    try {
      let folderName = 'New Folder';
      let i = 1;
      while (vfs.exists(`C:/Desktop/${folderName}`)) {
        i++;
        folderName = `New Folder (${i})`;
      }
      vfs.mkdir(`C:/Desktop/${folderName}`);
    } catch (err) {
      console.error(err);
    }
    setContextMenu(null);
    setActiveSubMenu(null);
  };

  const handleCreateNewTextFile = () => {
    try {
      let fileName = 'New Text Document.txt';
      let i = 1;
      while (vfs.exists(`C:/Desktop/${fileName}`)) {
        i++;
        fileName = `New Text Document (${i}).txt`;
      }
      vfs.writeFile(`C:/Desktop/${fileName}`, '');
    } catch (err) {
      console.error(err);
    }
    setContextMenu(null);
    setActiveSubMenu(null);
  };

  // Drag and Drop File Import
  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
  };

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    const files = e.dataTransfer.files;
    if (files.length === 0) return;

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const text = await file.text();
      vfs.writeFile(`C:/Desktop/${file.name}`, text);
    }
  };

  return (
    <div
      ref={desktopRef}
      onPointerDown={handlePointerDown}
      onContextMenu={handleContextMenu}
      onDragOver={handleDragOver}
      onDrop={handleDrop}
      className="desktop folder-view absolute left-0 top-0 w-full select-none overflow-hidden isolate"
      style={{
        backgroundColor: bgColor,
        // No wallpaper on white = the S machine's dotted desktop
        backgroundImage: wallpaper && !liveSky ? `url(${wallpaper})` : !wallpaper && bgColor === '#ffffff' ? 'var(--sk-dots)' : 'none',
        backgroundSize: wallpaper ? 'cover' : '6px 6px', // cover fills the whole screen at every size (phones used to get bars)
        backgroundRepeat: wallpaper ? 'no-repeat' : 'repeat',
        backgroundPosition: 'center',
        touchAction: 'pinch-zoom', // no panning or double-tap zoom on the desktop, but pinch still zooms
      }}
      data-view-mode="DESKTOP"
    >
      {liveSky && (
        <div className="live-sky" aria-hidden="true">
          <div className="live-sky-photo" style={{ backgroundImage: `url(${wallpaper})` }} />
          <i />
          <i />
          <i />
          <i />
          <i />
        </div>
      )}
      {isLoaded && !isSignedIn && <LeadOffer />}
      {allIcons.map((icon) => {
        const isSelected = selectedIds.includes(icon.id);
        const isDragging = !!drag?.moved && drag.ids.includes(icon.id);
        const home = toPx(layout[icon.id]);
        const rawPos = isDragging ? { x: home.x + drag!.dx, y: home.y + drag!.dy } : home;
        // Strict boundary clamping: never go above PAD or past taskbar / right edge
        const pos = {
          x: Math.max(PAD, Math.min(size.w - 75 - PAD, rawPos.x)),
          y: Math.max(PAD, Math.min(size.h - 34 - 75, rawPos.y)),
        };
        return (
          <div
            key={icon.id}
            ref={(el) => {
              iconRefs.current[icon.id] = el;
            }}
            onPointerDown={(e) => handleIconPointerDown(icon.id, e)}
            onPointerMove={handleIconPointerMove}
            onPointerUp={(e) => handleIconPointerUp(icon.id, e)}
            onDoubleClick={() => handleIconDoubleClick(icon)}
            onContextMenu={(e) => handleIconContextMenu(e, icon)}
            className={`desktop-icon w-[75px] h-[75px] flex flex-col items-center justify-center text-center cursor-default outline-none rounded p-1 ${
              isSelected ? 'focused selected' : ''
            }`}
            style={{
              position: 'absolute',
              left: `${pos.x + size.left}px`,
              top: `${pos.y + size.top}px`,
              zIndex: isDragging ? 50 : 1,
              opacity: isDragging ? 0.7 : 1,
              touchAction: 'none',
            }}
          >
            <div className="icon-wrapper w-[32px] h-[32px] relative flex justify-center items-center">
              <img src={icon.icon} alt="" className="w-[32px] h-[32px] select-none pointer-events-none image-render-pixelated" />
              <div
                className="selection-effect absolute top-0 left-0 w-[32px] h-[32px] bg-black opacity-[0.5] rounded"
                style={{
                  display: isSelected ? 'block' : 'none',
                  mixBlendMode: 'color-burn',
                  WebkitMaskImage: `url(${icon.icon})`,
                  maskImage: `url(${icon.icon})`,
                  WebkitMaskSize: 'contain',
                  maskSize: 'contain',
                }}
              />
            </div>
            <span
              className="title mt-1 px-1 select-none"
              // A white label on the dotted desktop; selected = inverted, like the first desktops
              style={{
                backgroundColor: isSelected ? '#000' : '#fff',
                color: isSelected ? '#fff' : '#000',
                fontFamily: "'Pixelify Sans', sans-serif",
                fontSize: 13,
                lineHeight: 1.1,
              }}
            >
              {icon.title}
            </span>
          </div>
        );
      })}

      {/* Marquee box overlay */}
      {marquee && (
        <div
          className="marquee absolute border border-dotted border-white pointer-events-none z-[9999]"
          style={{
            left: `${Math.min(marquee.startX, marquee.currentX)}px`,
            top: `${Math.min(marquee.startY, marquee.currentY)}px`,
            width: `${Math.abs(marquee.startX - marquee.currentX)}px`,
            height: `${Math.abs(marquee.startY - marquee.currentY)}px`,
            mixBlendMode: 'difference',
          }}
        />
      )}

      {/* Custom Context Menu */}
      {contextMenu && (
        <div
          className="context-menu absolute bg-white text-black border-2 border-outset p-[2px] z-[99999] select-none text-[11px] font-sans flex flex-col w-[150px] shadow"
          style={{
            left: `${contextMenu.x}px`,
            top: `${contextMenu.y}px`,
          }}
        >
          <div
            role="button"
            tabIndex={0}
            onClick={() => {
              saveCells({}); // back to the default order
              setContextMenu(null);
            }}
            className="hover:bg-black hover:text-white px-3 py-1 cursor-default"
          >
            Arrange Icons
          </div>
          <div className="px-3 py-1 cursor-default text-gray-500 opacity-60">Line Up Icons</div>
          <div
            role="button"
            tabIndex={0}
            onClick={() => window.location.reload()}
            className="hover:bg-black hover:text-white px-3 py-1 cursor-default"
          >
            Refresh
          </div>
          <div className="h-[1px] bg-gray-400 my-1"></div>
          <div className="px-3 py-1 cursor-default text-gray-500 opacity-60">Paste</div>
          <div className="px-3 py-1 cursor-default text-gray-500 opacity-60">Paste Shortcut</div>
          <div className="h-[1px] bg-gray-400 my-1"></div>

          {/* Submenu New */}
          <div
            onMouseEnter={() => setActiveSubMenu('new')}
            onMouseLeave={() => setActiveSubMenu(null)}
            className={`px-3 py-1 cursor-default flex justify-between items-center relative ${
              activeSubMenu === 'new' ? 'bg-black text-white' : 'hover:bg-black hover:text-white'
            }`}
          >
            <span>New</span>
            <span>▶</span>

            {activeSubMenu === 'new' && (
              <div className="absolute bg-white text-black border-2 border-outset p-[2px] left-[144px] -top-1 w-[130px] flex flex-col z-[100000]">
                <div
                  role="button"
                  tabIndex={0}
                  onClick={(e) => {
                    e.stopPropagation();
                    handleCreateNewFolder();
                  }}
                  className="hover:bg-black hover:text-white px-2 py-1 cursor-default flex items-center gap-2"
                >
                  <img src="/images/icons/folder-16x16.png?v=2" className="w-3.5 h-3.5" alt="" />
                  <span>Folder</span>
                </div>
                <div
                  role="button"
                  tabIndex={0}
                  onClick={(e) => {
                    e.stopPropagation();
                    handleCreateNewTextFile();
                  }}
                  className="hover:bg-black hover:text-white px-2 py-1 cursor-default flex items-center gap-2"
                >
                  <img src="/images/icons/notepad-16x16.png?v=2" className="w-3.5 h-3.5" alt="" />
                  <span>Text Document</span>
                </div>
              </div>
            )}
          </div>

          <div className="h-[1px] bg-gray-400 my-1"></div>
          <div
            role="button"
            tabIndex={0}
            onClick={() => {
              openWindow({
                id: 'display-properties',
                title: 'Display Properties',
                appType: 'display-properties',
                icon: '/images/icons/themes-16x16.png?v=2',
                width: 360,
                height: 400,
              });
              setContextMenu(null);
            }}
            className="hover:bg-black hover:text-white px-3 py-1 cursor-default"
          >
            Properties
          </div>
        </div>
      )}

      {/* Icon Right-Click Context Menu */}
      {iconContextMenu && (
        <div
          className="context-menu absolute bg-white text-black border-2 border-outset p-[2px] z-[99999] select-none text-[11px] font-sans flex flex-col w-[140px] shadow"
          style={{
            left: `${iconContextMenu.x}px`,
            top: `${iconContextMenu.y}px`,
          }}
        >
          <div
            role="button"
            tabIndex={0}
            onClick={() => {
              handleIconDoubleClick(iconContextMenu.icon);
              setIconContextMenu(null);
            }}
            className="hover:bg-black hover:text-white px-3 py-1 cursor-default font-bold"
          >
            Open
          </div>
          {iconContextMenu.icon.id.startsWith('vfs-desktop-') && (
            <>
              <div className="h-[1px] bg-gray-400 my-1"></div>
              <div
                role="button"
                tabIndex={0}
                onClick={() => handleDeleteIcon(iconContextMenu.icon)}
                className="hover:bg-black hover:text-white px-3 py-1 cursor-default"
              >
                Delete
              </div>
            </>
          )}
        </div>
      )}

      {/* Custom Win98 Confirm Dialog Modal */}
      {confirmDialog && confirmDialog.isOpen && (
        <div className="absolute inset-0 flex items-center justify-center bg-black/20 z-[999999] select-none">
          <div className="os-window outset-deep bg-white w-[350px] text-black shadow-xl p-[2px]">
            <div className="window-titlebar flex items-center justify-between px-2 py-1 font-bold text-white bg-gradient-to-r from-black to-[#000] text-xs">
              <span className="truncate">{confirmDialog.title}</span>
              <button
                onClick={() => setConfirmDialog(null)}
                className="w-4 h-3.5 bg-white text-black flex items-center justify-center text-xs font-bold border border-outset active:border-inset"
              >
                ✕
              </button>
            </div>
            <div className="p-4 flex items-center gap-3">
              <img
                src="/images/icons/msg-warning-32x32.png?v=2"
                onError={(e) => {
                  (e.target as HTMLElement).style.display = 'none';
                }}
                className="w-8 h-8 flex-shrink-0 image-render-pixelated"
                alt="Warning"
              />
              <p className="text-xs leading-relaxed text-black break-words flex-1">{confirmDialog.message}</p>
            </div>
            <div className="flex justify-end gap-2 px-3 py-2 bg-white">
              <button
                onClick={() => confirmDialog.onConfirm()}
                className="px-4 py-1 text-xs text-black border outset-deep bg-white active:inset-deep font-sans outline-none min-w-[60px] cursor-pointer"
              >
                Yes
              </button>
              <button
                onClick={() => setConfirmDialog(null)}
                className="px-4 py-1 text-xs text-black border outset-deep bg-white active:inset-deep font-sans outline-none min-w-[60px] cursor-pointer"
              >
                No
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default Desktop;
