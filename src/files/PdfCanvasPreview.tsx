import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { PDFDocumentLoadingTask, PDFDocumentProxy, PDFPageProxy, PDFWorker, RenderTask } from "pdfjs-dist";
import { t, type Key } from "../i18n";
import { ChevronRight } from "../ui";
import { pdfRenderScale, stepPdfPage } from "./utils";

type PdfSelection = { document: PDFDocumentProxy; page: number; scale: number; onTimeout: () => void };
const RENDER_TIMEOUT_MS = 30_000;
type ReadingPosition = { page: number; x: number; y: number };
type Preview =
  | { kind: "loading" }
  | { kind: "error"; message: Key }
  | ({ kind: "ready" } & PdfSelection);

const loadPdf = () => import("pdfjs-dist/legacy/build/pdf.mjs");

function pageLimits() {
  const lowMemory = "deviceMemory" in navigator && typeof navigator.deviceMemory === "number" && navigator.deviceMemory <= 2;
  return {
    bitmapPixels: (lowMemory ? 2 : 4) * 1024 * 1024,
    // The source of a 300 dpi A4 scan is 2480 × 3508 even when displayed at phone width.
    imagePixels: (lowMemory ? 10 : 16) * 1024 * 1024,
  };
}

function usePdf(bytes: Uint8Array) {
  const [view, setView] = useState<Preview>({ kind: "loading" });
  useEffect(() => {
    let closed = false;
    let port: Worker | undefined;
    let worker: PDFWorker | undefined;
    let task: PDFDocumentLoadingTask | undefined;
    let opening: ReturnType<typeof setTimeout>;
    const close = () => {
      if (closed) return;
      closed = true;
      clearTimeout(opening);
      const terminate = () => {
        worker?.destroy();
        port?.terminate();
        worker = undefined;
        port = undefined;
      };
      if (!task) return terminate();
      // Allow PDF.js to release its fonts and page caches. A failed worker cannot acknowledge Terminate.
      const timer = setTimeout(terminate, 1000);
      const finish = () => {
        clearTimeout(timer);
        terminate();
      };
      void task.destroy().then(finish, finish);
    };
    const fail = (error: unknown) => {
      if (closed) return;
      const encrypted = error instanceof Error && error.name === "PasswordException";
      setView({ kind: "error", message: encrypted ? "files.pdfLocked" : "files.pdfError" });
      close();
    };
    const onTimeout = () => fail(new Error("PDF worker timeout"));
    const open = async () => {
      const pdf = await loadPdf();
      if (closed) return;
      const root = import.meta.env.DEV ? "/node_modules/pdfjs-dist" : `/assets/pdfjs-${pdf.version}`;
      const verbosity = pdf.VerbosityLevel.ERRORS;
      port = new Worker(`${root}/legacy/build/pdf.worker.min.mjs`, { type: "module" });
      port.onerror = port.onmessageerror = fail;
      worker = pdf.PDFWorker.create({ port, verbosity });
      const { bitmapPixels, imagePixels } = pageLimits();
      task = pdf.getDocument({
        data: bytes.slice(), // PDF.js transfers the buffer. FileViewer retains the original for download.
        worker,
        verbosity,
        enableXfa: false,
        stopAtErrors: true,
        maxImageSize: imagePixels,
        canvasMaxAreaInBytes: bitmapPixels * 4,
        cMapUrl: `${root}/cmaps/`,
        standardFontDataUrl: `${root}/standard_fonts/`,
        iccUrl: `${root}/iccs/`,
        wasmUrl: `${root}/wasm/`,
      });
      const document = await task.promise;
      clearTimeout(opening);
      if (!closed) setView({ kind: "ready", document, page: 1, scale: 1, onTimeout });
    };
    opening = setTimeout(onTimeout, RENDER_TIMEOUT_MS);
    void open().catch(fail);
    return close;
  }, [bytes]);

  const step = (delta: -1 | 1) => setView(v => v.kind === "ready"
    ? { ...v, page: stepPdfPage(v.page, delta, v.document.numPages) } : v);
  const zoom = (delta: -0.5 | 0 | 0.5) => setView(v => v.kind === "ready"
    ? { ...v, scale: delta === 0 ? 1 : Math.max(1, Math.min(3, v.scale + delta)) } : v);
  return { view, step, zoom };
}

function PdfError({ message, onRetry }: { message: Key; onRetry: () => void }) {
  return (
    <div role="alert" className="wf-err">
      {t(message)}
      <button type="button" className="wf-icon-btn" onClick={onRetry}>{t("files.retry")}</button>
    </div>
  );
}

function PdfPage({ document, page, scale, width, label, position, onRetry, onTimeout }: PdfSelection & {
  width: number; label: string; position: RefObject<ReadingPosition | null>; onRetry: () => void;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "empty" | "error">("loading");
  const [text, setText] = useState("");
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    let closed = false;
    let source: PDFPageProxy | undefined;
    let task: RenderTask | undefined;
    const timeout = setTimeout(onTimeout, RENDER_TIMEOUT_MS);
    const paint = async () => {
      const [sheet, { AnnotationMode }] = await Promise.all([document.getPage(page), loadPdf()]);
      if (closed) return;
      source = sheet;
      const size = sheet.getViewport({ scale: 1 });
      const viewport = sheet.getViewport({ scale: pdfRenderScale(size, width * scale, pageLimits().bitmapPixels) });
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      // PDF.js can finish with no operations when a scanned page exceeds maxImageSize.
      let hasContent = false;
      task = sheet.render({
        canvas, viewport, annotationMode: AnnotationMode.DISABLE,
        operationsFilter: () => {
          hasContent = true;
          return true;
        },
      });
      await task.promise;
      if (closed) return;
      if (!hasContent) return setStatus("empty");
      setStatus("ready");
      void sheet.getTextContent().then(({ items }) => {
        if (!closed) setText(items.map(item => "str" in item ? item.str : "").join(" ").replace(/\s+/g, " ").trim());
      }, () => {});
    };
    void paint().catch(() => { if (!closed) setStatus("error"); }).finally(() => clearTimeout(timeout));
    return () => {
      closed = true;
      clearTimeout(timeout);
      task?.cancel();
      source?.cleanup();
      canvas.width = canvas.height = 0;
    };
  }, [document, page, scale, width, onTimeout]);

  useLayoutEffect(() => {
    const box = ref.current?.parentElement;
    if (!box || status !== "ready") return;
    const saved = position.current;
    if (saved?.page === page) box.scrollTo(Math.round(saved.x * box.scrollWidth), Math.round(saved.y * box.scrollHeight));
    return () => {
      position.current = { page, x: box.scrollLeft / box.scrollWidth, y: box.scrollTop / box.scrollHeight };
    };
  }, [page, position, status]);

  if (status === "error") return <PdfError message="files.pdfError" onRetry={onRetry} />;
  if (status === "empty") return <div role="status" className="wf-note">{t("files.pdfEmpty")}</div>;
  return (
    <div className="wf-pdf-scroll" tabIndex={0} role="region" aria-label={label}>
      {status === "loading" && <div role="status" className="wf-note">{t("files.pdfLoading")}</div>}
      <canvas ref={ref} data-testid="pdf-canvas" hidden={status !== "ready"} role="img"
        aria-label={label} aria-description={text || undefined} style={{ width: `${scale * 100}%` }} />
    </div>
  );
}

export function PdfCanvasPreview({ bytes, fileName, onRetry }: {
  bytes: Uint8Array; fileName: string; onRetry: () => void;
}) {
  const { view, step, zoom } = usePdf(bytes);
  const stage = useRef<HTMLDivElement>(null);
  const position = useRef<ReadingPosition | null>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = stage.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.floor(entry.contentRect.width * window.devicePixelRatio)));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const label = view.kind === "ready" ? t("files.pdfPage", { page: view.page, total: view.document.numPages }) : "";
  return (
    <div ref={stage} className="wf-pdf-stage" data-testid="file-pdf-viewer">
      {view.kind === "loading" ? <div role="status" className="wf-note">{t("files.pdfLoading")}</div>
        : view.kind === "error" ? <PdfError message={view.message} onRetry={onRetry} />
        : <>
          <div className="wf-pdf-controls">
            <div>
              <button type="button" aria-label={t("files.pdfPrev")} disabled={view.page === 1}
                onClick={() => step(-1)} data-testid="pdf-prev"><ChevronRight size={18} /></button>
              <span role="status" data-testid="pdf-page-indicator">{label}</span>
              <button type="button" aria-label={t("files.pdfNext")} disabled={view.page === view.document.numPages}
                onClick={() => step(1)} data-testid="pdf-next"><ChevronRight size={18} /></button>
            </div>
            <div>
              <button type="button" className="wf-pdf-zoom" aria-label={t("files.zoomOut")} disabled={view.scale === 1}
                onClick={() => zoom(-0.5)} data-testid="pdf-zoom-out">−</button>
              <button type="button" aria-label={`${t("files.pdfFit")} (${view.scale * 100}%)`} disabled={view.scale === 1}
                onClick={() => zoom(0)} data-testid="pdf-zoom-reset">{view.scale * 100}%</button>
              <button type="button" className="wf-pdf-zoom" aria-label={t("files.zoomIn")} disabled={view.scale === 3}
                onClick={() => zoom(0.5)} data-testid="pdf-zoom-in">+</button>
            </div>
          </div>
          {width > 0 && <PdfPage key={`${view.page}/${view.scale}/${width}`} {...view} width={width} position={position}
            label={`${fileName} · ${label}`} onRetry={onRetry} />}
        </>}
    </div>
  );
}
