import test from 'node:test';
import assert from 'node:assert/strict';
import type { PdfDocumentRecord } from '../types/pdf';
import {
  buildVirtualPageSpecsFromEditable,
  createDefaultVirtualPages,
  getImagePageAspectRatio,
  insertEditablePages,
  isPagePlanEqualToOriginal,
  moveEditablePage,
  normalizeRotationDegrees,
  remapDocumentAnnotations,
  removeEditablePageAt,
  resolveEffectivePages,
  rotateEditablePage,
  rotateNormalizedPoint,
  rotatePageDelta,
  type EditablePdfPage,
} from './pdfEditor';

function makeSampleEditablePages(count = 3): EditablePdfPage[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `orig-${idx}`,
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

test('createDefaultVirtualPages, resolveEffectivePages, and isPagePlanEqualToOriginal work cleanly', () => {
  const defaults = createDefaultVirtualPages(3);
  assert.deepEqual(
    defaults.map((p) => p.id),
    ['orig-0', 'orig-1', 'orig-2']
  );
  assert.equal(isPagePlanEqualToOriginal(defaults, 3), true);

  const reordered = moveEditablePage(defaults, 0, 2);
  assert.equal(isPagePlanEqualToOriginal(reordered, 3), false);

  const rotated = rotateEditablePage(defaults, 1, 'cw');
  assert.equal(isPagePlanEqualToOriginal(rotated, 3), false);

  // Filters invalid out-of-range page refs cleanly
  const resolved = resolveEffectivePages(2, [
    { id: 'orig-1', kind: 'pdf', originalPageIndex: 1, addedRotation: 90 },
    { id: 'orig-99', kind: 'pdf', originalPageIndex: 99, addedRotation: 0 },
  ]);
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].id, 'orig-1');
});

test('moveEditablePage, rotateEditablePage, insertEditablePages, and removeEditablePageAt mutate immutably', () => {
  const initial = makeSampleEditablePages(3);

  const reordered = moveEditablePage(initial, 0, 2);
  assert.deepEqual(
    reordered.map((p) => p.id),
    ['orig-1', 'orig-2', 'orig-0']
  );
  assert.deepEqual(
    initial.map((p) => p.id),
    ['orig-0', 'orig-1', 'orig-2']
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
      assetFileName: 'asset_1.png',
      mimeType: 'image/png',
      width: 400,
      height: 300,
    },
    addedRotation: 0,
  };
  const inserted = insertEditablePages(rotated, [imgPage], 0);
  assert.deepEqual(
    inserted.map((p) => p.id),
    ['orig-1', 'img-1', 'orig-2', 'orig-0']
  );

  const removed = removeEditablePageAt(inserted, 2);
  assert.deepEqual(
    removed.map((p) => p.id),
    ['orig-1', 'img-1', 'orig-0']
  );

  const single = makeSampleEditablePages(1);
  assert.equal(removeEditablePageAt(single, 0).length, 1);
});

test('getImagePageAspectRatio swaps width and height at 90 and 270 degrees', () => {
  assert.equal(getImagePageAspectRatio(400, 200, 0), 0.5);
  assert.equal(getImagePageAspectRatio(400, 200, 180), 0.5);
  assert.equal(getImagePageAspectRatio(400, 200, 90), 2);
  assert.equal(getImagePageAspectRatio(400, 200, 270), 2);
});

test('rotateNormalizedPoint and multi-step remapDocumentAnnotations preserve highlights across save & restore', () => {
  assert.deepEqual(rotateNormalizedPoint(0.2, 0.3, 0), { x: 0.2, y: 0.3 });
  assert.deepEqual(rotateNormalizedPoint(0.2, 0.3, 90), { x: 0.7, y: 0.2 });
  assert.deepEqual(rotateNormalizedPoint(0.2, 0.3, 180), { x: 0.8, y: 0.7 });
  assert.deepEqual(rotateNormalizedPoint(0.2, 0.3, 270), { x: 0.3, y: 0.8 });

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

  const step0 = createDefaultVirtualPages(3);
  // Step 1: Move orig-0 to index 2 with 180° rotation, move orig-2 to index 0 with 90° CW, insert image at index 1
  const step1 = [
    { id: 'orig-2', addedRotation: 90 as const },
    { id: 'img-1', addedRotation: 0 as const },
    { id: 'orig-0', addedRotation: 180 as const },
  ];

  const afterSave1 = remapDocumentAnnotations(doc, step0, step1);
  assert.equal(afterSave1.pageCount, 3);
  const hlAfter1 = afterSave1.variants[1].highlights[0];
  assert.equal(hlAfter1.pageIndex, 2);
  assert.ok(Math.abs(hlAfter1.xStart - 0.6) < 1e-6);
  assert.ok(Math.abs(hlAfter1.xEnd - 0.9) < 1e-6);
  assert.ok(Math.abs(hlAfter1.yCenter - 0.8) < 1e-6);
  assert.equal(afterSave1.imagePins![0].pageIndex, 0);
  assert.ok(Math.abs(afterSave1.imagePins![0].x - 0.25) < 1e-6);
  assert.ok(Math.abs(afterSave1.imagePins![0].y - 0.25) < 1e-6);

  // Step 2: Restore back to original order & 0° rotation -> highlights return to exact original position!
  const afterRestore = remapDocumentAnnotations(afterSave1, step1, step0);
  const hlRestored = afterRestore.variants[1].highlights[0];
  assert.equal(hlRestored.pageIndex, 0);
  assert.ok(Math.abs(hlRestored.xStart - 0.1) < 1e-6);
  assert.ok(Math.abs(hlRestored.xEnd - 0.4) < 1e-6);
  assert.ok(Math.abs(hlRestored.yCenter - 0.2) < 1e-6);
  assert.equal(afterRestore.imagePins![0].pageIndex, 2);
  assert.ok(Math.abs(afterRestore.imagePins![0].x - 0.25) < 1e-6);
  assert.ok(Math.abs(afterRestore.imagePins![0].y - 0.75) < 1e-6);
});

test('buildVirtualPageSpecsFromEditable produces clean serializable virtual page specs', () => {
  const editable: EditablePdfPage[] = [
    {
      id: 'orig-1',
      source: { kind: 'pdf', originalPageIndex: 1, baseRotation: 0, aspectRatio: 1.3 },
      addedRotation: 90,
    },
    {
      id: 'imgpage-1',
      source: {
        kind: 'image',
        fileName: 'diagram.jpg',
        previewUrl: 'blob:tmp',
        mimeType: 'image/jpeg',
        width: 1200,
        height: 900,
      },
      addedRotation: 180,
    },
  ];
  const specs = buildVirtualPageSpecsFromEditable(editable, { 'imgpage-1': 'asset_abc.jpg' });
  assert.equal(specs.length, 2);
  assert.deepEqual(specs[0], {
    id: 'orig-1',
    kind: 'pdf',
    originalPageIndex: 1,
    addedRotation: 90,
  });
  assert.deepEqual(specs[1], {
    id: 'imgpage-1',
    kind: 'image',
    assetFileName: 'asset_abc.jpg',
    originalName: 'diagram.jpg',
    mimeType: 'image/jpeg',
    width: 1200,
    height: 900,
    addedRotation: 180,
  });
});
