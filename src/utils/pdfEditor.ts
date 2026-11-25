import { degrees, PDFDocument } from 'pdf-lib';
import type { HighlightRect, ImagePin, PdfDocumentRecord } from '../types/pdf';

export type RotationDelta = 0 | 90 | 180 | 270;

export interface PdfOriginalPageSource {
  kind: 'pdf';
  originalPageIndex: number; // 0-indexed page in original PDF
  baseRotation: number; // Intrinsic PDF /Rotate degrees
  aspectRatio: number; // height / width after intrinsic rotation
}

export interface ImagePageSource {
  kind: 'image';
  fileName: string;
  previewUrl: string;
  format: 'png' | 'jpg';
  bytes: Uint8Array;
  width: number;
  height: number;
}

export type EditablePageSource = PdfOriginalPageSource | ImagePageSource;

export interface EditablePdfPage {
  id: string;
  source: EditablePageSource;
  addedRotation: RotationDelta;
}

export function normalizeRotationDegrees(deg: number): RotationDelta {
  const mod = ((Math.round(deg / 90) * 90) % 360 + 360) % 360;
  if (mod === 90 || mod === 180 || mod === 270) return mod;
  return 0;
}

export function rotatePageDelta(
  current: RotationDelta,
  direction: 'cw' | 'ccw'
): RotationDelta {
  return normalizeRotationDegrees(current + (direction === 'cw' ? 90 : -90));
}

export function moveEditablePage(
  pages: EditablePdfPage[],
  fromIndex: number,
  toIndex: number
): EditablePdfPage[] {
  if (
    fromIndex < 0 ||
    fromIndex >= pages.length ||
    toIndex < 0 ||
    toIndex >= pages.length ||
    fromIndex === toIndex
  ) {
    return pages;
  }
  const next = pages.slice();
  const [moved] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, moved);
  return next;
}

export function rotateEditablePage(
  pages: EditablePdfPage[],
  index: number,
  direction: 'cw' | 'ccw'
): EditablePdfPage[] {
  if (index < 0 || index >= pages.length) return pages;
  return pages.map((page, i) =>
    i === index
      ? { ...page, addedRotation: rotatePageDelta(page.addedRotation, direction) }
      : page
  );
}

export function insertEditablePages(
  pages: EditablePdfPage[],
  newPages: EditablePdfPage[],
  afterIndex?: number | null
): EditablePdfPage[] {
  if (newPages.length === 0) return pages;
  const next = pages.slice();
  const insertPos =
    typeof afterIndex === 'number' && afterIndex >= 0 && afterIndex < pages.length
      ? afterIndex + 1
      : pages.length;
  next.splice(insertPos, 0, ...newPages);
  return next;
}

export function removeEditablePageAt(
  pages: EditablePdfPage[],
  index: number
): EditablePdfPage[] {
  if (pages.length <= 1 || index < 0 || index >= pages.length) return pages;
  return pages.filter((_, i) => i !== index);
}

export function rotateNormalizedPoint(
  x: number,
  y: number,
  cwDegrees: RotationDelta
): { x: number; y: number } {
  const cx = Math.min(1, Math.max(0, x));
  const cy = Math.min(1, Math.max(0, y));
  switch (cwDegrees) {
    case 90:
      return { x: 1 - cy, y: cx };
    case 180:
      return { x: 1 - cx, y: 1 - cy };
    case 270:
      return { x: cy, y: 1 - cx };
    default:
      return { x: cx, y: cy };
  }
}

export function rotateHighlightRect(
  hl: HighlightRect,
  newPageIndex: number,
  cwDegrees: RotationDelta
): HighlightRect {
  if (cwDegrees === 0) {
    return hl.pageIndex === newPageIndex ? hl : { ...hl, pageIndex: newPageIndex };
  }
  if (cwDegrees === 180) {
    return {
      ...hl,
      pageIndex: newPageIndex,
      xStart: Math.max(0, Math.min(1, 1 - hl.xEnd)),
      xEnd: Math.max(0, Math.min(1, 1 - hl.xStart)),
      yCenter: Math.max(0, Math.min(1, 1 - hl.yCenter)),
    };
  }
  // 90 / 270 degree rotation: preserve highlight center and compact span
  const centerX = (hl.xStart + hl.xEnd) / 2;
  const rotatedCenter = rotateNormalizedPoint(centerX, hl.yCenter, cwDegrees);
  const halfSpan = Math.min(0.25, Math.max(0.02, hl.heightRatio / 2));
  return {
    ...hl,
    pageIndex: newPageIndex,
    xStart: Math.max(0, rotatedCenter.x - halfSpan),
    xEnd: Math.min(1, rotatedCenter.x + halfSpan),
    yCenter: rotatedCenter.y,
  };
}

/**
 * Remaps existing highlights and universal image pins to match the edited page order,
 * deletions, and per-page rotations.
 */
export function remapDocumentAnnotations(
  doc: PdfDocumentRecord,
  finalPages: EditablePdfPage[]
): PdfDocumentRecord {
  const pageMapping = new Map<
    number,
    { newPageIndex: number; addedRotation: RotationDelta }
  >();
  finalPages.forEach((page, newIdx) => {
    if (page.source.kind === 'pdf' && !pageMapping.has(page.source.originalPageIndex)) {
      pageMapping.set(page.source.originalPageIndex, {
        newPageIndex: newIdx,
        addedRotation: page.addedRotation,
      });
    }
  });

  const nextVariants = doc.variants.map((variant) => ({
    ...variant,
    highlights: variant.highlights
      .map((hl) => {
        const mapped = pageMapping.get(hl.pageIndex);
        if (!mapped) return null;
        return rotateHighlightRect(hl, mapped.newPageIndex, mapped.addedRotation);
      })
      .filter((hl): hl is HighlightRect => hl !== null),
  }));

  const nextPins: ImagePin[] = (doc.imagePins ?? [])
    .map((pin) => {
      const mapped = pageMapping.get(pin.pageIndex);
      if (!mapped) return null;
      const pos = rotateNormalizedPoint(pin.x, pin.y, mapped.addedRotation);
      return {
        ...pin,
        pageIndex: mapped.newPageIndex,
        x: pos.x,
        y: pos.y,
      };
    })
    .filter((pin): pin is ImagePin => pin !== null);

  return {
    ...doc,
    pageCount: finalPages.length,
    variants: nextVariants,
    imagePins: nextPins,
  };
}

/**
 * Rebuilds a real PDF binary preserving original vector/text pages in any order/rotation
 * and inserting imported or camera-captured PNG/JPG image pages.
 */
export async function buildEditedPdfBytes(
  originalPdfBytes: Uint8Array | ArrayBuffer,
  pages: EditablePdfPage[]
): Promise<Uint8Array> {
  if (pages.length === 0) {
    throw new Error('A PDF must contain at least one page.');
  }

  const srcDoc = await PDFDocument.load(originalPdfBytes, {
    ignoreEncryption: true,
  });
  const outDoc = await PDFDocument.create();

  for (const item of pages) {
    if (item.source.kind === 'pdf') {
      const [copiedPage] = await outDoc.copyPages(srcDoc, [item.source.originalPageIndex]);
      if (item.addedRotation !== 0) {
        const currentAngle = copiedPage.getRotation().angle;
        copiedPage.setRotation(degrees((currentAngle + item.addedRotation) % 360));
      }
      outDoc.addPage(copiedPage);
    } else {
      const embedded =
        item.source.format === 'jpg'
          ? await outDoc.embedJpg(item.source.bytes)
          : await outDoc.embedPng(item.source.bytes);

      const maxEdgePts = 792;
      const scale = Math.min(
        1,
        maxEdgePts / Math.max(1, item.source.width, item.source.height)
      );
      const pageW = Math.max(72, Math.round(item.source.width * scale));
      const pageH = Math.max(72, Math.round(item.source.height * scale));
      const page = outDoc.addPage([pageW, pageH]);
      page.drawImage(embedded, {
        x: 0,
        y: 0,
        width: pageW,
        height: pageH,
      });
      if (item.addedRotation !== 0) {
        page.setRotation(degrees(item.addedRotation));
      }
    }
  }

  return outDoc.save();
}

/**
 * Browser helper: converts any browser-readable image File (PNG, JPEG, WebP, GIF, BMP, etc.)
 * into orientation-normalized PNG or JPEG bytes ready for embedding into pdf-lib.
 */
export async function prepareImageForPdfPage(file: File): Promise<ImagePageSource> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error(`Unable to decode image "${file.name}".`));
      el.src = objectUrl;
    });

    const naturalW = Math.max(1, img.naturalWidth || img.width);
    const naturalH = Math.max(1, img.naturalHeight || img.height);

    // Cap high-res camera photos to keep PDF size fast and memory-safe
    const maxDim = 2000;
    const scale = Math.min(1, maxDim / Math.max(naturalW, naturalH));
    const targetW = Math.max(1, Math.round(naturalW * scale));
    const targetH = Math.max(1, Math.round(naturalH * scale));

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Unable to initialize canvas to process image.');
    }

    const isPng = file.type === 'image/png' || file.name.toLowerCase().endsWith('.png');
    if (!isPng) {
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, targetW, targetH);
    }
    ctx.drawImage(img, 0, 0, targetW, targetH);

    const outMime = isPng ? 'image/png' : 'image/jpeg';
    const encodedBlob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error('Failed to encode image for PDF.'))),
        outMime,
        isPng ? undefined : 0.9
      );
    });
    canvas.width = 0;
    canvas.height = 0;

    const bytes = new Uint8Array(await encodedBlob.arrayBuffer());
    const previewBlob = new Blob([bytes], { type: outMime });
    const previewUrl = URL.createObjectURL(previewBlob);

    return {
      kind: 'image',
      fileName: file.name,
      previewUrl,
      format: isPng ? 'png' : 'jpg',
      bytes,
      width: targetW,
      height: targetH,
    };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}
