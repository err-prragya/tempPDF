import * as pdfjsLib from 'pdfjs-dist';
import pdfjsWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfjsWorkerUrl;

export type LoadedPdfProxy = pdfjsLib.PDFDocumentProxy;

export interface ParsedPdfHandle {
  pdf: LoadedPdfProxy;
  dispose: () => Promise<void>;
}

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

/**
 * Fast header validation (<1ms) reading only the first 1 KB of an uploaded file.
 */
export async function validatePdfHeader(file: File): Promise<boolean> {
  const headBuffer = await file.slice(0, 1024).arrayBuffer();
  const headerText = new TextDecoder('latin1').decode(headBuffer);
  return headerText.includes('%PDF-');
}

/**
 * Loads a PDF using a Blob object URL (native streaming via fetch in the worker thread)
 * or direct Uint8Array transfer, reusing the persistent shared PDF.js worker.
 */
export async function openPdfHandle(source: Blob | Uint8Array): Promise<ParsedPdfHandle> {
  let objectUrl: string | null = null;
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

  if (source instanceof Uint8Array) {
    loadingTask = pdfjsLib.getDocument({
      ...commonOptions,
      data: new Uint8Array(source),
    });
  } else {
    objectUrl = URL.createObjectURL(source);
    loadingTask = pdfjsLib.getDocument({
      ...commonOptions,
      url: objectUrl,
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
