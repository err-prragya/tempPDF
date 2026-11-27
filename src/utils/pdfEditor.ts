import type {
  HighlightRect,
  ImagePin,
  PdfDocumentRecord,
  RotationDelta,
  VirtualImagePageSpec,
  VirtualPageSpec,
} from '../types/pdf';

export type { RotationDelta };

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
  assetFileName?: string; // Present once saved in .temppdf-assets/
  pendingFile?: File; // Present for newly added images awaiting Save
  mimeType: string;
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

export function defaultOriginalSlotId(originalPageIndex: number): string {
  return `orig-${originalPageIndex}`;
}

export function createDefaultVirtualPages(numPages: number): VirtualPageSpec[] {
  const safeCount = Math.max(1, numPages);
  return Array.from({ length: safeCount }, (_, originalPageIndex) => ({
    id: defaultOriginalSlotId(originalPageIndex),
    kind: 'pdf',
    originalPageIndex,
    addedRotation: 0,
  }));
}

export function resolveEffectivePages(
  originalNumPages: number,
  pageEdits?: VirtualPageSpec[]
): VirtualPageSpec[] {
  const safeCount = Math.max(1, originalNumPages);
  if (!Array.isArray(pageEdits) || pageEdits.length === 0) {
    return createDefaultVirtualPages(safeCount);
  }
  const filtered = pageEdits.filter((slot) => {
    if (slot.kind === 'image') {
      return Boolean(slot.assetFileName);
    }
    return slot.originalPageIndex >= 0 && slot.originalPageIndex < safeCount;
  });
  return filtered.length > 0 ? filtered : createDefaultVirtualPages(safeCount);
}

export function isPagePlanEqualToOriginal(
  pages: ReadonlyArray<{ kind?: string; source?: { kind: string; originalPageIndex?: number }; originalPageIndex?: number; addedRotation: RotationDelta }>,
  originalNumPages: number
): boolean {
  if (pages.length !== originalNumPages) return false;
  for (let i = 0; i < originalNumPages; i++) {
    const item = pages[i];
    if (!item || item.addedRotation !== 0) return false;
    const kind = item.source ? item.source.kind : item.kind;
    const origIdx = item.source ? item.source.originalPageIndex : item.originalPageIndex;
    if (kind !== 'pdf' || origIdx !== i) return false;
  }
  return true;
}

export function getImagePageAspectRatio(
  width: number,
  height: number,
  addedRotation: RotationDelta
): number {
  const w = Math.max(1, width);
  const h = Math.max(1, height);
  return addedRotation === 90 || addedRotation === 270 ? w / h : h / w;
}

export function moveEditablePage<T>(
  pages: T[],
  fromIndex: number,
  toIndex: number
): T[] {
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

export function rotateEditablePage<T extends { addedRotation: RotationDelta }>(
  pages: T[],
  index: number,
  direction: 'cw' | 'ccw'
): T[] {
  if (index < 0 || index >= pages.length) return pages;
  return pages.map((page, i) =>
    i === index
      ? { ...page, addedRotation: rotatePageDelta(page.addedRotation, direction) }
      : page
  );
}

export function insertEditablePages<T>(
  pages: T[],
  newPages: T[],
  afterIndex?: number | null
): T[] {
  if (newPages.length === 0) return pages;
  const next = pages.slice();
  const insertPos =
    typeof afterIndex === 'number' && afterIndex >= 0 && afterIndex < pages.length
      ? afterIndex + 1
      : pages.length;
  next.splice(insertPos, 0, ...newPages);
  return next;
}

export function removeEditablePageAt<T>(pages: T[], index: number): T[] {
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
 * Non-destructively remaps existing highlights and universal image pins from the previous
 * displayed slot sequence to the next displayed slot sequence by matching slot IDs and
 * applying only the net rotation delta.
 */
export function remapDocumentAnnotations(
  doc: PdfDocumentRecord,
  previousPages: ReadonlyArray<{ id: string; addedRotation: RotationDelta }>,
  nextPages: ReadonlyArray<{ id: string; addedRotation: RotationDelta }>
): PdfDocumentRecord {
  const prevByIndex = new Map<number, { id: string; addedRotation: RotationDelta }>();
  previousPages.forEach((slot, idx) => {
    prevByIndex.set(idx, slot);
  });

  const nextById = new Map<string, { newPageIndex: number; addedRotation: RotationDelta }>();
  nextPages.forEach((slot, idx) => {
    if (!nextById.has(slot.id)) {
      nextById.set(slot.id, { newPageIndex: idx, addedRotation: slot.addedRotation });
    }
  });

  const mapPageSlot = (oldPageIndex: number) => {
    const prevSlot = prevByIndex.get(oldPageIndex);
    if (!prevSlot) return null;
    const nextSlot = nextById.get(prevSlot.id);
    if (!nextSlot) return null;
    const deltaRotation = normalizeRotationDegrees(
      nextSlot.addedRotation - prevSlot.addedRotation
    );
    return {
      newPageIndex: nextSlot.newPageIndex,
      deltaRotation,
    };
  };

  const nextVariants = doc.variants.map((variant) => ({
    ...variant,
    highlights: variant.highlights
      .map((hl) => {
        const mapped = mapPageSlot(hl.pageIndex);
        if (!mapped) return null;
        return rotateHighlightRect(hl, mapped.newPageIndex, mapped.deltaRotation);
      })
      .filter((hl): hl is HighlightRect => hl !== null),
  }));

  const nextPins: ImagePin[] = (doc.imagePins ?? [])
    .map((pin) => {
      const mapped = mapPageSlot(pin.pageIndex);
      if (!mapped) return null;
      const pos = rotateNormalizedPoint(pin.x, pin.y, mapped.deltaRotation);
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
    pageCount: nextPages.length,
    variants: nextVariants,
    imagePins: nextPins,
  };
}

export function buildVirtualPageSpecsFromEditable(
  pages: EditablePdfPage[],
  savedAssetByPageId: Record<string, string>
): VirtualPageSpec[] {
  const result: VirtualPageSpec[] = [];
  for (const page of pages) {
    if (page.source.kind === 'pdf') {
      result.push({
        id: page.id,
        kind: 'pdf',
        originalPageIndex: page.source.originalPageIndex,
        addedRotation: page.addedRotation,
      });
    } else {
      const assetFileName = savedAssetByPageId[page.id] || page.source.assetFileName;
      if (!assetFileName) {
        throw new Error(`Missing saved asset for image page "${page.source.fileName}".`);
      }
      const spec: VirtualImagePageSpec = {
        id: page.id,
        kind: 'image',
        assetFileName,
        originalName: page.source.fileName,
        mimeType: page.source.mimeType,
        width: page.source.width,
        height: page.source.height,
        addedRotation: page.addedRotation,
      };
      result.push(spec);
    }
  }
  return result;
}

/**
 * Browser helper: normalizes and caps any imported/captured image into a lightweight File
 * + preview URL for non-destructive storage inside .temppdf-assets/.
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

    const maxDim = 1800;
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
        (b) => (b ? resolve(b) : reject(new Error('Failed to encode image for page.'))),
        outMime,
        isPng ? undefined : 0.9
      );
    });
    canvas.width = 0;
    canvas.height = 0;

    const preparedFile = new File([encodedBlob], file.name || 'page-image.jpg', {
      type: outMime,
      lastModified: Date.now(),
    });
    const previewUrl = URL.createObjectURL(preparedFile);

    return {
      kind: 'image',
      fileName: file.name,
      previewUrl,
      pendingFile: preparedFile,
      mimeType: outMime,
      width: targetW,
      height: targetH,
    };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}
