import * as pdfjsLib from 'pdfjs-dist';
import pdfjsWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfjsWorkerUrl;

export type LoadedPdfProxy = pdfjsLib.PDFDocumentProxy;

export interface ParsedPdfHandle {
  pdf: LoadedPdfProxy;
  dispose: () => Promise<void>;
}

// Local File/Blob reads up to 80 MB are read in a single sequential pass and transferred
// zero-copy into PDF.js LocalPdfManager (eliminating range-request MissingDataException round-trips).
// Truly huge PDFs (> 80 MB) stream on demand in 1 MB chunks with disableStream: true.
const HUGE_PDF_STREAM_THRESHOLD_BYTES = 80 * 1024 * 1024;
const HUGE_PDF_CHUNK_BYTES = 1024 * 1024;

let sharedPdfWorker: pdfjsLib.PDFWorker | null = null;

function getSharedPdfWorker(): pdfjsLib.PDFWorker | undefined {
  if (typeof Worker === 'undefined') return undefined;
  if (!sharedPdfWorker || sharedPdfWorker.destroyed) {
    sharedPdfWorker = new pdfjsLib.PDFWorker();
  }
  return sharedPdfWorker;
}

export function warmPdfWorker(): void {
  try {
    getSharedPdfWorker();
  } catch {
    // Ignore if workers are unavailable in environment
  }
}

class BlobRangeTransport extends pdfjsLib.PDFDataRangeTransport {
  private readonly blob: Blob;
  private aborted = false;

  constructor(blob: Blob, initialData: Uint8Array) {
    super(blob.size, initialData, true);
    this.blob = blob;
  }

  requestDataRange(begin: number, end: number): void {
    if (this.aborted) return;
    const safeBegin = Math.max(0, begin);
    const safeEnd = Math.min(this.blob.size, end);
    this.blob
      .slice(safeBegin, safeEnd)
      .arrayBuffer()
      .then((buf) => {
        if (!this.aborted) {
          this.onDataRange(safeBegin, new Uint8Array(buf));
        }
      })
      .catch(() => {
        if (!this.aborted) {
          this.onDataRange(safeBegin, null);
        }
      });
  }

  abort(): void {
    this.aborted = true;
    super.abort();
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
 * Opens a PDF fast using zero-copy worker transfer (`LocalPdfManager`) for files up to 80 MB,
 * and 1 MB on-demand byte-range streaming (`disableStream: true`) for huge PDFs > 80 MB.
 */
export async function openPdfHandle(source: Blob | Uint8Array): Promise<ParsedPdfHandle> {
  let rangeTransport: BlobRangeTransport | null = null;
  let loadingTask: pdfjsLib.PDFDocumentLoadingTask;

  const commonOptions = {
    worker: getSharedPdfWorker(),
    useSystemFonts: true,
    cMapUrl: '/pdfjs/cmaps/',
    cMapPacked: true,
    standardFontDataUrl: '/pdfjs/standard_fonts/',
    wasmUrl: '/pdfjs/wasm/',
    iccUrl: '/pdfjs/iccs/',
  };

  if (source instanceof Blob && source.size > HUGE_PDF_STREAM_THRESHOLD_BYTES) {
    const initialBuf = await source.slice(0, HUGE_PDF_CHUNK_BYTES).arrayBuffer();
    rangeTransport = new BlobRangeTransport(source, new Uint8Array(initialBuf));
    loadingTask = pdfjsLib.getDocument({
      ...commonOptions,
      range: rangeTransport,
      rangeChunkSize: HUGE_PDF_CHUNK_BYTES,
      disableStream: true,
      disableAutoFetch: true,
    });
  } else {
    // Copy Uint8Array cleanly if caller holds it; for Blob read once sequentially and transfer zero-copy
    const bytes =
      source instanceof Uint8Array
        ? new Uint8Array(source)
        : new Uint8Array(await source.arrayBuffer());

    loadingTask = pdfjsLib.getDocument({
      ...commonOptions,
      data: bytes,
    });
  }

  try {
    const pdf = await loadingTask.promise;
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
      },
    };
  } catch (err) {
    try {
      rangeTransport?.abort();
    } catch {
      // ignore
    }
    try {
      await loadingTask.destroy();
    } catch {
      // ignore
    }
    throw err;
  }
}

export { schedulePageRender, withRenderSlot } from './renderQueue';
