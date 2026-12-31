import React, { useEffect, useState, useRef } from 'react';
import { useAuth } from '@clerk/react';
import { useWindowManager, AppType } from '../wm/manager';
import sound from '../utils/sound';
import SMark from './SMark';
import { SMood } from '../utils/dialog';
import { liveUser, useLiveEvent } from '../utils/live';
import NotificationTray from './Notifications';
import { getTheme, setTheme, type Theme } from '../utils/theme';
import { openStudio } from '../apps/Studio';
import { button } from '../apps/fileTypes';

interface MenuItem {
  id: string;
  label: string;
  title: string;
  appType: AppType;
  icon: string;
  width: number;
  height: number;
  props?: object;
  bold?: boolean;
}
const icon = (n: string) => `/images/icons/${n}`;
const STUDIO_MENU: MenuItem[] = [
  {
    id: 'sanktuary-network',
    label: 'Team Files',
    title: 'Team Files',
    appType: 'network',
    icon: icon('network-32x32.png?v=2'),
    width: 560,
    height: 420,
  },
  {
    id: 'studio',
    label: 'Projects & Board',
    title: 'Operations',
    appType: 'studio',
    icon: icon('media-player-32x32.png?v=2'),
    width: 960,
    height: 620,
    props: { tab: 'music' },
  },
];
// Bare bones (2026-12-31): the Start menu extras (Notepad, Calculator, games, Paint...) are frozen, not deleted.
const SHOW_EXTRAS = false;

const VISITOR_MENU: MenuItem[] = [
  {
    id: 'welcome',
    label: 'Welcome & tour',
    title: 'Welcome to Sanktuary',
    appType: 'welcome',
    icon: icon('help-32x32.png?v=2'),
    width: 520,
    height: 560,
    bold: true,
    props: { tour: true },
  },
  {
    id: 'profile-me',
    label: 'Log On...',
    title: 'Log On',
    appType: 'profile',
    icon: icon('logoff-32x32.png?v=2'),
    width: 420,
    height: 520,
  },
];

export const Taskbar: React.FC = () => {
  const { isSignedIn } = useAuth();
  const { windows, startMenuOpen, setStartMenuOpen, openWindow, focusWindow, minimizeWindow, closeWindow } = useWindowManager();
  // Phones: one button for the open windows, opening a list of them with their full names
  const [switcher, setSwitcher] = useState<DOMRect | null>(null);
  const switchRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!switcher) return;
    const close = (e: PointerEvent) => !switchRef.current?.contains(e.target as Node) && setSwitcher(null);
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, [switcher]);
  useEffect(() => {
    if (!windows.length) setSwitcher(null);
  }, [windows.length]);
  const current = windows.filter((w) => !w.isMinimized).sort((a, b) => b.zIndex - a.zIndex)[0];

  const [timeStr, setTimeStr] = useState('');
  // The S's mood and what it's saying (sayS in utils/dialog). Each event restarts its animation.
  const [s, setS] = useState<{ mood: SMood | 'idle'; line: string; n: number }>({ mood: 'idle', line: '', n: 0 });
  useEffect(() => {
    let t: ReturnType<typeof setTimeout>;
    const on = (e: Event) => {
      const { mood, line } = (e as CustomEvent<{ mood: SMood; line: string }>).detail;
      clearTimeout(t);
      setS((o) => ({ mood, line, n: o.n + 1 }));
      t = setTimeout(() => setS((o) => ({ ...o, mood: 'idle', line: '' })), line ? 5000 : 1200);
    };
    window.addEventListener('sk-s', on);
    return () => (window.removeEventListener('sk-s', on), clearTimeout(t));
  }, []);
  const [calendarOpen, setCalendarOpen] = useState(false);
  const startMenuRef = useRef<HTMLDivElement>(null);
  const startButtonRef = useRef<HTMLButtonElement>(null);

  // Local Echo pager states and effect
  const isPplsStoryRunning = windows.some((w) => w.appType === 'ppls-story');
  const [pagerBlink, setPagerBlink] = useState(true);

  useEffect(() => {
    if (!isPplsStoryRunning) return;
    const interval = setInterval(() => {
      setPagerBlink((b) => !b);
    }, 600);
    return () => clearInterval(interval);
  }, [isPplsStoryRunning]);

  const handlePagerClick = () => {
    sound.playDing();

    openWindow({
      id: 'ppls-local-echo',
      title: '📡 Local Echo Detector',
      appType: 'ppls-local-echo',
      icon: '/images/icons/my-computer-16x16.png?v=2',
      width: 460,
      height: 350,
    });
  };

  // Update clock every second
  useEffect(() => {
    const updateClock = () => {
      setTimeStr(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
    };

    updateClock();
    const interval = setInterval(updateClock, 1000);
    return () => clearInterval(interval);
  }, []);

  // Close start menu when clicking outside
  useEffect(() => {
    const handleOutsideClick = (e: MouseEvent) => {
      if (
        startMenuOpen &&
        startMenuRef.current &&
        !startMenuRef.current.contains(e.target as Node) &&
        startButtonRef.current &&
        !startButtonRef.current.contains(e.target as Node)
      ) {
        setStartMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutsideClick);
    return () => document.removeEventListener('mousedown', handleOutsideClick);
  }, [startMenuOpen, setStartMenuOpen]);

  const handleStartButtonClick = () => {
    setStartMenuOpen(!startMenuOpen);
  };

  const handleTaskClick = (id: string, focused: boolean, isMinimized: boolean) => {
    if (focused && !isMinimized) {
      minimizeWindow(id);
    } else {
      focusWindow(id);
    }
  };

  const launchApp = (id: string, title: string, appType: AppType, icon: string, width = 400, height = 300, props: any = {}) => {
    openWindow({
      id,
      title,
      appType,
      icon,
      width,
      height,
      appProps: props,
    });
    setStartMenuOpen(false);
  };

  return (
    <div className="taskbar absolute bottom-0 left-0 right-0 flex items-center bg-white border-t-2 border-black select-none z-[99999]">
      {/* Start Button */}
      <button
        ref={startButtonRef}
        onClick={handleStartButtonClick}
        aria-label="Sanktuary"
        title="Sanktuary"
        className={`start-button flex items-center justify-center h-[22px] px-2 m-[2px] outline-none ${startMenuOpen ? 'inset-deep' : ''}`}
      >
        <span key={s.n} className={`sk-s sk-s-${s.mood}`}>
          <SMark size={16} />
        </span>
      </button>
      {s.line && (
        <div key={`l${s.n}`} className="sk-s-says" role="status" onClick={() => setS((o) => ({ ...o, line: '' }))}>
          {s.line}
        </div>
      )}

      <div className="taskbar-divider h-5 w-[2px] mx-1 border-l border-gray-600 border-r border-white" />

      {/* Tasks list */}
      <div className="tasks flex flex-1 h-[24px] overflow-hidden items-center">
        {windows.map((win) => (
          <button
            key={win.id}
            onClick={() => handleTaskClick(win.id, win.focused, win.isMinimized)}
            className={`task flex items-center h-[22px] max-w-[150px] flex-1 px-1 m-[1px] text-xs text-black overflow-hidden text-ellipsis whitespace-nowrap outline-none ${
              win.focused && !win.isMinimized ? 'font-bold inset-deep' : ''
            }`}
          >
            {win.icon && <img src={win.icon} alt="" className="w-4 h-4 mr-1 image-render-pixelated flex-shrink-0" />}
            <span className="truncate">{win.title}</span>
          </button>
        ))}
      </div>

      {/* Phones: the window on top, and how many are open; a tap lists them all */}
      <div className="tasks-phone" ref={switchRef}>
        {windows.length > 0 && (
          <button
            className={`task-switch ${switcher ? 'inset-deep' : ''}`}
            aria-expanded={!!switcher}
            aria-label={`Open windows (${windows.length})`}
            onClick={(e) => setSwitcher(switcher ? null : e.currentTarget.getBoundingClientRect())}
          >
            {current?.icon && <img src={current.icon} alt="" className="w-4 h-4 image-render-pixelated flex-shrink-0" />}
            <span className="truncate">{current ? current.title : 'Desktop'}</span>
            <span className="task-count">{windows.length}</span>
          </button>
        )}
        {switcher && (
          <div
            role="menu"
            className="sk-menu sk-switcher"
            style={{ position: 'absolute', left: 4, top: 'auto', bottom: 'calc(100% + 4px)', maxHeight: switcher.top - 12 }}
          >
            <div className="sk-menu-head">Open windows</div>
            {[...windows].reverse().map((w) => (
              <div key={w.id} className={`sk-switch-row ${w.id === current?.id ? 'on' : ''}`}>
                <button role="menuitem" onClick={() => (focusWindow(w.id), setSwitcher(null))}>
                  {w.icon ? <img src={w.icon} alt="" className="w-4 h-4 image-render-pixelated flex-shrink-0" /> : <span className="w-4" />}
                  <span className="truncate">{w.title}</span>
                </button>
                <button aria-label={`Close ${w.title}`} title="Close" onClick={() => closeWindow(w.id)}>
                  ×
                </button>
              </div>
            ))}
            <button
              className="sk-switch-desk"
              onClick={() => (windows.forEach((w) => !w.isMinimized && minimizeWindow(w.id)), setSwitcher(null))}
            >
              Show the desktop
            </button>
          </div>
        )}
      </div>

      <div className="taskbar-divider h-5 w-[2px] mx-1 border-l border-gray-600 border-r border-white" />

      {/* Tray */}
      <div
        className="tray flex items-center h-[22px] px-2 m-[2px] bg-white border-2 border-inset text-xs text-black"
        style={{ borderStyle: 'solid', borderColor: '#000' }}
      >
        <ThemeTray />
        <TeamsTray />
        <NotificationTray />
        {isPplsStoryRunning && (
          <button
            onClick={handlePagerClick}
            className={`mr-2 cursor-pointer border-none bg-transparent outline-none flex items-center justify-center ${
              pagerBlink ? 'opacity-100' : 'opacity-30'
            }`}
            style={{
              transition: 'opacity 0.25s',
              fontSize: 14,
              lineHeight: 1,
            }}
            title="📡 Click to check local history echo"
          >
            <img src="/images/icons/mail-16x16.png?v=2" alt="" className="w-4 h-4 image-render-pixelated" />
          </button>
        )}
        <img src="/images/icons/speaker-16x16.png?v=2" alt="Volume" className="tray-speaker w-4 h-4 mr-2 image-render-pixelated" />
        <span
          role="button"
          tabIndex={0}
          className="taskbar-time cursor-pointer select-none px-1 hover:bg-black hover:text-white"
          onClick={() => setCalendarOpen(!calendarOpen)}
          title="Click to view calendar & clock"
        >
          {timeStr}
        </span>
        {/* Log On (visitors) / your account (members), in the corner */}
        <button
          onClick={() =>
            openWindow({
              id: 'profile-me',
              title: isSignedIn ? 'My Account' : 'Log On',
              appType: 'profile',
              icon: icon('logoff-32x32.png?v=2'),
              width: 420,
              height: 520,
            })
          }
          className="ml-1 cursor-pointer border-none bg-transparent outline-none flex items-center"
          style={{ fontSize: 14, lineHeight: 1 }}
          title={isSignedIn ? 'My account' : 'Log on'}
          aria-label={isSignedIn ? 'My account' : 'Log on'}
        >
          <img src="/images/icons/logoff-16x16.png?v=2" alt="" className="w-4 h-4 image-render-pixelated" />
        </button>
      </div>

      {/* Mini Calendar Popup */}
      {calendarOpen && <MiniCalendarPopup onClose={() => setCalendarOpen(false)} />}

      {/* Start Menu */}
      {startMenuOpen && (
        <div
          ref={startMenuRef}
          className="start-menu outset-deep z-[1000000] text-black"
          style={{
            left: 0,
            bottom: 'calc(100% + 1px)',
            height: 'auto',
          }}
        >
          {/* Side Logo bar */}
          <div className="start-menu-titlebar w-[30px]" />

          {/* Menu Items */}
          <ul className="flex-1 list-none p-1 m-0 text-xs">
            {/* Members: the studio first. Visitors: the tour and the way in. */}
            {(isSignedIn ? STUDIO_MENU : VISITOR_MENU).map((m) => (
              <li key={m.id} className="hover:bg-black hover:text-white group">
                <button
                  onClick={() => launchApp(m.id, m.title, m.appType, m.icon, m.width, m.height, m.props)}
                  className={`w-full text-left py-1 px-2 flex items-center ${m.bold ? 'font-bold' : ''}`}
                >
                  <img src={m.icon} alt="" className="w-6 h-6 mr-3 image-render-pixelated" />
                  <span>{m.label}</span>
                </button>
              </li>
            ))}
            {SHOW_EXTRAS && (
              <>
                <hr className="my-1 border-t border-gray-400 border-b border-white" />
                <li className="hover:bg-black hover:text-white group">
                  <button
                    onClick={() =>
                      launchApp('my-computer', 'My Computer', 'directory', '/images/icons/my-computer-16x16.png?v=2', 680, 500)
                    }
                    className="w-full text-left py-1 px-2 flex items-center"
                  >
                    <img src="/images/icons/my-computer-32x32.png?v=2" alt="" className="w-6 h-6 mr-3 image-render-pixelated" />
                    <span>My Computer</span>
                  </button>
                </li>
                <li className="hover:bg-black hover:text-white group">
                  <button
                    onClick={() => launchApp('notepad', 'Untitled - Notepad', 'notepad', '/images/icons/notepad-16x16.png?v=2', 480, 360)}
                    className="w-full text-left py-1 px-2 flex items-center"
                  >
                    <img src="/images/icons/notepad-32x32.png?v=2" alt="" className="w-6 h-6 mr-3 image-render-pixelated" />
                    <span>Notepad</span>
                  </button>
                </li>
                <li className="hover:bg-black hover:text-white group">
                  <button
                    onClick={() => launchApp('calculator', 'Calculator', 'calculator', '/images/icons/calculator-16x16.png?v=2', 260, 260)}
                    className="w-full text-left py-1 px-2 flex items-center"
                  >
                    <img src="/images/icons/calculator-32x32.png?v=2" alt="" className="w-6 h-6 mr-3 image-render-pixelated" />
                    <span>Calculator</span>
                  </button>
                </li>
                <li className="hover:bg-black hover:text-white group">
                  <button
                    onClick={() => launchApp('soundrec', 'Sound Recorder', 'soundrec', '/images/icons/speaker-16x16.png?v=2', 400, 360)}
                    className="w-full text-left py-1 px-2 flex items-center"
                  >
                    <img src="/images/icons/speaker-32x32.png?v=2" alt="" className="w-6 h-6 mr-3 image-render-pixelated" />
                    <span>Sound Recorder</span>
                  </button>
                </li>
                <li className="hover:bg-black hover:text-white group">
                  <button
                    onClick={() =>
                      launchApp('ppls-story', 'Ppls Library', 'ppls-story', '/images/icons/ppls-story-32x32.svg?v=2', 800, 600)
                    }
                    className="w-full text-left py-1 px-2 flex items-center"
                  >
                    <img src="/images/icons/ppls-story-32x32.svg?v=2" alt="" className="w-6 h-6 mr-3 image-render-pixelated" />
                    <span>Ppls Library</span>
                  </button>
                </li>

                <hr className="my-1 border-t border-gray-400 border-b border-white" />

                <li className="hover:bg-black hover:text-white group">
                  <button
                    onClick={() =>
                      launchApp(
                        'pinball',
                        '3D Pinball for Windows - Space Cadet',
                        'iframe',
                        '/images/icons/pinball-16x16.png?v=2',
                        600,
                        440,
                        {
                          src: '/programs/pinball/space-cadet.html',
                        },
                      )
                    }
                    className="w-full text-left py-1 px-2 flex items-center"
                  >
                    <img src="/images/icons/pinball-32x32.png?v=2" alt="" className="w-6 h-6 mr-3 image-render-pixelated" />
                    <span>3D Pinball</span>
                  </button>
                </li>
                <li className="hover:bg-black hover:text-white group">
                  <button
                    onClick={() =>
                      launchApp('paint', 'untitled - Paint', 'iframe', '/images/icons/paint-16x16.png?v=2', 800, 600, {
                        src: '/programs/jspaint/index.html',
                      })
                    }
                    className="w-full text-left py-1 px-2 flex items-center"
                  >
                    <img src="/images/icons/paint-32x32.png?v=2" alt="" className="w-6 h-6 mr-3 image-render-pixelated" />
                    <span>Paint</span>
                  </button>
                </li>
                <li className="hover:bg-black hover:text-white group">
                  <button
                    onClick={() =>
                      launchApp(
                        'display-properties',
                        'Display Properties',
                        'display-properties',
                        '/images/icons/themes-16x16.png?v=2',
                        360,
                        400,
                      )
                    }
                    className="w-full text-left py-1 px-2 flex items-center"
                  >
                    <img src="/images/icons/themes-32x32.png?v=2" alt="" className="w-6 h-6 mr-3 image-render-pixelated" />
                    <span>Display Properties</span>
                  </button>
                </li>
              </>
            )}
          </ul>
        </div>
      )}
    </div>
  );
};
export default Taskbar;

/** Dark / White switch. A half-filled pixel square: the filled half is the theme you'd switch to. */
const ThemeTray: React.FC = () => {
  const [theme, setT] = useState<Theme>(getTheme);
  useEffect(() => {
    const on = () => setT(getTheme());
    window.addEventListener('sk-theme', on);
    return () => window.removeEventListener('sk-theme', on);
  }, []);
  const next: Theme = theme === 'dark' ? 'white' : 'dark';
  return (
    <button
      onClick={() => setTheme(next)}
      aria-label={next === 'white' ? 'Switch to white' : 'Switch to dark'}
      title={next === 'white' ? 'White' : 'Dark'}
      className="mr-2 cursor-pointer border-none bg-transparent outline-none flex items-center justify-center p-0"
    >
      <svg width="12" height="12" viewBox="0 0 12 12" shapeRendering="crispEdges" aria-hidden="true">
        <rect x="0.5" y="0.5" width="11" height="11" fill="none" stroke="#000" />
        <rect x="6" y="1" width="5" height="10" fill="#000" />
      </svg>
    </button>
  );
};

/** Envelope in the tray when a Teams message arrives while its chat window isn't in front. Click opens Teams. */
const TeamsTray: React.FC = () => {
  const { windows, openWindow } = useWindowManager();
  const [unread, setUnread] = useState(0);
  useLiveEvent('message', (m: { channel: string; user: string }) => {
    if (m.user === liveUser()) return;
    const w = windows.find((x) => x.id === `chat-${m.channel}`);
    if (w && w.focused && !w.isMinimized && document.hasFocus()) return;
    setUnread((n) => n + 1); // the sound comes with the pop-up (Notifications.tsx)
  });
  if (!unread) return null;
  return (
    <button
      onClick={() => {
        setUnread(0);
        openWindow({
          id: 'teams',
          title: 'Messages',
          icon: '/images/icons/outlook-express-16x16.png?v=2',
          appType: 'teams',
          width: 300,
          height: 520,
        });
      }}
      title={`${unread} new message(s) — open Messages`}
      className="mr-2 cursor-pointer border-none bg-transparent outline-none flex items-center gap-1"
    >
      <img src="/images/icons/mail-16x16.png?v=2" alt="" style={{ width: 16, height: 16 }} />
      <b>{unread}</b>
    </button>
  );
};

/** Authentic Windows 98 Mini Calendar Tray Popup */
const MiniCalendarPopup: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const { openWindow } = useWindowManager();
  const [viewDate, setViewDate] = useState(() => new Date());
  const [now, setNow] = useState(() => new Date());
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    const handleOutside = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        onClose();
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, [onClose]);

  const year = viewDate.getFullYear();
  const month = viewDate.getMonth();
  const monthName = viewDate.toLocaleString('default', { month: 'long' });

  // First day of month (0 = Sunday, 1 = Monday...)
  const firstDay = new Date(year, month, 1).getDay();
  const daysInMonth = new Date(year, month + 1, 0).getDate();

  const prevMonth = () => setViewDate(new Date(year, month - 1, 1));
  const nextMonth = () => setViewDate(new Date(year, month + 1, 1));

  const isCurrentDay = (d: number) => now.getFullYear() === year && now.getMonth() === month && now.getDate() === d;

  return (
    <div
      ref={ref}
      className="outset-deep"
      style={{
        position: 'fixed',
        right: 4,
        bottom: 'calc(100% + 2px)',
        zIndex: 1000001,
        width: 220,
        background: '#fff',
        padding: 4,
        fontFamily: 'Tahoma, sans-serif',
        fontSize: 11,
        userSelect: 'none',
      }}
    >
      {/* Title bar */}
      <div
        style={{
          background: '#000',
          color: '#fff',
          fontWeight: 700,
          padding: '2px 4px',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          marginBottom: 4,
        }}
      >
        <span>Date &amp; Time</span>
        <button
          onClick={onClose}
          style={{
            background: '#fff',
            color: '#000',
            border: '1px outset #fff',
            fontSize: 10,
            lineHeight: 1,
            padding: '1px 3px',
            cursor: 'pointer',
          }}
        >
          ✕
        </button>
      </div>

      {/* Month / Year header with navigation */}
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          marginBottom: 4,
          padding: '2px 4px',
        }}
      >
        <button onClick={prevMonth} style={{ ...button, padding: '1px 5px', fontSize: 10 }} title="Previous Month">
          ◀
        </button>
        <b style={{ fontSize: 11 }}>
          {monthName} {year}
        </b>
        <button onClick={nextMonth} style={{ ...button, padding: '1px 5px', fontSize: 10 }} title="Next Month">
          ▶
        </button>
      </div>

      {/* Calendar Grid */}
      <div
        style={{
          background: '#fff',
          border: '2px inset #808080',
          padding: 2,
        }}
      >
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(7, 1fr)',
            textAlign: 'center',
            fontWeight: 700,
            fontSize: 10,
            color: '#666',
            borderBottom: '1px solid #fff',
            paddingBottom: 2,
          }}
        >
          {['S', 'M', 'T', 'W', 'T', 'F', 'S'].map((day, i) => (
            <span key={i}>{day}</span>
          ))}
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)', textAlign: 'center', fontSize: 11, gap: 1, marginTop: 2 }}>
          {Array.from({ length: firstDay }).map((_, i) => (
            <span key={`empty-${i}`} />
          ))}
          {Array.from({ length: daysInMonth }).map((_, i) => {
            const dayNum = i + 1;
            const current = isCurrentDay(dayNum);
            return (
              <span
                key={dayNum}
                style={{
                  padding: '2px 0',
                  background: current ? '#000' : 'transparent',
                  color: current ? '#fff' : '#000',
                  fontWeight: current ? 700 : 400,
                  borderRadius: 1,
                }}
              >
                {dayNum}
              </span>
            );
          })}
        </div>
      </div>

      {/* Live Digital Clock Time */}
      <div
        style={{
          marginTop: 4,
          display: 'flex',
          justifyContent: 'center',
          alignItems: 'center',
          gap: 6,
          background: '#101410',
          border: '2px inset #808080',
          padding: '2px 6px',
        }}
      >
        <span style={{ color: '#00ff66', fontFamily: 'monospace', fontSize: 13, fontWeight: 700, letterSpacing: 1 }}>
          {now.toLocaleTimeString()}
        </span>
      </div>

      {/* Open Calendar button */}
      <div style={{ marginTop: 4, display: 'flex', justifyContent: 'center' }}>
        <button
          onClick={() => {
            openStudio(openWindow, 'calendar');
            onClose();
          }}
          style={{ ...button, width: '100%', fontSize: 11, padding: '3px 6px', fontWeight: 700 }}
        >
          Open Studio Calendar
        </button>
      </div>
    </div>
  );
};
