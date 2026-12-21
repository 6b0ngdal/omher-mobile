import { useEffect, useRef, useState, type MouseEvent, type ReactNode, type TouchEvent, type WheelEvent } from "react";
import { createPortal } from "react-dom";
import type { MediaFile } from "../../lib/protocol";
import { saveBase64File } from "../../lib/fileLinks";
import { canOpenFiles, openMedia, revealLabel } from "../../lib/openMedia";
import { getStore, useStore } from "../../state/store";
import { CopyButton } from "./Copy";
import { fileName, fileSize, mediaKind, type MediaKind } from "./mediaLines";
import "./media.css";
import { t } from "../../i18n";
import { phonePage, remoteOnly } from "../../app/remote";
import { useNarrow } from "../../app/narrow";
import { useBackLayer } from "../../app/backLayers";
import { useTermSheet } from "../../sessions/term/useTermSheet";
import { CloseIcon } from "../../ui";

type Loaded =
  | { state: "loading" }
  | { state: "error" }
  | { state: "ready"; file: MediaFile; url: string | null };

type Read = (bot: string, path: string, info?: boolean) => Promise<MediaFile>;
type Got = { file: MediaFile; url: string | null };

/** Files already read, by bot + path + info: a tile that mounts again (the chat re-opened, a thread switched, a long
 *  history scrolled) shows its picture at once instead of asking the bridge for the bytes again. The newest
 *  MEDIA_KEEP stay; an older one's blob URL is dropped. A failed read is not kept, so Retry reads again. */
const MEDIA_KEEP = 48;
const pending = new Map<string, Promise<Got>>();
const done = new Map<string, Got>();
const shown = new Map<string, number>(); // tiles on screen per key: their blob URL is never dropped under them
const keyOf = (bot: string, path: string, info: boolean) => `${bot}\u0000${path}\u0000${info ? 1 : 0}`;

export function loadMedia(read: Read, bot: string, path: string, info: boolean): Promise<Got> {
  const key = keyOf(bot, path, info);
  const hit = done.get(key);
  if (hit) {
    done.delete(key); // newest last
    done.set(key, hit);
    return Promise.resolve(hit);
  }
  const inflight = pending.get(key);
  if (inflight) return inflight; // two tiles of the same file (a grid, the chat and a thread) share one read
  const p = read(bot, path, info)
    .then(async (file): Promise<Got> => {
      let url: string | null = null;
      if (file.data_base64 && !file.too_big) {
        const blob = await (await fetch(`data:${file.mime};base64,${file.data_base64}`)).blob();
        url = URL.createObjectURL(blob);
      }
      const got = { file: { ...file, data_base64: undefined }, url };
      done.set(key, got);
      trimMedia();
      return got;
    })
    .finally(() => pending.delete(key));
  pending.set(key, p);
  return p;
}

function trimMedia(): void {
  for (const [old, v] of done) {
    if (done.size <= MEDIA_KEEP) break;
    if (shown.get(old)) continue;
    done.delete(old);
    if (v.url) URL.revokeObjectURL(v.url);
  }
}

/** A tile showing the file (`on`) or gone: a file nobody shows can be dropped once more than MEDIA_KEEP are kept. */
export function showMedia(bot: string, path: string, info: boolean, on: boolean): void {
  const key = keyOf(bot, path, info);
  const n = (shown.get(key) ?? 0) + (on ? 1 : -1);
  if (n > 0) shown.set(key, n);
  else shown.delete(key);
  if (!on) trimMedia();
}

/** A file already read, or nothing (the first frame of a tile that mounts again). */
export const loadedMedia = (bot: string, path: string, info: boolean): Got | undefined => done.get(keyOf(bot, path, info));

/** For tests: forget every file read. */
export function forgetMedia(): void {
  for (const v of done.values()) if (v.url) URL.revokeObjectURL(v.url);
  done.clear();
  pending.clear();
  shown.clear();
}

/** Reads one file through `media.read` (once: see loadMedia): bytes as a blob URL for images, video and audio; name
 *  and size only for a file card. A new `nonce` (the error row's Retry) reads it again. */
function useMedia(bot: string, path: string, kind: MediaKind, nonce = 0): Loaded {
  const { readMedia } = useStore();
  const info = kind === "file";
  const [loaded, setLoaded] = useState<Loaded>(() => {
    const got = loadedMedia(bot, path, info);
    return got ? { state: "ready", ...got } : { state: "loading" };
  });
  useEffect(() => {
    showMedia(bot, path, info, true);
    return () => showMedia(bot, path, info, false);
  }, [bot, path, info]);
  useEffect(() => {
    let alive = true;
    const got = loadedMedia(bot, path, info);
    if (got) {
      setLoaded((l) => (l.state === "ready" && l.url === got.url && l.file === got.file ? l : { state: "ready", ...got }));
      return;
    }
    setLoaded({ state: "loading" });
    loadMedia(readMedia, bot, path, info)
      .then((g) => alive && setLoaded({ state: "ready", ...g }))
      .catch(() => alive && setLoaded({ state: "error" }));
    return () => {
      alive = false;
    };
  }, [bot, path, info, readMedia, nonce]);
  return loaded;
}

/** How a set of files lays out: one picture keeps its own shape (up to 420px); two or more pictures go in a
 *  grid of at most 2 per row. A video, an audio player and a file row always take a whole row. */
export const gridOf = (kinds: MediaKind[]) => (kinds.filter((k) => k === "image").length > 1 ? 2 : 1);

/** Files the bot sent (`MEDIA:` lines), shown under its answer in order, in the bubble's column. */
export function MediaList({ bot, paths }: { bot: string; paths: string[] }) {
  return (
    <div className="media" data-testid="media" data-grid={gridOf(paths.map(mediaKind))}>
      {paths.map((p, i) => (
        <MediaItem key={`${i}:${p}`} bot={bot} path={p} />
      ))}
    </div>
  );
}

function MediaItem({ bot, path }: { bot: string; path: string }) {
  const kind = mediaKind(path);
  const [nonce, setNonce] = useState(0);
  const m = useMedia(bot, path, kind, nonce);
  if (m.state === "loading") return <div className={`media-skel media-skel-${kind}`} data-testid="media-loading" aria-label={t("md.loading")} />;
  if (m.state === "error")
    return (
      <div className="media-err" data-testid="media-error" title={path}>
        {t("md.failed")} <span>· {fileName(path)}</span>
        <button type="button" className="media-retry" data-testid="media-retry" onClick={() => setNonce((n) => n + 1)}>
          {t("md.retry")}
        </button>
      </div>
    );
  const { file, url } = m;
  if (url && kind === "image") return <WithActions file={file} kind="image"><ImageTile url={url} name={file.name} /></WithActions>;
  if (url && kind === "video")
    return (
      <WithActions file={file} kind="video">
        <video className="media-video" data-testid="media-video" src={url} controls preload="metadata" />
      </WithActions>
    );
  if (url && kind === "audio") return <audio className="media-audio" data-testid="media-audio" src={url} controls />;
  return <FileCard bot={bot} file={file} />;
}

/** Open a file the bot sent (or show it in Finder / Explorer); a refusal shows on the app's error line. */
async function openFile(path: string, reveal: boolean): Promise<void> {
  try {
    await openMedia(path, reveal);
  } catch (e) {
    getStore().dispatch({ type: "error", message: t("md.openFailed", { error: (e as { message?: string })?.message || String(e) }) });
  }
}

/** Whether a picture or video the bot sent gets its actions row: in the desktop app, for a file on this computer. */
export const showsActions = (file: MediaFile, desktop: boolean = canOpenFiles()): boolean => desktop && !file.remote && !remoteOnly();

/** Open and Show in Finder (and Copy path under a picture). They show on hover or keyboard focus of their file. */
function FileActs({ path, reveal, copy }: { path: string; reveal: boolean; copy?: boolean }) {
  return (
    <span className="media-acts">
      <button type="button" data-testid="media-open" onClick={() => void openFile(path, false)}>
        {t("md.open")}
      </button>
      {reveal && (
        <button type="button" data-testid="media-reveal" onClick={() => void openFile(path, true)}>
          {revealLabel()}
        </button>
      )}
      {copy && <CopyButton className="media-copy" testId="media-copy" text={() => path} />}
    </span>
  );
}

/** The row under a picture or a video the bot sent: its name and size. Open, Show in Finder and Copy path show over
 *  the picture's top right corner while the pointer is on it (or a button has keyboard focus), so a few pictures in a
 *  row read as pictures, not as rows of buttons. */
export function MediaActions({ file }: { file: MediaFile }) {
  return (
    <div className="media-meta" data-testid="media-actions" title={file.path}>
      <span className="media-name" data-testid="media-file-name">
        {file.name}
      </span>
      <span className="media-size" data-testid="media-file-size">
        {fileSize(file.size)}
      </span>
      <FileActs path={file.path} reveal copy />
    </div>
  );
}

/** A tile with its actions row under it, one grid cell wide (the tile alone where there are no actions). */
export function WithActions({ file, kind, children, desktop = canOpenFiles() }: { file: MediaFile; kind: "image" | "video"; children: ReactNode; desktop?: boolean }) {
  if (!showsActions(file, desktop)) return <>{children}</>;
  return (
    <div className={`media-box media-box-${kind}`} data-testid="media-box">
      {children}
      <MediaActions file={file} />
    </div>
  );
}

export function ImageTile({ url, name }: { url: string; name: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="media-img" data-testid="media-image" onClick={() => setOpen(true)} aria-label={t("md.openOf", { name })}>
        <img src={url} alt={name} draggable={false} />
      </button>
      {open && <Lightbox url={url} name={name} onClose={() => setOpen(false)} />}
    </>
  );
}

/** The full-size image over the page: a click or Escape closes it, the wheel zooms. A step screenshot (rule 53) opens
 *  it too. On a phone two fingers pinch it from 1x to 4x, and a double tap on the picture zooms it in (2.5x) or back
 *  (a single tap still closes it, once a second tap is no longer coming). */
export function Lightbox({ url, name, onClose }: { url: string; name: string; onClose: () => void }) {
  const [{ zoom, x, y }, setView] = useState({ zoom: 1, x: 0, y: 0 });
  const narrow = useNarrow();
  useBackLayer(narrow, onClose);
  const box = useTermSheet(onClose, ".media-close");
  const image = useRef<HTMLImageElement>(null);
  const gesture = useRef<
    | { distance: number; zoom: number }
    | { left: number; top: number; maxX: number; maxY: number }
    | null
  >(null);
  const tap = useRef<{ at: number; close: ReturnType<typeof setTimeout> | null }>({ at: 0, close: null });
  useEffect(() => {
    const center = () => {
      gesture.current = null;
      setView((v) => ({ zoom: v.zoom, x: 0, y: 0 }));
    };
    window.addEventListener("resize", center);
    return () => {
      window.removeEventListener("resize", center);
      clearTimeout(tap.current.close ?? undefined);
    };
  }, []);
  const scaled = (z: number) => ({ zoom: Math.min(4, Math.max(1, z)), x: 0, y: 0 });
  const onWheel = (e: WheelEvent) => setView((v) => scaled(v.zoom * (e.deltaY < 0 ? 1.1 : 1 / 1.1)));
  const apart = (e: TouchEvent) => Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
  const start = (e: TouchEvent<HTMLDivElement>) => {
    e.stopPropagation();
    clearTimeout(tap.current.close ?? undefined);
    gesture.current = null;
    const img = image.current;
    if (e.touches.length === 2) {
      tap.current = { at: 0, close: null };
      gesture.current = { distance: Math.max(1, apart(e)), zoom };
    } else if (e.touches.length === 1 && zoom > 1 && img) {
      gesture.current = {
        left: e.touches[0].clientX - x,
        top: e.touches[0].clientY - y,
        maxX: Math.max(0, (img.offsetWidth * zoom - e.currentTarget.clientWidth) / 2),
        maxY: Math.max(0, (img.offsetHeight * zoom - e.currentTarget.clientHeight) / 2),
      };
    }
  };
  const move = (e: TouchEvent) => {
    const from = gesture.current;
    if (!from) return;
    if ("distance" in from) {
      if (e.touches.length === 2) setView(scaled(from.zoom * apart(e) / from.distance));
    } else if (e.touches.length === 1) {
      setView({
        zoom,
        x: Math.max(-from.maxX, Math.min(from.maxX, e.touches[0].clientX - from.left)),
        y: Math.max(-from.maxY, Math.min(from.maxY, e.touches[0].clientY - from.top)),
      });
    }
  };
  const end = () => { gesture.current = null; };
  const touch = narrow ? { onTouchStart: start, onTouchMove: move, onTouchEnd: end, onTouchCancel: end } : {};
  const onImgClick = narrow
    ? (e: MouseEvent) => {
        e.stopPropagation();
        const now = Date.now();
        clearTimeout(tap.current.close ?? undefined);
        if (now - tap.current.at < 300) {
          tap.current = { at: 0, close: null };
          setView((v) => scaled(v.zoom > 1.2 ? 1 : 2.5));
          return;
        }
        tap.current = { at: now, close: setTimeout(onClose, 300) };
      }
    : undefined;
  // On <body>: the thread is masked and scrolls, which would clip a fixed overlay inside it.
  return createPortal(
    <div ref={box} className="media-lightbox" data-testid="lightbox" role="dialog" aria-modal="true" aria-label={name} onClick={onClose} onWheel={onWheel} {...touch}>
      <img ref={image} src={url} alt={name} style={{ transform: `scale(${zoom})`, translate: `${x}px ${y}px` }} draggable={false} onClick={onImgClick} />
      <button type="button" className={narrow ? "media-close" : "media-close keyboard"} aria-label={t("page.close")}>
        <CloseIcon />
      </button>
    </div>,
    document.body,
  );
}

const FileIcon = () => (
  <svg className="media-ic" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
    <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
    <path d="M14 3v5h5" />
  </svg>
);

/** One compact row for a file that is not a picture: icon, name, size, then its actions (`children`). */
export function FileRow({ name, size, title, testId, children }: { name: string; size: number; title: string; testId: string; children?: ReactNode }) {
  return (
    <div className="media-file" data-testid={testId} title={title}>
      <FileIcon />
      <span className="media-name" data-testid="media-file-name">
        {name}
      </span>
      <span className="media-size" data-testid="media-file-size">
        {fileSize(size)}
      </span>
      {children}
    </div>
  );
}

/** Reads the file's bytes (`media.read`) and hands them to the browser as a download under the file's name. A file
 *  past the bridge's read limit comes with no bytes: the button says it could not. */
function DownloadButton({ bot, file }: { bot: string; file: MediaFile }) {
  const { readMedia } = useStore();
  const [state, setState] = useState<"idle" | "busy" | "failed">("idle");
  const save = async () => {
    setState("busy");
    try {
      const got = await readMedia(bot, file.path);
      if (!got.data_base64 || got.too_big) throw new Error("no bytes");
      saveBase64File(got.name || file.name, got.data_base64, got.mime);
      setState("idle");
    } catch {
      setState("failed");
    }
  };
  return (
    <button type="button" className="media-download" data-testid="media-download" aria-live="polite" disabled={state === "busy"} onClick={() => void save()}>
      {state === "failed" ? t("md.failed") : t("md.download")}
    </button>
  );
}

function FileCard({ bot, file }: { bot: string; file: MediaFile }) {
  // a file on another computer (a bot over SSH) has no path here to open: only its name and size show
  // (on a server, rule 47, every bot's file is there)
  if (file.remote || remoteOnly()) return <FileRow name={file.name} size={file.size} title={t("peer.fileThere")} testId="media-file" />;
  // Bongdal Pocket: opening it would open it on the server's screen; the phone saves its bytes instead
  if (phonePage())
    return (
      <FileRow name={file.name} size={file.size} title={file.path} testId="media-file">
        <DownloadButton bot={bot} file={file} />
      </FileRow>
    );
  return (
    <FileRow name={file.name} size={file.size} title={file.path} testId="media-file">
      <FileActs path={file.path} reveal={canOpenFiles()} />
    </FileRow>
  );
}
