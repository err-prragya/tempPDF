import * as pdfjsLib from 'pdfjs-dist';
import pdfjsWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfjsWorkerUrl;

export type LoadedPdfProxy = pdfjsLib.PDFDocumentProxy;

export interface ParsedPdfHandle {
  pdf: LoadedPdfProxy;
  dispose: () => Promise<void>;
}

const RANGE_STREAM_THRESHOLD_BYTES = 256 * 1024;
const RANGE_CHUNK_BYTES = 64 * 1024;

class BlobRangeTransport extends pdfjsLib.PDFDataRangeTransport {
  private readonly blob: Blob;
  private aborted = false;

  constructor(blob: Blob, initialData: Uint8Array) {
    super(blob.size, initialData, false);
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
 * Loads a PDF using on-demand 64 KB Blob byte-range streaming for large files so opening
 * hundreds-of-megabytes PDFs reads only the trailer/xref and viewed pages immediately.
 */
export async function openPdfHandle(source: Blob | Uint8Array): Promise<ParsedPdfHandle> {
  let objectUrl: string | null = null;
  let rangeTransport: BlobRangeTransport | null = null;

  let loadingTask: pdfjsLib.PDFDocumentLoadingTask;

  if (source instanceof Blob && source.size > RANGE_STREAM_THRESHOLD_BYTES) {
    const initialBuf = await source.slice(0, RANGE_CHUNK_BYTES).arrayBuffer();
    rangeTransport = new BlobRangeTransport(source, new Uint8Array(initialBuf));
    loadingTask = pdfjsLib.getDocument({
      range: rangeTransport,
      rangeChunkSize: RANGE_CHUNK_BYTES,
      disableAutoFetch: true,
      useSystemFonts: true,
      cMapUrl: '/pdfjs/cmaps/',
      cMapPacked: true,
      standardFontDataUrl: '/pdfjs/standard_fonts/',
      wasmUrl: '/pdfjs/wasm/',
      iccUrl: '/pdfjs/iccs/',
    });
  } else {
    const blob =
      source instanceof Blob
        ? source
        : new Blob([source.slice().buffer], { type: 'application/pdf' });
    objectUrl = URL.createObjectURL(blob);
    loadingTask = pdfjsLib.getDocument({
      url: objectUrl,
      useSystemFonts: true,
      cMapUrl: '/pdfjs/cmaps/',
      cMapPacked: true,
      standardFontDataUrl: '/pdfjs/standard_fonts/',
      wasmUrl: '/pdfjs/wasm/',
      iccUrl: '/pdfjs/iccs/',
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
        if (objectUrl) {
          URL.revokeObjectURL(objectUrl);
        }
      },
    };
  } catch (err) {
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

export { schedulePageRender, withRenderSlot } from './renderQueue';
