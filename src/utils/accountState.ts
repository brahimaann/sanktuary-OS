/**
 * Signed in, everything the desktop and apps keep in localStorage (theme, window places, icon layout, tabs, views,
 * drafts...) is also kept in the person's account (/api/state), so it follows them to every device.
 * Signed out, it stays in this browser only. Apps keep calling localStorage as before: writes are mirrored here.
 */
import { setTheme } from './theme';

type Api = (url: string, init?: RequestInit) => Promise<any>;
// Per browser, not per person: which account took this browser's old notes; a cache of the server's notifications
const LOCAL_ONLY = new Set(['sk_notes_moved', 'sk_notif_messages']);
const synced = (k: string) => /^sk[_:]/.test(k) && !LOCAL_ONLY.has(k);

const { setItem, removeItem } = Storage.prototype;
let push: ((k: string, v: string | null) => void) | null = null;
Storage.prototype.setItem = function (k: string, v: string) {
  setItem.call(this, k, v);
  if (push && this === localStorage && synced(k)) push(k, String(v));
};
Storage.prototype.removeItem = function (k: string) {
  removeItem.call(this, k);
  if (push && this === localStorage && synced(k)) push(k, null);
};

/** Load the account's saved state into this browser, then keep saving changes to it. Returns the detach. */
export function attachAccountState(api: Api) {
  let live = true;
  let set: Record<string, string> = {};
  let del: string[] = [];
  let timer = 0;
  const flush = () => {
    if (!Object.keys(set).length && !del.length) return;
    const body = JSON.stringify({ set, del });
    set = {};
    del = [];
    api('/api/state', { method: 'PUT', headers: { 'content-type': 'application/json' }, body }).catch(console.error);
  };
  const queue = (k: string, v: string | null) => {
    if (v === null) (delete set[k], del.push(k));
    else ((set[k] = v), (del = del.filter((d) => d !== k)));
    clearTimeout(timer);
    timer = window.setTimeout(flush, 800);
  };
  api('/api/state').then(({ state }: { state: Record<string, string> }) => {
    if (!live) return;
    const mine = Object.keys(state).length > 0;
    // The account's saved state wins; the first time an account syncs, it takes what this browser already had
    for (const [k, v] of Object.entries(state)) if (synced(k)) setItem.call(localStorage, k, v);
    if (!mine)
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i)!;
        if (synced(k)) set[k] = localStorage.getItem(k)!;
      }
    const t = localStorage.getItem('sk:theme');
    if (t === 'white' || t === 'dark') setTheme(t);
    push = queue;
    flush();
    window.dispatchEvent(new Event('sk-state'));
  }, console.error);
  const onHide = () => document.visibilityState === 'hidden' && flush();
  document.addEventListener('visibilitychange', onHide);
  return () => {
    live = false;
    push = null;
    clearTimeout(timer);
    flush();
    document.removeEventListener('visibilitychange', onHide);
  };
}
