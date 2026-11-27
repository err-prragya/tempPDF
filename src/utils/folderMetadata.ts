import type { PdfDocumentRecord, VirtualPageSpec } from '../types/pdf';
import { DEFAULT_HIGHLIGHT_COLOR } from './colors';
import { normalizeHighlightStars } from './highlightFilter';
import { normalizeRotationDegrees } from './pdfEditor';
import {
  clampHighlightWidth,
  clampOpacity,
  createBaseVariant,
  createId,
  DEFAULT_HIGHLIGHT_WIDTH,
  getDocumentImagePins,
} from './variants';

export const FOLDER_DATA_FILENAME = '.temppdf-data.json';

export interface FolderMetadataFile {
  version: 1;
  updatedAt: number;
  documents: Record<string, PdfDocumentRecord>;
}

export interface FolderPdfEntry {
  name: string;
  fileSize: number;
  lastModified?: number;
  contentHash?: string;
}

const FINGERPRINT_CHUNK_BYTES = 64 * 1024;

function fallbackDigestHex(bytes: Uint8Array): string {
  // Deterministic 128-bit dual FNV-1a fallback when crypto.subtle is unavailable (e.g. non-HTTPS LAN)
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < bytes.length; i++) {
    h1 ^= bytes[i];
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= bytes[bytes.length - 1 - i] ^ (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

/**
 * Computes a fast content fingerprint from file size + head, middle, and tail 64 KB slices
 * so renamed or moved PDFs inside the library folder retain their highlights and variants.
 */
export async function computeBlobFingerprint(blob: Blob): Promise<string> {
  const size = blob.size;
  let combined: Uint8Array;

  if (size <= FINGERPRINT_CHUNK_BYTES * 3) {
    combined = new Uint8Array(await blob.arrayBuffer());
  } else {
    const midOffset = Math.max(0, Math.floor(size / 2 - FINGERPRINT_CHUNK_BYTES / 2));
    const tailOffset = Math.max(0, size - FINGERPRINT_CHUNK_BYTES);
    const [headBuf, midBuf, tailBuf] = await Promise.all([
      blob.slice(0, FINGERPRINT_CHUNK_BYTES).arrayBuffer(),
      blob.slice(midOffset, midOffset + FINGERPRINT_CHUNK_BYTES).arrayBuffer(),
      blob.slice(tailOffset, size).arrayBuffer(),
    ]);
    const head = new Uint8Array(headBuf);
    const mid = new Uint8Array(midBuf);
    const tail = new Uint8Array(tailBuf);
    combined = new Uint8Array(head.length + mid.length + tail.length);
    combined.set(head, 0);
    combined.set(mid, head.length);
    combined.set(tail, head.length + mid.length);
  }

  let hex = '';
  if (typeof globalThis.crypto?.subtle?.digest === 'function') {
    try {
      const digestInput = new Uint8Array(combined.byteLength);
      digestInput.set(combined);
      const hashBuffer = await globalThis.crypto.subtle.digest('SHA-256', digestInput);
      const hashBytes = new Uint8Array(hashBuffer);
      hex = Array.from(hashBytes.slice(0, 16), (b) => b.toString(16).padStart(2, '0')).join('');
    } catch {
      hex = fallbackDigestHex(combined);
    }
  } else {
    hex = fallbackDigestHex(combined);
  }

  return `fp_${size}_${hex}`;
}

export function normalizeDocumentRecord(
  doc: Partial<PdfDocumentRecord> & { name: string },
  fallbackFileSize = 0
): PdfDocumentRecord {
  const now = Date.now();
  const rawVariants = Array.isArray(doc.variants) && doc.variants.length > 0
    ? doc.variants
    : [createBaseVariant(now)];

  // Ensure index 0 is Base
  const hasBase = rawVariants[0]?.isBase === true;
  const variants = (hasBase ? rawVariants : [createBaseVariant(now), ...rawVariants]).map(
    (v) => ({
      ...v,
      highlights: Array.isArray(v.highlights)
        ? v.highlights.map((h) => ({
            ...h,
            color: h.color || DEFAULT_HIGHLIGHT_COLOR,
            stars: normalizeHighlightStars(h.stars),
          }))
        : [],
      imagePins: Array.isArray(v.imagePins) ? v.imagePins : [],
    })
  );

  const mergedImagePins = getDocumentImagePins({
    id: doc.id || 'tmp',
    name: doc.name,
    fileSize: 0,
    pageCount: 1,
    addedAt: now,
    greyscale: false,
    opacity: 1,
    highlightColor: DEFAULT_HIGHLIGHT_COLOR,
    highlightWidth: DEFAULT_HIGHLIGHT_WIDTH,
    activeVariantIndex: 0,
    variants,
    imagePins: Array.isArray(doc.imagePins) ? doc.imagePins : [],
  });

  const cleanVariants = variants.map((v) => ({
    ...v,
    imagePins: [],
  }));

  const activeVariantIndex = Math.min(
    Math.max(0, typeof doc.activeVariantIndex === 'number' ? doc.activeVariantIndex : 0),
    cleanVariants.length - 1
  );

  const normalizedPageEdits: VirtualPageSpec[] | undefined = Array.isArray(doc.pageEdits)
    ? doc.pageEdits
        .map((slot): VirtualPageSpec | null => {
          if (!slot || typeof slot !== 'object' || typeof slot.id !== 'string' || !slot.id) {
            return null;
          }
          const addedRotation = normalizeRotationDegrees(
            typeof slot.addedRotation === 'number' ? slot.addedRotation : 0
          );
          if (
            slot.kind === 'pdf' &&
            typeof slot.originalPageIndex === 'number' &&
            Number.isInteger(slot.originalPageIndex) &&
            slot.originalPageIndex >= 0
          ) {
            return {
              id: slot.id,
              kind: 'pdf',
              originalPageIndex: slot.originalPageIndex,
              addedRotation,
            };
          }
          if (
            slot.kind === 'image' &&
            typeof slot.assetFileName === 'string' &&
            slot.assetFileName
          ) {
            return {
              id: slot.id,
              kind: 'image',
              assetFileName: slot.assetFileName,
              originalName: typeof slot.originalName === 'string' ? slot.originalName : 'Image',
              mimeType: typeof slot.mimeType === 'string' ? slot.mimeType : 'image/jpeg',
              width:
                typeof slot.width === 'number' && slot.width > 0 ? slot.width : 800,
              height:
                typeof slot.height === 'number' && slot.height > 0 ? slot.height : 600,
              addedRotation,
            };
          }
          return null;
        })
        .filter((item): item is VirtualPageSpec => item !== null)
    : undefined;

  return {
    id: doc.id || createId('pdf'),
    name: doc.name,
    fileSize: typeof doc.fileSize === 'number' && doc.fileSize > 0 ? doc.fileSize : fallbackFileSize,
    ...(typeof doc.contentHash === 'string' && doc.contentHash ? { contentHash: doc.contentHash } : {}),
    pageCount:
      normalizedPageEdits && normalizedPageEdits.length > 0
        ? normalizedPageEdits.length
        : typeof doc.pageCount === 'number' && doc.pageCount > 0
          ? doc.pageCount
          : 1,
    addedAt: typeof doc.addedAt === 'number' ? doc.addedAt : now,
    greyscale: Boolean(doc.greyscale),
    opacity: typeof doc.opacity === 'number' ? clampOpacity(doc.opacity) : 1,
    highlightColor: doc.highlightColor || DEFAULT_HIGHLIGHT_COLOR,
    highlightWidth:
      typeof doc.highlightWidth === 'number'
        ? clampHighlightWidth(doc.highlightWidth)
        : DEFAULT_HIGHLIGHT_WIDTH,
    highlightSolid: Boolean(doc.highlightSolid),
    activeVariantIndex,
    variants: cleanVariants,
    imagePins: mergedImagePins,
    ...(normalizedPageEdits && normalizedPageEdits.length > 0
      ? { pageEdits: normalizedPageEdits }
      : {}),
  };
}

export function parseFolderMetadata(rawJson: string | null | undefined): FolderMetadataFile {
  if (!rawJson || !rawJson.trim()) {
    return { version: 1, updatedAt: Date.now(), documents: {} };
  }
  try {
    const parsed = JSON.parse(rawJson) as Partial<FolderMetadataFile>;
    const rawDocs = parsed && typeof parsed.documents === 'object' && parsed.documents
      ? parsed.documents
      : {};
    const documents: Record<string, PdfDocumentRecord> = {};
    for (const [key, value] of Object.entries(rawDocs)) {
      if (value && typeof value === 'object') {
        const name = typeof value.name === 'string' && value.name ? value.name : key;
        documents[key] = normalizeDocumentRecord({ ...value, name });
      }
    }
    return {
      version: 1,
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
      documents,
    };
  } catch {
    return { version: 1, updatedAt: Date.now(), documents: {} };
  }
}

export function mergeFolderPdfsWithMetadata(
  pdfFiles: FolderPdfEntry[],
  existingMetadata: FolderMetadataFile,
  now = Date.now()
): {
  activeDocuments: PdfDocumentRecord[];
  metadata: FolderMetadataFile;
} {
  const nextDocsMap: Record<string, PdfDocumentRecord> = { ...existingMetadata.documents };
  const activeDocuments: PdfDocumentRecord[] = [];
  const presentNames = new Set(pdfFiles.map((f) => f.name));

  // Index unclaimed (moved/renamed) metadata entries by contentHash
  const unclaimedByHash = new Map<string, string[]>();
  for (const [key, doc] of Object.entries(existingMetadata.documents)) {
    if (presentNames.has(key) || !doc.contentHash) continue;
    const list = unclaimedByHash.get(doc.contentHash);
    if (list) list.push(key);
    else unclaimedByHash.set(doc.contentHash, [key]);
  }

  for (const file of pdfFiles) {
    let sourceRecord = nextDocsMap[file.name];
    let migratedFromKey: string | null = null;

    if (!sourceRecord && file.contentHash) {
      const candidates = unclaimedByHash.get(file.contentHash);
      if (candidates && candidates.length > 0) {
        // Prefer an entry that actually carries user annotations or settings
        let chosenIdx = candidates.findIndex((k) => {
          const rec = nextDocsMap[k];
          return (
            rec &&
            (rec.variants.length > 1 ||
              (rec.imagePins?.length ?? 0) > 0 ||
              rec.variants.some((v) => v.highlights.length > 0))
          );
        });
        if (chosenIdx < 0) chosenIdx = 0;
        migratedFromKey = candidates.splice(chosenIdx, 1)[0] ?? null;
        if (migratedFromKey) {
          sourceRecord = nextDocsMap[migratedFromKey];
        }
      }
    }

    const record = sourceRecord
      ? normalizeDocumentRecord(
          {
            ...sourceRecord,
            name: file.name,
            fileSize: file.fileSize,
            contentHash: file.contentHash || sourceRecord.contentHash,
          },
          file.fileSize
        )
      : normalizeDocumentRecord(
          {
            id: createId('pdf'),
            name: file.name,
            fileSize: file.fileSize,
            contentHash: file.contentHash,
            addedAt: file.lastModified || now,
          },
          file.fileSize
        );

    if (migratedFromKey && migratedFromKey !== file.name) {
      delete nextDocsMap[migratedFromKey];
    }
    nextDocsMap[file.name] = record;
    activeDocuments.push(record);
  }

  activeDocuments.sort((a, b) => a.name.localeCompare(b.name));

  return {
    activeDocuments,
    metadata: {
      version: 1,
      updatedAt: now,
      documents: nextDocsMap,
    },
  };
}

export function serializeFolderMetadata(
  documents: PdfDocumentRecord[],
  existingMetadata?: FolderMetadataFile,
  now = Date.now()
): string {
  const mergedDocs: Record<string, PdfDocumentRecord> = {
    ...(existingMetadata?.documents ?? {}),
  };
  for (const doc of documents) {
    mergedDocs[doc.name] = doc;
  }
  const payload: FolderMetadataFile = {
    version: 1,
    updatedAt: now,
    documents: mergedDocs,
  };
  return JSON.stringify(payload, null, 2);
}
