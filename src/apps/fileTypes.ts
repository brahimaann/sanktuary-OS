import type { CSSProperties } from 'react';
import { dialog } from '../utils/dialog';
// Camera RAW: the server previews the JPEG inside (see RAW_PHOTO in server/index.mjs)
const RAW = 'cr2 cr3 nef nrw arw srf sr2 dng raf orf rw2 pef srw 3fr erf kdc iiq';
export const isRaw = (name: string) => RAW.split(' ').includes(name.split('.').pop()?.toLowerCase() || '');

type FileKind = 'image' | 'audio' | 'video' | 'pdf' | 'doc' | 'sheet' | 'text' | 'other';

const EXTENSIONS: Record<Exclude<FileKind, 'other'>, string> = {
  image: `jpg jpeg png gif webp avif svg tif tiff psd ai ${RAW}`,
  audio: 'mp3 wav flac m4a aac ogg aif aiff logicx',
  video: 'mp4 m4v mov webm',
  pdf: 'pdf',
  doc: 'docx',
  sheet: 'xlsx xls ods csv',
  text: 'txt md json lrc srt vtt log xml html htm css js jsx ts tsx py yml yaml ini cfg toml sh bat ps1',
};
const KINDS = Object.fromEntries(Object.entries(EXTENSIONS).flatMap(([kind, exts]) => exts.split(' ').map((ext) => [ext, kind]))) as Record<
  string,
  FileKind
>;

/** Extensions of these kinds, comma separated (Team Files' Photos / Audio / Video / Documents views). */
export const extsOf = (...kinds: Exclude<FileKind, 'other'>[]) => kinds.map((k) => EXTENSIONS[k].replace(/ /g, ',')).join(',');

export const fileKind = (name: string): FileKind => KINDS[name.split('.').pop()?.toLowerCase() || ''] || 'other';

/** Browsers can't show these, so the server converts them (?preview) — see thumb() in server/index.mjs. */
export const needsConversion = (name: string) => /\.(psd|tiff?|ai)$/i.test(name) || isRaw(name);

/**
 * Play / show the server's lighter copy (?preview) instead of the original: a 256 kbps MP3 for WAV/AIFF/FLAC
 * (~1/5 the size) and a 2400 px WebP for photos and artwork. Download always gets the original.
 */
export const lightAudio = (name: string) => /\.(wav|aiff?|flac)$/i.test(name);
export const lightImage = (name: string) => /\.(jpe?g|png|webp|avif|tiff?|psd|ai)$/i.test(name) || isRaw(name);

/** Thumbnails are generated server-side for these (see THUMBABLE in server/index.mjs). */
export const hasThumb = (name: string) => /\.(jpe?g|png|webp|gif|avif|tiff?|psd|ai)$/i.test(name) || isRaw(name);

const ICONS: Record<FileKind | 'folder', string> = {
  folder: 'folder',
  image: 'image-jpeg',
  audio: 'sound',
  video: 'video',
  pdf: 'document',
  doc: 'doc',
  sheet: 'document',
  text: 'notepad-file',
  other: 'document',
};

export const fileIcon = (name: string, isDir: boolean, size: 16 | 32 = 16) =>
  `/images/icons/${ICONS[isDir ? 'folder' : fileKind(name)]}-${size}x${size}.png?v=2`;

export const formatSize = (b: number) =>
  b < 1024
    ? `${b} bytes`
    : b < 1048576
      ? `${Math.ceil(b / 1024)} KB`
      : b < 1073741824
        ? `${(b / 1048576).toFixed(1)} MB`
        : `${(b / 1073741824).toFixed(2)} GB`;

/** Phones/tablets: open things with one tap instead of a double-click. */
export const isTouch = typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches;

/** The paragraph font: Fixedsys, the 1-bit terminal face CITIES and the public pages use (Pixelify while it loads). */
export const FONT = "'Fixedsys Excelsior', 'Pixelify Sans', monospace";

export const shell: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  width: '100%',
  height: '100%',
  background: '#fff',
  fontFamily: FONT,
  fontSize: 11,
  overflow: 'hidden',
};
export const button: CSSProperties = {
  fontFamily: 'inherit',
  fontSize: 11,
  padding: '2px 8px',
  background: '#fff',
  minHeight: isTouch ? 32 : undefined,
  borderTop: '1px solid #fff',
  borderLeft: '1px solid #fff',
  borderRight: '1px solid #000',
  borderBottom: '1px solid #000',
};

/**
 * Saves a file to this device. Phones get the share sheet, whose "Save Image" puts pictures straight into Photos
 * (a plain download on iPhone only opens the picture in a tab); computers get a normal download.
 * Returns what happened: 'shared' | 'cancelled' | 'downloaded'.
 */
/** Phones save through the share sheet only up to this size: bigger files would fill the phone's memory first. */
export const SHARE_LIMIT = 1.5 * 1024 ** 3;

/**
 * Fetches a file from the server with a fresh sign-in, reporting bytes as they arrive (for a progress bar),
 * so a phone can hand it to the share sheet ("Save Video" puts a clip in Photos).
 */
export async function fetchForSave(url: string, token: string | null, onProgress?: (done: number, total: number) => void) {
  const res = await fetch(url, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  if (!res.ok) throw new Error((await res.text()) || `Download failed (${res.status})`);
  const total = Number(res.headers.get('content-length')) || 0;
  if (total > SHARE_LIMIT) {
    res.body?.cancel();
    return null; // too big to hold in a phone's memory: the caller falls back to a plain download
  }
  const parts: Uint8Array[] = [];
  const reader = res.body!.getReader();
  let done = 0;
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    parts.push(chunk.value);
    done += chunk.value.length;
    onProgress?.(done, total);
  }
  return new Blob(parts as BlobPart[], { type: res.headers.get('content-type') || '' });
}

export const saveToDevice = (blob: Blob, name: string) => saveFilesToDevice([new File([blob], name, { type: blob.type })]);

/** Several files at once (a carousel's slides): one share sheet ("Save N Images") on phones, downloads elsewhere. */
export async function saveFilesToDevice(files: File[]) {
  if (isTouch && navigator.canShare?.({ files })) {
    for (let tries = 0; tries < 2; tries++) {
      try {
        await navigator.share({ files });
        return 'shared';
      } catch (e) {
        const why = (e as Error).name;
        if (why === 'AbortError') return 'cancelled'; // closed the share sheet: nothing else to do
        // A long download uses up the tap that allowed the share sheet: one more tap opens it
        if (why !== 'NotAllowedError' || tries) break;
        const what = files.length > 1 ? `${files.length} files are` : `${files[0].name} is`;
        if (!(await dialog.confirm(`${what} ready. Save to this phone?`, { ok: 'Save', cancel: 'Not now' }))) return 'cancelled';
      }
    }
  }
  for (const f of files) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(f);
    a.download = f.name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
    await new Promise((r) => setTimeout(r, 250)); // browsers drop downloads started all in the same instant
  }
  return 'downloaded';
}
