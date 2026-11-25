import test from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument } from 'pdf-lib';
import type { PdfDocumentRecord } from '../types/pdf';
import { createSamplePdfBytes } from './samplePdf';
import {
  buildEditedPdfBytes,
  insertEditablePages,
  moveEditablePage,
  normalizeRotationDegrees,
  remapDocumentAnnotations,
  removeEditablePageAt,
  rotateEditablePage,
  rotateNormalizedPoint,
  rotatePageDelta,
  type EditablePdfPage,
} from './pdfEditor';

// Minimal valid 1x1 RGBA PNG binary
const TINY_PNG_BYTES = Uint8Array.from(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6p0AAAAASUVORK5CYII=',
    'base64'
  )
);

function makeSamplePages(count = 3): EditablePdfPage[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `p-${idx}`,
    source: {
      kind: 'pdf',
      originalPageIndex: idx,
      baseRotation: 0,
      aspectRatio: 0.77,
    },
    addedRotation: 0,
  }));
}

test('normalizeRotationDegrees and rotatePageDelta handle CW/CCW wraparound', () => {
  assert.equal(normalizeRotationDegrees(0), 0);
  assert.equal(normalizeRotationDegrees(360), 0);
  assert.equal(normalizeRotationDegrees(-90), 270);
  assert.equal(rotatePageDelta(0, 'cw'), 90);
  assert.equal(rotatePageDelta(270, 'cw'), 0);
  assert.equal(rotatePageDelta(0, 'ccw'), 270);
  assert.equal(rotatePageDelta(90, 'ccw'), 0);
});

test('moveEditablePage, rotateEditablePage, insertEditablePages, and removeEditablePageAt mutate immutably', () => {
  const initial = makeSamplePages(3);

  const reordered = moveEditablePage(initial, 0, 2);
  assert.deepEqual(
    reordered.map((p) => p.id),
    ['p-1', 'p-2', 'p-0']
  );
  assert.deepEqual(
    initial.map((p) => p.id),
    ['p-0', 'p-1', 'p-2']
  );

  const rotated = rotateEditablePage(reordered, 1, 'cw');
  assert.equal(rotated[1].addedRotation, 90);
  assert.equal(rotated[0].addedRotation, 0);

  const imgPage: EditablePdfPage = {
    id: 'img-1',
    source: {
      kind: 'image',
      fileName: 'photo.png',
      previewUrl: 'blob:mock',
      format: 'png',
      bytes: TINY_PNG_BYTES,
      width: 400,
      height: 300,
    },
    addedRotation: 0,
  };
  const inserted = insertEditablePages(rotated, [imgPage], 0);
  assert.deepEqual(
    inserted.map((p) => p.id),
    ['p-1', 'img-1', 'p-2', 'p-0']
  );

  const removed = removeEditablePageAt(inserted, 2);
  assert.deepEqual(
    removed.map((p) => p.id),
    ['p-1', 'img-1', 'p-0']
  );

  // Never removes last remaining page
  const single = makeSamplePages(1);
  assert.equal(removeEditablePageAt(single, 0).length, 1);
});

test('rotateNormalizedPoint maps normalized coordinates accurately', () => {
  assert.deepEqual(rotateNormalizedPoint(0.2, 0.3, 0), { x: 0.2, y: 0.3 });
  assert.deepEqual(rotateNormalizedPoint(0.2, 0.3, 90), { x: 0.7, y: 0.2 });
  assert.deepEqual(rotateNormalizedPoint(0.2, 0.3, 180), { x: 0.8, y: 0.7 });
  assert.deepEqual(rotateNormalizedPoint(0.2, 0.3, 270), { x: 0.3, y: 0.8 });
});

test('remapDocumentAnnotations remaps highlights and imagePins across reorder, deletion, insertion, and rotation', () => {
  const doc: PdfDocumentRecord = {
    id: 'doc-1',
    name: 'notes.pdf',
    fileSize: 1024,
    pageCount: 3,
    addedAt: 100,
    greyscale: false,
    opacity: 0.5,
    highlightColor: '#FDE047',
    highlightWidth: 0.02,
    activeVariantIndex: 1,
    variants: [
      { id: 'v0', name: 'Base', isBase: true, highlights: [], imagePins: [], createdAt: 100 },
      {
        id: 'v1',
        name: 'Variant 1',
        isBase: false,
        highlights: [
          {
            id: 'hl-page0',
            pageIndex: 0,
            xStart: 0.1,
            xEnd: 0.4,
            yCenter: 0.2,
            heightRatio: 0.02,
            color: '#FDE047',
            stars: 3,
            createdAt: 100,
          },
          {
            id: 'hl-deleted',
            pageIndex: 1,
            xStart: 0.2,
            xEnd: 0.5,
            yCenter: 0.5,
            heightRatio: 0.02,
            color: '#FDE047',
            stars: 1,
            createdAt: 100,
          },
        ],
        imagePins: [],
        createdAt: 100,
      },
    ],
    imagePins: [
      {
        id: 'pin-page2',
        pageIndex: 2,
        x: 0.25,
        y: 0.75,
        assetFileName: 'a.png',
        originalName: 'a.png',
        mimeType: 'image/png',
        createdAt: 100,
      },
    ],
  };

  // New order: [old page 2 (rotated 90 CW), inserted image, old page 0 (rotated 180)]
  // Old page 1 was deleted.
  const finalPages: EditablePdfPage[] = [
    {
      id: 'p2',
      source: { kind: 'pdf', originalPageIndex: 2, baseRotation: 0, aspectRatio: 0.77 },
      addedRotation: 90,
    },
    {
      id: 'img',
      source: {
        kind: 'image',
        fileName: 'scan.png',
        previewUrl: 'blob:scan',
        format: 'png',
        bytes: TINY_PNG_BYTES,
        width: 500,
        height: 500,
      },
      addedRotation: 0,
    },
    {
      id: 'p0',
      source: { kind: 'pdf', originalPageIndex: 0, baseRotation: 0, aspectRatio: 0.77 },
      addedRotation: 180,
    },
  ];

  const remapped = remapDocumentAnnotations(doc, finalPages);
  assert.equal(remapped.pageCount, 3);
  assert.equal(remapped.variants[1].highlights.length, 1);
  const hl0 = remapped.variants[1].highlights[0];
  assert.equal(hl0.id, 'hl-page0');
  assert.equal(hl0.pageIndex, 2);
  assert.ok(Math.abs(hl0.xStart - 0.6) < 1e-6);
  assert.ok(Math.abs(hl0.xEnd - 0.9) < 1e-6);
  assert.ok(Math.abs(hl0.yCenter - 0.8) < 1e-6);

  assert.equal(remapped.imagePins?.length, 1);
  const pin = remapped.imagePins![0];
  assert.equal(pin.pageIndex, 0);
  assert.ok(Math.abs(pin.x - 0.25) < 1e-6);
  assert.ok(Math.abs(pin.y - 0.25) < 1e-6);
});

test('buildEditedPdfBytes reorders, rotates, deletes, and embeds PNG page into valid PDF binary', async () => {
  const sampleBytes = createSamplePdfBytes();

  // Keep original page 2 (index 2, rotated 90 CW), insert PNG image page (rotated 270), keep original page 0 (index 0)
  const pages: EditablePdfPage[] = [
    {
      id: 'orig-2',
      source: { kind: 'pdf', originalPageIndex: 2, baseRotation: 0, aspectRatio: 0.77 },
      addedRotation: 90,
    },
    {
      id: 'img-new',
      source: {
        kind: 'image',
        fileName: 'diagram.png',
        previewUrl: 'blob:diagram',
        format: 'png',
        bytes: TINY_PNG_BYTES,
        width: 800,
        height: 600,
      },
      addedRotation: 270,
    },
    {
      id: 'orig-0',
      source: { kind: 'pdf', originalPageIndex: 0, baseRotation: 0, aspectRatio: 0.77 },
      addedRotation: 0,
    },
  ];

  const rebuiltBytes = await buildEditedPdfBytes(sampleBytes, pages);
  assert.ok(rebuiltBytes.byteLength > 200);

  const loaded = await PDFDocument.load(rebuiltBytes);
  assert.equal(loaded.getPageCount(), 3);
  assert.equal(loaded.getPage(0).getRotation().angle, 90);
  assert.equal(loaded.getPage(1).getRotation().angle, 270);
  assert.equal(loaded.getPage(2).getRotation().angle, 0);
});
