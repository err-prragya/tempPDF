import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  Camera,
  Check,
  ChevronLeft,
  ChevronRight,
  ImagePlus,
  RotateCcw,
  RotateCw,
  Save,
  Trash2,
} from 'lucide-react';
import type { PdfDocumentRecord } from '../types/pdf';
import { getPdfDisplayName } from '../utils/folderTree';
import { openPdfHandle, schedulePageRender, type ParsedPdfHandle } from '../utils/pdfLoader';
import {
  buildEditedPdfBytes,
  insertEditablePages,
  moveEditablePage,
  prepareImageForPdfPage,
  remapDocumentAnnotations,
  removeEditablePageAt,
  rotateEditablePage,
  type EditablePdfPage,
  type RotationDelta,
} from '../utils/pdfEditor';
import { createId } from '../utils/variants';
import { CameraCropModal } from './CameraCropModal';

interface PdfEditModeProps {
  documentRecord: PdfDocumentRecord;
  pdfSource: Blob | Uint8Array;
  returnTargetLabel?: string;
  onBack: () => void;
  onSaveEditedPdf: (
    rebuiltBytes: Uint8Array,
    updatedDocument: PdfDocumentRecord
  ) => Promise<void>;
}

function getPreviewDimensionsPct(
  aspectRatioHeightOverWidth: number
): { widthPct: string; heightPct: string } {
  const safeRatio =
    Number.isFinite(aspectRatioHeightOverWidth) && aspectRatioHeightOverWidth > 0.1
      ? aspectRatioHeightOverWidth
      : 1.3;
  // Fit unrotated box inside square so rotating by 90/180/270 never clips
  if (safeRatio >= 1) {
    const wPct = Math.max(20, Math.min(100, (1 / safeRatio) * 100));
    return { widthPct: `${wPct.toFixed(2)}%`, heightPct: '100%' };
  }
  const hPct = Math.max(20, Math.min(100, safeRatio * 100));
  return {
    widthPct: '100%',
    heightPct: `${hPct.toFixed(2)}%`,
  };
}

export const PdfEditMode: React.FC<PdfEditModeProps> = ({
  documentRecord,
  pdfSource,
  returnTargetLabel = 'Library',
  onBack,
  onSaveEditedPdf,
}) => {
  const imageInputRef = useRef<HTMLInputElement>(null);
  const createdObjectUrlsRef = useRef<Set<string>>(new Set());
  const baselinePagesRef = useRef<EditablePdfPage[]>([]);
  const documentRecordRef = useRef<PdfDocumentRecord>(documentRecord);
  documentRecordRef.current = documentRecord;

  const [pages, setPages] = useState<EditablePdfPage[]>([]);
  const [thumbnails, setThumbnails] = useState<Record<number, string>>({});
  const [selectedPageId, setSelectedPageId] = useState<string | null>(null);
  const [draggedIndex, setDraggedIndex] = useState<number | null>(null);
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null);

  const [isParsing, setIsParsing] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [isImportingImages, setIsImportingImages] = useState(false);
  const [isCameraOpen, setIsCameraOpen] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [confirmDiscardOpen, setConfirmDiscardOpen] = useState(false);

  const revokeCreatedUrls = useCallback(() => {
    for (const url of createdObjectUrlsRef.current) {
      URL.revokeObjectURL(url);
    }
    createdObjectUrlsRef.current.clear();
  }, []);

  // Ensure Edit Mode always runs cleanly upright in Portrait/responsive mode (no fullscreen landscape lock)
  useEffect(() => {
    try {
      if (document.fullscreenElement) {
        document.exitFullscreen?.().catch(() => {});
      }
      const orientation = screen.orientation as ScreenOrientation & {
        unlock?: () => void;
      };
      orientation?.unlock?.();
    } catch {
      // ignore orientation restrictions
    }
  }, []);

  useEffect(() => {
    return () => {
      revokeCreatedUrls();
    };
  }, [revokeCreatedUrls]);

  useEffect(() => {
    if (!savedNotice) return;
    const timer = window.setTimeout(() => setSavedNotice(null), 2600);
    return () => window.clearTimeout(timer);
  }, [savedNotice]);

  // Parse PDF pages and progressively render thumbnails via renderQueue
  useEffect(() => {
    let active = true;
    let handle: ParsedPdfHandle | null = null;
    setIsParsing(true);
    setLoadError(null);
    setActionError(null);
    setThumbnails({});
    setSelectedPageId(null);
    setConfirmDiscardOpen(false);
    revokeCreatedUrls();

    (async () => {
      try {
        const opened = await openPdfHandle(pdfSource);
        if (!active) {
          await opened.dispose();
          return;
        }
        handle = opened;

        const count = opened.pdf.numPages;
        const initialPages: EditablePdfPage[] = [];

        for (let pageIdx = 0; pageIdx < count; pageIdx++) {
          const pdfPage = await opened.pdf.getPage(pageIdx + 1);
          if (!active) return;
          const vp = pdfPage.getViewport({ scale: 1 });
          const aspectRatio = vp.height / Math.max(1, vp.width);
          initialPages.push({
            id: `pdf-p-${pageIdx}`,
            source: {
              kind: 'pdf',
              originalPageIndex: pageIdx,
              baseRotation: pdfPage.rotate || 0,
              aspectRatio: Number.isFinite(aspectRatio) && aspectRatio > 0 ? aspectRatio : 1.3,
            },
            addedRotation: 0,
          });
        }

        if (!active) return;
        baselinePagesRef.current = initialPages;
        setPages(initialPages);
        setIsParsing(false);

        // Render page thumbnails cleanly in background respecting max-2 concurrency
        for (let pageIdx = 0; pageIdx < count; pageIdx++) {
          if (!active) break;
          await schedulePageRender(
            () => pageIdx,
            () => !active,
            async () => {
              if (!active) return;
              const pdfPage = await opened.pdf.getPage(pageIdx + 1);
              if (!active) return;
              const baseVp = pdfPage.getViewport({ scale: 1 });
              const targetMaxEdge = 320;
              const scale = Math.min(
                1.5,
                targetMaxEdge / Math.max(1, baseVp.width, baseVp.height)
              );
              const vp = pdfPage.getViewport({ scale });
              const canvas = document.createElement('canvas');
              canvas.width = Math.max(1, Math.round(vp.width));
              canvas.height = Math.max(1, Math.round(vp.height));
              const ctx = canvas.getContext('2d', { alpha: false });
              if (!ctx) return;
              ctx.fillStyle = '#FFFFFF';
              ctx.fillRect(0, 0, canvas.width, canvas.height);

              const renderTask = pdfPage.render({
                canvasContext: ctx,
                canvas,
                viewport: vp,
              });
              await renderTask.promise;
              if (!active) {
                canvas.width = 0;
                canvas.height = 0;
                return;
              }
              const dataUrl = canvas.toDataURL('image/jpeg', 0.84);
              canvas.width = 0;
              canvas.height = 0;
              if (active) {
                setThumbnails((prev) => ({ ...prev, [pageIdx]: dataUrl }));
              }
            }
          );
        }
      } catch (err) {
        if (active) {
          console.error('Failed to open PDF for editing:', err);
          setLoadError('Unable to load this PDF for editing. It may be encrypted or corrupted.');
          setIsParsing(false);
        }
      }
    })();

    return () => {
      active = false;
      if (handle) {
        handle.dispose().catch(() => {});
      }
    };
  }, [pdfSource, revokeCreatedUrls]);

  const isDirty = useMemo(() => {
    const base = baselinePagesRef.current;
    if (pages.length !== base.length) return true;
    for (let i = 0; i < pages.length; i++) {
      const a = pages[i];
      const b = base[i];
      if (!b || a.id !== b.id || a.addedRotation !== b.addedRotation) {
        return true;
      }
    }
    return false;
  }, [pages]);

  const selectedIndex = useMemo(
    () => (selectedPageId ? pages.findIndex((p) => p.id === selectedPageId) : -1),
    [pages, selectedPageId]
  );

  const appendImageFilesAsPages = useCallback(
    async (files: File[]) => {
      if (files.length === 0) return;
      setActionError(null);
      setIsImportingImages(true);
      try {
        const addedPages: EditablePdfPage[] = [];
        for (const file of files) {
          const imgSource = await prepareImageForPdfPage(file);
          createdObjectUrlsRef.current.add(imgSource.previewUrl);
          addedPages.push({
            id: createId('imgpage'),
            source: imgSource,
            addedRotation: 0,
          });
        }
        setPages((prev) => {
          const anchorIdx = selectedPageId
            ? prev.findIndex((p) => p.id === selectedPageId)
            : -1;
          return insertEditablePages(prev, addedPages, anchorIdx >= 0 ? anchorIdx : null);
        });
        const lastAdded = addedPages[addedPages.length - 1];
        if (lastAdded) {
          setSelectedPageId(lastAdded.id);
        }
        setConfirmDiscardOpen(false);
      } catch (err) {
        console.error('Failed preparing image page:', err);
        setActionError(
          err instanceof Error ? err.message : 'Could not prepare image to add as PDF page.'
        );
      } finally {
        setIsImportingImages(false);
      }
    },
    [selectedPageId]
  );

  const handleImageFileInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const picked = e.target.files ? Array.from(e.target.files) : [];
    e.target.value = '';
    if (picked.length > 0) {
      void appendImageFilesAsPages(picked);
    }
  };

  const handleCroppedCameraFile = (file: File) => {
    setIsCameraOpen(false);
    void appendImageFilesAsPages([file]);
  };

  const handleReset = () => {
    setPages(baselinePagesRef.current);
    setSelectedPageId(null);
    setActionError(null);
    setConfirmDiscardOpen(false);
  };

  const handleRequestBack = () => {
    if (isDirty && !confirmDiscardOpen) {
      setConfirmDiscardOpen(true);
      return;
    }
    onBack();
  };

  const handleSave = async () => {
    if (isSaving || isParsing || pages.length === 0) return;
    setActionError(null);
    setIsSaving(true);
    try {
      const originalBytes =
        pdfSource instanceof Uint8Array
          ? pdfSource
          : new Uint8Array(await pdfSource.arrayBuffer());
      const rebuiltBytes = await buildEditedPdfBytes(originalBytes, pages);
      const remappedDoc = remapDocumentAnnotations(documentRecordRef.current, pages);
      await onSaveEditedPdf(rebuiltBytes, {
        ...remappedDoc,
        fileSize: rebuiltBytes.byteLength,
      });
      setSavedNotice('PDF saved');
      setConfirmDiscardOpen(false);
    } catch (err) {
      console.error('Failed saving edited PDF:', err);
      setActionError(
        err instanceof Error ? err.message : 'Failed to rebuild and save edited PDF.'
      );
    } finally {
      setIsSaving(false);
    }
  };

  const displayName = getPdfDisplayName(documentRecord.name);

  return (
    <>
      <div
        data-testid="pdf-edit-mode"
        data-orientation="portrait"
        className="fixed inset-0 z-50 bg-neutral-950 text-slate-100 flex flex-col overflow-hidden"
      >
        {/* Top Header (56px fixed) */}
        <header className="h-14 shrink-0 border-b border-slate-800/80 bg-slate-950/95 px-3 sm:px-5 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <button
              type="button"
              onClick={handleRequestBack}
              aria-label={`Back to ${returnTargetLabel}`}
              className="inline-flex items-center justify-center gap-1.5 min-h-[40px] px-2.5 text-xs font-medium text-slate-200 hover:text-white bg-slate-900 hover:bg-slate-800 border border-slate-800 rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              <ArrowLeft className="w-4 h-4" aria-hidden="true" />
              <span className="hidden sm:inline">{returnTargetLabel}</span>
            </button>

            <div className="min-w-0">
              <h1
                title={documentRecord.name}
                className="font-display text-sm font-bold text-white truncate"
              >
                {displayName}
              </h1>
              <p className="text-[11px] text-slate-400 font-mono-num truncate">
                {pages.length} {pages.length === 1 ? 'page' : 'pages'}
                {isDirty ? ' · Modified' : savedNotice ? ` · ${savedNotice}` : ''}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={handleSave}
            disabled={!isDirty || isSaving || isParsing || pages.length === 0}
            className="inline-flex items-center justify-center gap-1.5 min-h-[40px] px-3.5 text-xs font-semibold text-slate-950 bg-amber-400 hover:bg-amber-300 rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-40 disabled:pointer-events-none"
          >
            {savedNotice && !isDirty ? (
              <Check className="w-3.5 h-3.5" aria-hidden="true" />
            ) : (
              <Save className="w-3.5 h-3.5" aria-hidden="true" />
            )}
            <span>{isSaving ? 'Saving...' : 'Save PDF'}</span>
          </button>
        </header>

        {/* Inline Unsaved-Changes Confirmation Strip */}
        {confirmDiscardOpen && (
          <div
            role="alert"
            className="shrink-0 bg-amber-950/60 border-b border-amber-700/60 px-4 py-2.5 flex items-center justify-between gap-3 text-xs"
          >
            <span className="text-amber-100 font-medium">
              Discard unsaved page edits?
            </span>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => setConfirmDiscardOpen(false)}
                className="px-3 py-1.5 rounded-md bg-slate-800 hover:bg-slate-700 text-slate-200 font-medium whitespace-nowrap"
              >
                Keep Editing
              </button>
              <button
                type="button"
                onClick={onBack}
                className="px-3 py-1.5 rounded-md bg-red-600 hover:bg-red-500 text-white font-semibold whitespace-nowrap"
              >
                Discard
              </button>
            </div>
          </div>
        )}

        {/* Inline Error Banner */}
        {actionError && (
          <div
            role="alert"
            className="shrink-0 bg-red-950/70 border-b border-red-900/70 px-4 py-2 flex items-center justify-between gap-3 text-xs text-red-200"
          >
            <div className="flex items-center gap-2 min-w-0">
              <AlertCircle className="w-4 h-4 text-red-400 shrink-0" aria-hidden="true" />
              <span className="truncate">{actionError}</span>
            </div>
            <button
              type="button"
              onClick={() => setActionError(null)}
              className="px-2 py-1 rounded hover:bg-red-900/60 font-medium shrink-0"
            >
              Dismiss
            </button>
          </div>
        )}

        {/* Scrollable Portrait Page Grid */}
        <main className="flex-1 min-h-0 overflow-y-auto px-3 sm:px-5 py-4">
          {loadError ? (
            <div className="max-w-md mx-auto mt-12 rounded-2xl border border-slate-800 bg-slate-900 p-6 text-center space-y-4">
              <p className="text-sm text-red-300">{loadError}</p>
              <button
                type="button"
                onClick={onBack}
                className="px-4 py-2 text-xs font-semibold text-white bg-slate-800 hover:bg-slate-700 rounded-lg"
              >
                Back to {returnTargetLabel}
              </button>
            </div>
          ) : isParsing ? (
            <div className="h-full flex items-center justify-center">
              <p className="text-sm text-slate-400">Loading PDF pages...</p>
            </div>
          ) : (
            <div className="max-w-5xl mx-auto space-y-3">
              <div className="flex items-center justify-between gap-2 text-xs text-slate-400 px-0.5">
                <span>
                  {selectedIndex >= 0
                    ? `Page ${selectedIndex + 1} selected · New images insert after page ${selectedIndex + 1}`
                    : 'Tap a page to set insert position, or reorder and rotate below.'}
                </span>
              </div>

              <div
                data-testid="edit-pages-grid"
                className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3 sm:gap-4"
              >
                {pages.map((page, idx) => {
                  const isSelected = selectedPageId === page.id;
                  const isDragTarget = dragOverIndex === idx && draggedIndex !== idx;
                  const thumbUrl =
                    page.source.kind === 'pdf'
                      ? thumbnails[page.source.originalPageIndex]
                      : page.source.previewUrl;
                  const aspectRatio =
                    page.source.kind === 'pdf'
                      ? page.source.aspectRatio
                      : page.source.height / Math.max(1, page.source.width);
                  const { widthPct, heightPct } = getPreviewDimensionsPct(aspectRatio);
                  const canDelete = pages.length > 1;
                  const canMoveEarlier = idx > 0;
                  const canMoveLater = idx < pages.length - 1;

                  return (
                    <article
                      key={page.id}
                      data-testid={`edit-page-card-${idx + 1}`}
                      draggable
                      onDragStart={(e) => {
                        setDraggedIndex(idx);
                        e.dataTransfer.effectAllowed = 'move';
                        e.dataTransfer.setData('text/plain', String(idx));
                      }}
                      onDragOver={(e) => {
                        e.preventDefault();
                        e.dataTransfer.dropEffect = 'move';
                        if (dragOverIndex !== idx) setDragOverIndex(idx);
                      }}
                      onDragLeave={() => {
                        if (dragOverIndex === idx) setDragOverIndex(null);
                      }}
                      onDrop={(e) => {
                        e.preventDefault();
                        const from = draggedIndex;
                        setDraggedIndex(null);
                        setDragOverIndex(null);
                        if (from !== null && from !== idx) {
                          setPages((prev) => moveEditablePage(prev, from, idx));
                        }
                      }}
                      onDragEnd={() => {
                        setDraggedIndex(null);
                        setDragOverIndex(null);
                      }}
                      className={`rounded-xl border bg-slate-900/75 flex flex-col overflow-hidden transition-colors ${
                        isDragTarget
                          ? 'border-amber-300 ring-2 ring-amber-400/50'
                          : isSelected
                          ? 'border-amber-400'
                          : 'border-slate-800 hover:border-slate-700'
                      }`}
                    >
                      {/* Selectable Thumbnail Stage */}
                      <button
                        type="button"
                        onClick={() =>
                          setSelectedPageId((cur) => (cur === page.id ? null : page.id))
                        }
                        aria-label={`Select page ${idx + 1}`}
                        aria-pressed={isSelected}
                        className="relative w-full aspect-square p-2.5 bg-neutral-900/90 flex items-center justify-center overflow-hidden focus-visible:outline-2 focus-visible:outline-amber-400"
                      >
                        {thumbUrl ? (
                          <img
                            src={thumbUrl}
                            alt={`Page ${idx + 1} preview`}
                            draggable={false}
                            style={{
                              width: widthPct,
                              height: heightPct,
                              transform: `rotate(${page.addedRotation}deg)`,
                            }}
                            className="object-contain bg-white shadow-md rounded-[2px] transition-transform duration-150 select-none pointer-events-none"
                          />
                        ) : (
                          <span className="text-[11px] font-mono-num text-slate-500">
                            Rendering...
                          </span>
                        )}
                      </button>

                      {/* Clean Page Footer Metadata + Action Strip */}
                      <div className="p-2 border-t border-slate-800/80 space-y-1.5 bg-slate-950/60">
                        <div className="flex items-center justify-between gap-1 px-0.5">
                          <span className="text-xs font-semibold text-white font-mono-num">
                            Page {idx + 1}
                          </span>
                          <span className="text-[11px] text-slate-400 font-mono-num truncate">
                            {page.source.kind === 'image'
                              ? 'Image'
                              : `Orig ${page.source.originalPageIndex + 1}`}
                            {page.addedRotation !== 0 ? ` · ${page.addedRotation}°` : ''}
                          </span>
                        </div>

                        <div className="grid grid-cols-5 gap-1">
                          <button
                            type="button"
                            onClick={() =>
                              setPages((prev) => moveEditablePage(prev, idx, idx - 1))
                            }
                            disabled={!canMoveEarlier}
                            aria-label={`Move page ${idx + 1} earlier`}
                            className="min-h-[38px] flex items-center justify-center rounded-lg bg-slate-800/80 hover:bg-slate-700 text-slate-200 disabled:opacity-30 disabled:pointer-events-none transition-colors"
                          >
                            <ChevronLeft className="w-4 h-4" aria-hidden="true" />
                          </button>

                          <button
                            type="button"
                            onClick={() =>
                              setPages((prev) => moveEditablePage(prev, idx, idx + 1))
                            }
                            disabled={!canMoveLater}
                            aria-label={`Move page ${idx + 1} later`}
                            className="min-h-[38px] flex items-center justify-center rounded-lg bg-slate-800/80 hover:bg-slate-700 text-slate-200 disabled:opacity-30 disabled:pointer-events-none transition-colors"
                          >
                            <ChevronRight className="w-4 h-4" aria-hidden="true" />
                          </button>

                          <button
                            type="button"
                            onClick={() =>
                              setPages((prev) => rotateEditablePage(prev, idx, 'ccw'))
                            }
                            aria-label={`Rotate page ${idx + 1} left`}
                            className="min-h-[38px] flex items-center justify-center rounded-lg bg-slate-800/80 hover:bg-slate-700 text-slate-200 transition-colors"
                          >
                            <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                          </button>

                          <button
                            type="button"
                            onClick={() =>
                              setPages((prev) => rotateEditablePage(prev, idx, 'cw'))
                            }
                            aria-label={`Rotate page ${idx + 1} right`}
                            className="min-h-[38px] flex items-center justify-center rounded-lg bg-slate-800/80 hover:bg-slate-700 text-slate-200 transition-colors"
                          >
                            <RotateCw className="w-3.5 h-3.5" aria-hidden="true" />
                          </button>

                          <button
                            type="button"
                            onClick={() => {
                              setPages((prev) => removeEditablePageAt(prev, idx));
                              if (selectedPageId === page.id) setSelectedPageId(null);
                            }}
                            disabled={!canDelete}
                            aria-label={`Delete page ${idx + 1}`}
                            className="min-h-[38px] flex items-center justify-center rounded-lg bg-slate-800/80 hover:bg-red-900/70 text-slate-300 hover:text-red-300 disabled:opacity-30 disabled:pointer-events-none transition-colors"
                          >
                            <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                          </button>
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>
            </div>
          )}
        </main>

        {/* Bottom Thumb-Zone Action Bar (64px fixed) */}
        <footer className="h-16 shrink-0 border-t border-slate-800/80 bg-slate-950/95 px-3 sm:px-5 flex items-center justify-between gap-2 pb-[env(safe-area-inset-bottom)]">
          <div className="flex items-center gap-2 flex-1 min-w-0">
            <button
              type="button"
              onClick={() => imageInputRef.current?.click()}
              disabled={isParsing || isImportingImages || isSaving}
              className="flex-1 sm:flex-none inline-flex items-center justify-center gap-1.5 min-h-[44px] px-3.5 text-xs font-semibold text-slate-100 bg-slate-800 hover:bg-slate-700 border border-slate-700 rounded-xl transition-colors whitespace-nowrap disabled:opacity-40"
            >
              <ImagePlus className="w-4 h-4 text-amber-400 shrink-0" aria-hidden="true" />
              <span>{isImportingImages ? 'Adding...' : 'Import Image'}</span>
            </button>

            <button
              type="button"
              onClick={() => setIsCameraOpen(true)}
              disabled={isParsing || isImportingImages || isSaving}
              className="flex-1 sm:flex-none inline-flex items-center justify-center gap-1.5 min-h-[44px] px-3.5 text-xs font-semibold text-slate-100 bg-slate-800 hover:bg-slate-700 border border-slate-700 rounded-xl transition-colors whitespace-nowrap disabled:opacity-40"
            >
              <Camera className="w-4 h-4 text-amber-400 shrink-0" aria-hidden="true" />
              <span>Capture Image</span>
            </button>
          </div>

          <button
            type="button"
            onClick={handleReset}
            disabled={!isDirty || isSaving || isParsing}
            className="inline-flex items-center justify-center min-h-[44px] px-3.5 text-xs font-medium text-slate-300 hover:text-white bg-slate-900 hover:bg-slate-800 border border-slate-800 rounded-xl transition-colors whitespace-nowrap shrink-0 disabled:opacity-35 disabled:pointer-events-none"
          >
            Reset
          </button>

          <input
            ref={imageInputRef}
            type="file"
            accept="image/*"
            multiple
            onChange={handleImageFileInputChange}
            className="hidden"
            aria-label="Import image as PDF page"
          />
        </footer>
      </div>

      {/* Upright Camera Capture & Crop Modal */}
      <CameraCropModal
        isOpen={isCameraOpen}
        onClose={() => setIsCameraOpen(false)}
        onConfirmCroppedFile={handleCroppedCameraFile}
        confirmLabel="Add as Page"
      />
    </>
  );
};
