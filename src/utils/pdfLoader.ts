import * as pdfjsLib from 'pdfjs-dist';
import pdfjsWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfjsWorkerUrl;

export type LoadedPdfProxy = pdfjsLib.PDFDocumentProxy;

export interface ParsedPdfHandle {
  pdf: LoadedPdfProxy;
  dispose: () => Promise<void>;
}

const RANGE_CHUNK_SIZE = 2 * 1024 * 1024; // 2 MB chunks for huge local PDFs
const RANGE_TRANSPORT_THRESHOLD_BYTES = 16 * 1024 * 1024; // >= 16 MB uses zero-full-copy range transport
const PDF_OPEN_TIMEOUT_MS = 25000;

let sharedPdfWorker: pdfjsLib.PDFWorker | null = null;
let sharedWorkerHealthy = true;

function attachWorkerHealthListeners(worker: pdfjsLib.PDFWorker): void {
  void worker.promise
    .then(() => {
      const port = (worker as unknown as { port?: EventTarget | null }).port;
      if (port && typeof port.addEventListener === 'function') {
        const markUnhealthy = () => {
          if (sharedPdfWorker === worker) {
            sharedWorkerHealthy = false;
          }
        };
        port.addEventListener('error', markUnhealthy, { once: true });
        port.addEventListener('messageerror', markUnhealthy, { once: true });
      }
    })
    .catch(() => {
      if (sharedPdfWorker === worker) {
        sharedWorkerHealthy = false;
      }
    });
}

function getSharedPdfWorker(): pdfjsLib.PDFWorker | undefined {
  if (typeof Worker === 'undefined') return undefined;
  if (!sharedPdfWorker || sharedPdfWorker.destroyed || !sharedWorkerHealthy) {
    if (sharedPdfWorker && !sharedPdfWorker.destroyed) {
      try {
        sharedPdfWorker.destroy();
      } catch {
        // ignore cleanup error on stale worker
      }
    }
    sharedPdfWorker = new pdfjsLib.PDFWorker();
    sharedWorkerHealthy = true;
    attachWorkerHealthListeners(sharedPdfWorker);
  }
  return sharedPdfWorker;
}

export function resetPdfWorker(): void {
  sharedWorkerHealthy = false;
  if (sharedPdfWorker) {
    const prev = sharedPdfWorker;
    sharedPdfWorker = null;
    try {
      if (!prev.destroyed) {
        prev.destroy();
      }
    } catch {
      // ignore destroy error
    }
  }
}

export function warmPdfWorker(): void {
  try {
    getSharedPdfWorker();
  } catch {
    // Ignore if workers are unavailable in environment
  }
}

/**
 * Fast header validation (<1ms) reading only the first 1 KB of an uploaded file.
 */
export async function validatePdfHeader(file: File): Promise<boolean> {
  const headBuffer = await file.slice(0, 1024).arrayBuffer();
  const headerText = new TextDecoder('latin1').decode(headBuffer);
  return headerText.includes('%PDF-');
}

/**
 * Streams byte ranges directly from a local Blob/File on demand instead of duplicating
 * 200-500 MB across XMLHttpRequest + worker cachedChunks + contiguous Uint8Array.
 */
class BlobRangeTransport extends pdfjsLib.PDFDataRangeTransport {
  private aborted = false;

  constructor(private readonly blob: Blob) {
    super(blob.size, new Uint8Array(0), true);
  }

  requestDataRange(begin: number, end: number): void {
    const safeBegin = Math.max(0, begin);
    const safeEnd = Math.min(this.blob.size, end);
    if (this.aborted || safeBegin >= safeEnd) {
      this.onDataRange(safeBegin, new Uint8Array(0));
      return;
    }

    void this.blob
      .slice(safeBegin, safeEnd)
      .arrayBuffer()
      .then((buf) => {
        if (this.aborted) return;
        this.onDataRange(safeBegin, new Uint8Array(buf));
      })
      .catch(() => {
        if (this.aborted) return;
        this.onDataRange(safeBegin, new Uint8Array(0));
      });
  }

  abort(): void {
    this.aborted = true;
  }
}

async function openWithTransportStrategy(
  source: Blob | Uint8Array,
  strategy: 'range' | 'objectUrl' | 'bytes',
  worker: pdfjsLib.PDFWorker | undefined
): Promise<ParsedPdfHandle> {
  let objectUrl: string | null = null;
  let rangeTransport: BlobRangeTransport | null = null;
  let loadingTask: pdfjsLib.PDFDocumentLoadingTask;

  const commonOptions = {
    worker,
    useSystemFonts: true,
    cMapUrl: '/pdfjs/cmaps/',
    cMapPacked: true,
    standardFontDataUrl: '/pdfjs/standard_fonts/',
    wasmUrl: '/pdfjs/wasm/',
    iccUrl: '/pdfjs/iccs/',
  };

  if (strategy === 'bytes' && source instanceof Uint8Array) {
    loadingTask = pdfjsLib.getDocument({
      ...commonOptions,
      data: new Uint8Array(source),
    });
  } else if (strategy === 'range' && source instanceof Blob) {
    rangeTransport = new BlobRangeTransport(source);
    loadingTask = pdfjsLib.getDocument({
      ...commonOptions,
      range: rangeTransport,
      rangeChunkSize: RANGE_CHUNK_SIZE,
      disableRange: false,
      disableStream: true,
      disableAutoFetch: true,
    });
  } else {
    const blob = source instanceof Blob ? source : new Blob([new Uint8Array(source)], { type: 'application/pdf' });
    objectUrl = URL.createObjectURL(blob);
    loadingTask = pdfjsLib.getDocument({
      ...commonOptions,
      url: objectUrl,
    });
  }

  let timeoutId: number | null = null;
  try {
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutId = window.setTimeout(() => {
        reject(new Error('PDF loading timed out.'));
      }, PDF_OPEN_TIMEOUT_MS);
    });
    const pdf = await Promise.race([loadingTask.promise, timeoutPromise]);
    if (timeoutId !== null) {
      window.clearTimeout(timeoutId);
      timeoutId = null;
    }

    let disposed = false;
    return {
      pdf,
      dispose: async () => {
        if (disposed) return;
        disposed = true;
        try {
          rangeTransport?.abort();
        } catch {
          // ignore
        }
        try {
          await pdf.cleanup();
        } catch {
          // ignore cleanup errors
        }
        try {
          await loadingTask.destroy();
        } catch {
          // ignore destroy errors
        }
        if (objectUrl) {
          URL.revokeObjectURL(objectUrl);
        }
      },
    };
  } catch (err) {
    if (timeoutId !== null) {
      window.clearTimeout(timeoutId);
      timeoutId = null;
    }
    try {
      rangeTransport?.abort();
    } catch {
      // ignore
    }
    if (objectUrl) {
      URL.revokeObjectURL(objectUrl);
    }
    try {
      await loadingTask.destroy();
    } catch {
      // ignore
    }
    throw err;
  }
}

/**
 * Opens a PDF safely across small and 200-500 MB documents, automatically recovering if a
 * long-lived PWA worker died or stalled and falling back between streaming strategies.
 */
export async function openPdfHandle(source: Blob | Uint8Array): Promise<ParsedPdfHandle> {
  if (source instanceof Uint8Array) {
    try {
      return await openWithTransportStrategy(source, 'bytes', getSharedPdfWorker());
    } catch (err) {
      if ((err as { name?: string })?.name === 'PasswordException') {
        throw err;
      }
      resetPdfWorker();
      return await openWithTransportStrategy(source, 'bytes', getSharedPdfWorker());
    }
  }

  const primaryStrategy: 'range' | 'objectUrl' =
    source.size >= RANGE_TRANSPORT_THRESHOLD_BYTES ? 'range' : 'objectUrl';

  try {
    return await openWithTransportStrategy(source, primaryStrategy, getSharedPdfWorker());
  } catch (primaryErr) {
    if ((primaryErr as { name?: string })?.name === 'PasswordException') {
      throw primaryErr;
    }

    // Worker may have been killed by browser memory pressure or background suspension; recycle and retry cleanly.
    resetPdfWorker();
    const fallbackStrategy: 'range' | 'objectUrl' = 'objectUrl';
    try {
      return await openWithTransportStrategy(source, fallbackStrategy, getSharedPdfWorker());
    } catch (fallbackErr) {
      if (
        (fallbackErr as { name?: string })?.name === 'PasswordException' ||
        fallbackStrategy === primaryStrategy
      ) {
        throw fallbackErr;
      }
      resetPdfWorker();
      return await openWithTransportStrategy(source, primaryStrategy, getSharedPdfWorker());
    }
  }
}

export { schedulePageRender, resetRenderQueue, withRenderSlot } from './renderQueue';
