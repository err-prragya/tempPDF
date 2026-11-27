import { useCallback, useEffect, useRef, useState } from 'react';
import type { HighlightRect, ImagePin, PdfDocumentRecord, VirtualPageSpec } from './types/pdf';
import { LibraryView, type FolderMode } from './components/LibraryView';
import { LandscapeReader } from './components/LandscapeReader';
import { PdfEditMode } from './components/PdfEditMode';
import { OfflineIndicator } from './components/OfflineIndicator';
import {
  computeBlobFingerprint,
  FOLDER_DATA_FILENAME,
  serializeFolderMetadata,
  type FolderMetadataFile,
} from './utils/folderMetadata';
import {
  clearSavedFolderHandle,
  deleteImageAssetFromFolder,
  deletePdfFromFolder,
  isDirectoryPickerSupported,
  loadSavedFolderHandle,
  pickReadWriteFolder,
  readImageAssetFromFolder,
  scanFallbackDirectoryFiles,
  scanFolderHandle,
  verifyFolderPermission,
  writeFolderMetadata,
  writeImageAssetToFolder,
  writePdfFileToFolder,
  type FileSystemDirectoryHandleWithPerms,
} from './utils/folderStorage';
import { validatePdfHeader, warmPdfWorker } from './utils/pdfLoader';
import { createSamplePdfBytes } from './utils/samplePdf';
import {
  addHighlightToVariant,
  addUniversalImagePinToDocument,
  clampHighlightWidth,
  clampOpacity,
  createId,
  createNewVariant,
  deleteVariantAt,
  duplicateVariant,
  getDocumentImagePins,
  isAssetReferencedInDocuments,
  removeHighlightFromVariant,
  removeUniversalImagePinFromDocument,
  renameVariantAt,
  undoLastHighlight,
  updateHighlightStarsInVariant,
} from './utils/variants';

export default function App() {
  const [folderMode, setFolderMode] = useState<FolderMode>('none');
  const [folderName, setFolderName] = useState<string | null>(null);
  const [documents, setDocuments] = useState<PdfDocumentRecord[]>([]);
  const [subfolders, setSubfolders] = useState<string[]>([]);
  const [currentFolderPath, setCurrentFolderPath] = useState<string>('');
  const [activeDocId, setActiveDocId] = useState<string | null>(null);
  const [activeSource, setActiveSource] = useState<Blob | Uint8Array | null>(null);
  const [activeMode, setActiveMode] = useState<'reader' | 'edit'>('reader');
  const [editReturnView, setEditReturnView] = useState<'library' | 'reader'>('library');
  const [isLoading, setIsLoading] = useState(true);
  const [isBusy, setIsBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const documentsRef = useRef<PdfDocumentRecord[]>([]);
  const dirHandleRef = useRef<FileSystemDirectoryHandleWithPerms | null>(null);
  const dirHandlesByPathRef = useRef<Record<string, FileSystemDirectoryHandleWithPerms>>({});
  const fileHandlesRef = useRef<Record<string, FileSystemFileHandle>>({});
  const fallbackFilesRef = useRef<Record<string, File>>({});
  const fallbackAssetsRef = useRef<Map<string, Blob>>(new Map());
  const assetUrlCacheRef = useRef<Map<string, string>>(new Map());
  const metadataRef = useRef<FolderMetadataFile>({
    version: 1,
    updatedAt: Date.now(),
    documents: {},
  });
  const fingerprintCancelRef = useRef(0);
  const activeDocIdRef = useRef<string | null>(null);
  activeDocIdRef.current = activeDocId;

  const commitDocuments = useCallback((nextDocs: PdfDocumentRecord[]) => {
    documentsRef.current = nextDocs;
    setDocuments(nextDocs);
  }, []);

  useEffect(() => {
    const warmTimer = window.setTimeout(() => {
      warmPdfWorker();
    }, 350);
    const cache = assetUrlCacheRef.current;
    return () => {
      window.clearTimeout(warmTimer);
      for (const url of cache.values()) {
        URL.revokeObjectURL(url);
      }
      cache.clear();
    };
  }, []);

  const scheduleFingerprintBackfill = useCallback(
    (handle: FileSystemDirectoryHandleWithPerms, docs: PdfDocumentRecord[]) => {
      const missingIds = docs.filter((d) => !d.contentHash).map((d) => d.id);
      if (missingIds.length === 0) return;

      const token = ++fingerprintCancelRef.current;
      let index = 0;
      let dirtySinceFlush = 0;

      const step = async () => {
        if (
          fingerprintCancelRef.current !== token ||
          dirHandleRef.current !== handle
        ) {
          return;
        }
        if (activeDocIdRef.current !== null) {
          window.setTimeout(() => {
            void step();
          }, 1000);
          return;
        }
        if (index >= missingIds.length) {
          if (dirtySinceFlush > 0) {
            metadataRef.current = await writeFolderMetadata(
              handle,
              documentsRef.current,
              metadataRef.current
            ).catch(() => metadataRef.current);
          }
          return;
        }

        const docId = missingIds[index++];
        const target = documentsRef.current.find((d) => d.id === docId);
        if (target && !target.contentHash) {
          const fh = fileHandlesRef.current[target.name];
          if (fh) {
            try {
              const file = await fh.getFile();
              const hash = await computeBlobFingerprint(file);
              if (
                fingerprintCancelRef.current === token &&
                dirHandleRef.current === handle
              ) {
                const updated = documentsRef.current.map((d) =>
                  d.id === docId && !d.contentHash ? { ...d, contentHash: hash } : d
                );
                commitDocuments(updated);
                dirtySinceFlush++;
                if (dirtySinceFlush >= 10) {
                  dirtySinceFlush = 0;
                  metadataRef.current = await writeFolderMetadata(
                    handle,
                    updated,
                    metadataRef.current
                  ).catch(() => metadataRef.current);
                }
              }
            } catch {
              // ignore transient read error during background backfill
            }
          }
        }

        if (fingerprintCancelRef.current === token) {
          window.setTimeout(() => {
            void step();
          }, 80);
        }
      };

      window.setTimeout(() => {
        void step();
      }, 250);
    },
    [commitDocuments]
  );

  const applyScannedHandle = useCallback(
    async (handle: FileSystemDirectoryHandleWithPerms) => {
      fingerprintCancelRef.current++;
      dirHandleRef.current = handle;
      fallbackFilesRef.current = {};
      const scan = await scanFolderHandle(handle);
      fileHandlesRef.current = scan.fileHandlesByName;
      dirHandlesByPathRef.current = scan.dirHandlesByPath;
      metadataRef.current = scan.metadata;
      setFolderName(scan.folderName);
      commitDocuments(scan.documents);
      setSubfolders(scan.subfolders);
      setFolderMode('readwrite');

      // Only write .temppdf-data.json on load when documents are new, moved, or need metadata sync
      const needsInitialSync =
        scan.documents.length > 0 &&
        scan.documents.some((doc) => {
          const prev = scan.metadata.documents[doc.name];
          return !prev || prev.id !== doc.id || prev.fileSize !== doc.fileSize;
        });
      if (needsInitialSync) {
        metadataRef.current = await writeFolderMetadata(
          handle,
          scan.documents,
          scan.metadata
        );
      }

      scheduleFingerprintBackfill(handle, scan.documents);
    },
    [commitDocuments, scheduleFingerprintBackfill]
  );

  // On startup, check if user previously linked a folder handle
  useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        const savedHandle = await loadSavedFolderHandle();
        if (!mounted || !savedHandle) return;

        const hasGrant = await verifyFolderPermission(savedHandle, false);
        if (!mounted) return;

        if (hasGrant) {
          await applyScannedHandle(savedHandle);
        } else {
          dirHandleRef.current = savedHandle;
          setFolderName(savedHandle.name);
          setFolderMode('pending-permission');
        }
      } catch (err) {
        console.error('Failed to restore saved folder:', err);
        await clearSavedFolderHandle();
      } finally {
        if (mounted) setIsLoading(false);
      }
    })();

    return () => {
      mounted = false;
    };
  }, [applyScannedHandle]);

  const persistMetadataToFolder = useCallback(
    (nextDocs: PdfDocumentRecord[]) => {
      const handle = dirHandleRef.current;
      if (!handle || folderMode !== 'readwrite') return;
      writeFolderMetadata(handle, nextDocs, metadataRef.current)
        .then((nextMeta) => {
          metadataRef.current = nextMeta;
        })
        .catch((err) => {
          console.error('Failed to write .temppdf-data.json to folder:', err);
          setErrorMessage('Could not write .temppdf-data.json to the folder. Check write permissions.');
        });
    },
    [folderMode]
  );

  const updateActiveDocument = useCallback(
    (updater: (doc: PdfDocumentRecord) => PdfDocumentRecord) => {
      let changed = false;
      const nextDocs = documentsRef.current.map((doc) => {
        if (doc.id !== activeDocId) return doc;
        const next = updater(doc);
        if (next !== doc) changed = true;
        return next;
      });
      if (!changed) return;
      commitDocuments(nextDocs);
      persistMetadataToFolder(nextDocs);
    },
    [activeDocId, commitDocuments, persistMetadataToFolder]
  );

  const handleChooseFolder = async () => {
    setErrorMessage(null);
    if (!isDirectoryPickerSupported()) {
      setErrorMessage(
        'Direct folder read/write requires Chrome or Edge. Use "Browse Folder (Compatibility)" instead.'
      );
      return;
    }

    setIsBusy(true);
    try {
      const handle = await pickReadWriteFolder();
      const granted = await verifyFolderPermission(handle, true);
      if (!granted) {
        setErrorMessage('Read/write folder permission is required to load PDFs and store data.');
        return;
      }
      setCurrentFolderPath('');
      await applyScannedHandle(handle);
    } catch (err) {
      const errObj = err as { name?: string };
      if (errObj?.name === 'AbortError') {
        return;
      }
      if (errObj?.name === 'SecurityError') {
        setErrorMessage(
          'Folder picker was blocked inside this embedded frame. Open the app in a standalone browser tab or use "Browse Folder (Compatibility)".'
        );
        return;
      }
      console.error('Folder selection failed:', err);
      setErrorMessage('Could not open the selected folder.');
    } finally {
      setIsBusy(false);
    }
  };

  const handleReconnectFolder = async () => {
    const handle = dirHandleRef.current;
    if (!handle) {
      await handleChooseFolder();
      return;
    }
    setIsBusy(true);
    setErrorMessage(null);
    try {
      const granted = await verifyFolderPermission(handle, true);
      if (!granted) {
        setErrorMessage('Folder permission was not granted.');
        return;
      }
      await applyScannedHandle(handle);
    } catch (err) {
      console.error('Reconnect folder failed:', err);
      setErrorMessage('Could not reconnect to the folder. Try selecting it again.');
    } finally {
      setIsBusy(false);
    }
  };

  const handleRefreshFolder = async () => {
    const handle = dirHandleRef.current;
    if (!handle) return;
    setIsBusy(true);
    setErrorMessage(null);
    try {
      await applyScannedHandle(handle);
    } catch (err) {
      console.error('Folder refresh failed:', err);
      setErrorMessage('Could not refresh the folder contents.');
    } finally {
      setIsBusy(false);
    }
  };

  const handleFallbackFolderSelected = async (fileList: FileList) => {
    setIsBusy(true);
    setErrorMessage(null);
    try {
      dirHandleRef.current = null;
      dirHandlesByPathRef.current = {};
      fileHandlesRef.current = {};
      const scan = await scanFallbackDirectoryFiles(fileList);
      fallbackFilesRef.current = scan.filesByName;
      metadataRef.current = scan.metadata;
      setFolderName(scan.folderName);
      commitDocuments(scan.documents);
      setSubfolders(scan.subfolders);
      setCurrentFolderPath('');
      setFolderMode('readonly-fallback');
    } catch (err) {
      console.error('Fallback folder load failed:', err);
      setErrorMessage('Could not read the selected folder.');
    } finally {
      setIsBusy(false);
    }
  };

  const handleExportFallbackMetadata = () => {
    const json = serializeFolderMetadata(documents, metadataRef.current);
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = FOLDER_DATA_FILENAME;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const openDocumentById = useCallback(
    async (
      docId: string,
      mode: 'reader' | 'edit' = 'reader',
      returnTo: 'library' | 'reader' = 'library'
    ) => {
      const targetDoc = documents.find((d) => d.id === docId);
      if (!targetDoc) return;

      if (mode === 'reader' && typeof document !== 'undefined') {
        try {
          if (!document.fullscreenElement) {
            document.documentElement.requestFullscreen?.().catch(() => {});
            const orientation = screen.orientation as ScreenOrientation & {
              lock?: (type: string) => Promise<void>;
            };
            orientation?.lock?.('landscape').catch(() => {});
          }
        } catch {
          // Ignore if fullscreen is blocked
        }
      } else if (mode === 'edit' && typeof document !== 'undefined') {
        try {
          if (document.fullscreenElement) {
            document.exitFullscreen?.().catch(() => {});
          }
          const orientation = screen.orientation as ScreenOrientation & {
            unlock?: () => void;
          };
          orientation?.unlock?.();
        } catch {
          // ignore
        }
      }

      try {
        let source: Blob | null = null;
        if (folderMode === 'readwrite') {
          const fileHandle = fileHandlesRef.current[targetDoc.name];
          if (fileHandle) {
            source = await fileHandle.getFile();
          }
        } else if (folderMode === 'readonly-fallback') {
          source = fallbackFilesRef.current[targetDoc.name] ?? null;
        }

        if (!source) {
          setErrorMessage(`Could not find "${targetDoc.name}" in the connected folder. Try Refresh.`);
          return;
        }

        setEditReturnView(returnTo);
        setActiveMode(mode);
        setActiveSource(source);
        setActiveDocId(docId);

        // Lazily compute & store contentHash after initial page render settles
        if (folderMode === 'readwrite' && !targetDoc.contentHash && dirHandleRef.current) {
          const currentHandle = dirHandleRef.current;
          window.setTimeout(() => {
            if (dirHandleRef.current !== currentHandle) return;
            void computeBlobFingerprint(source)
              .then((hash) => {
                if (!hash || dirHandleRef.current !== currentHandle) return;
                const nextDocs = documentsRef.current.map((d) =>
                  d.id === docId && !d.contentHash ? { ...d, contentHash: hash } : d
                );
                commitDocuments(nextDocs);
                writeFolderMetadata(currentHandle, nextDocs, metadataRef.current)
                  .then((nextMeta) => {
                    metadataRef.current = nextMeta;
                  })
                  .catch(() => {});
              })
              .catch(() => {});
          }, 1500);
        }
      } catch (err) {
        console.error('Failed to read PDF from folder:', err);
        setErrorMessage(`Could not read "${targetDoc.name}" from the folder.`);
      }
    },
    [documents, folderMode, commitDocuments]
  );

  const handleApplyPageEdits = useCallback(
    async (
      nextPageEdits: VirtualPageSpec[] | undefined,
      updatedDoc: PdfDocumentRecord
    ) => {
      const prevDoc = documentsRef.current.find((d) => d.id === updatedDoc.id);
      const removedImageAssets = (prevDoc?.pageEdits ?? [])
        .filter((slot) => slot.kind === 'image')
        .map((slot) => slot.assetFileName);

      const nextRecord: PdfDocumentRecord = {
        ...updatedDoc,
        pageEdits: nextPageEdits && nextPageEdits.length > 0 ? nextPageEdits : undefined,
      };
      const nextDocs = documentsRef.current.map((d) =>
        d.id === nextRecord.id ? nextRecord : d
      );
      commitDocuments(nextDocs);

      if (folderMode === 'readwrite' && dirHandleRef.current) {
        metadataRef.current = await writeFolderMetadata(
          dirHandleRef.current,
          nextDocs,
          metadataRef.current
        );
      }
      if (removedImageAssets.length > 0) {
        cleanupUnreferencedAssets(removedImageAssets, nextDocs);
      }
    },
    [folderMode, commitDocuments]
  );

  const handleImportFiles = async (
    fileList: FileList | File[],
    targetSubfolderPath = ''
  ) => {
    const files = Array.from(fileList);
    if (files.length === 0) return;

    const handle = dirHandleRef.current;
    if (folderMode !== 'readwrite' || !handle) {
      setErrorMessage('Connect a writable folder first to add PDFs into it.');
      return;
    }

    setIsBusy(true);
    setErrorMessage(null);

    try {
      let lastAddedPath: string | null = null;
      for (const file of files) {
        const isPdfMime = file.type === 'application/pdf';
        const isPdfExt = file.name.toLowerCase().endsWith('.pdf');
        if (!isPdfMime && !isPdfExt) {
          setErrorMessage(`"${file.name}" is not a PDF file.`);
          continue;
        }
        const hasHeader = await validatePdfHeader(file);
        if (!hasHeader) {
          setErrorMessage(`"${file.name}" does not appear to be a valid PDF document.`);
          continue;
        }

        const written = await writePdfFileToFolder(
          handle,
          file,
          targetSubfolderPath,
          dirHandlesByPathRef.current
        );
        lastAddedPath = written.relativePath;
      }

      const scan = await scanFolderHandle(handle);
      fileHandlesRef.current = scan.fileHandlesByName;
      dirHandlesByPathRef.current = scan.dirHandlesByPath;
      metadataRef.current = await writeFolderMetadata(handle, scan.documents, scan.metadata);
      commitDocuments(scan.documents);
      setSubfolders(scan.subfolders);

      if (files.length === 1 && lastAddedPath) {
        const addedDoc = scan.documents.find((d) => d.name === lastAddedPath);
        if (addedDoc) {
          const fileHandle = fileHandlesRef.current[addedDoc.name];
          if (fileHandle) {
            const fileBlob = await fileHandle.getFile();
            setActiveMode('reader');
            setActiveSource(fileBlob);
            setActiveDocId(addedDoc.id);
          }
        }
      }
    } catch (err) {
      console.error('Failed adding PDF to folder:', err);
      setErrorMessage('Could not write the PDF into the folder.');
    } finally {
      setIsBusy(false);
    }
  };

  const handleCreateSampleInFolder = async () => {
    const handle = dirHandleRef.current;
    if (folderMode !== 'readwrite' || !handle) return;
    setIsBusy(true);
    setErrorMessage(null);
    try {
      const sampleBytes = createSamplePdfBytes();
      const sampleFile = new File(
        [sampleBytes.slice().buffer],
        'Active Recall & Visual Focus.pdf',
        { type: 'application/pdf' }
      );
      await writePdfFileToFolder(handle, sampleFile);
      await applyScannedHandle(handle);
    } catch (err) {
      console.error('Failed creating sample PDF in folder:', err);
      setErrorMessage('Could not create sample PDF in folder.');
    } finally {
      setIsBusy(false);
    }
  };

  const handleDeleteDocument = async (docId: string) => {
    const targetDoc = documents.find((d) => d.id === docId);
    const handle = dirHandleRef.current;
    if (!targetDoc || !handle || folderMode !== 'readwrite') return;

    setIsBusy(true);
    setErrorMessage(null);
    try {
      const candidateAssets = [
        ...getDocumentImagePins(targetDoc).map((p) => p.assetFileName),
        ...(targetDoc.pageEdits ?? [])
          .filter((slot) => slot.kind === 'image')
          .map((slot) => slot.assetFileName),
        ...targetDoc.variants.flatMap((v) =>
          (v.imagePins ?? []).map((p) => p.assetFileName)
        ),
      ];
      const remaining = documents.filter((d) => d.id !== docId);
      metadataRef.current = await deletePdfFromFolder(
        handle,
        targetDoc.name,
        remaining,
        metadataRef.current,
        dirHandlesByPathRef.current
      );
      delete fileHandlesRef.current[targetDoc.name];
      commitDocuments(remaining);
      cleanupUnreferencedAssets(candidateAssets, remaining);
      if (activeDocId === docId) {
        setActiveDocId(null);
        setActiveSource(null);
      }
    } catch (err) {
      console.error('Failed deleting PDF from folder:', err);
      setErrorMessage(`Could not delete "${targetDoc.name}" from the folder.`);
    } finally {
      setIsBusy(false);
    }
  };

  const handleSaveImageAsset = useCallback(
    async (
      file: File
    ): Promise<{ assetFileName: string; originalName: string; mimeType: string }> => {
      const extFromName = file.name.split('.').pop()?.toLowerCase().replace(/[^a-z0-9]/g, '');
      const extFromMime = file.type.split('/')[1]?.toLowerCase().replace(/[^a-z0-9]/g, '');
      const ext = extFromName || extFromMime || 'png';
      const assetFileName = `${createId('asset')}.${ext}`;

      if (folderMode === 'readwrite' && dirHandleRef.current) {
        await writeImageAssetToFolder(dirHandleRef.current, assetFileName, file);
      } else {
        fallbackAssetsRef.current.set(assetFileName, file);
      }

      const objectUrl = URL.createObjectURL(file);
      assetUrlCacheRef.current.set(assetFileName, objectUrl);

      return {
        assetFileName,
        originalName: file.name,
        mimeType: file.type || 'image/png',
      };
    },
    [folderMode]
  );

  const handleLoadImageAssetUrl = useCallback(
    async (assetFileName: string): Promise<string | null> => {
      const cached = assetUrlCacheRef.current.get(assetFileName);
      if (cached) return cached;

      let blob: Blob | null = null;
      if (folderMode === 'readwrite' && dirHandleRef.current) {
        blob = await readImageAssetFromFolder(dirHandleRef.current, assetFileName);
      } else {
        blob = fallbackAssetsRef.current.get(assetFileName) ?? null;
      }

      if (!blob) return null;
      const objectUrl = URL.createObjectURL(blob);
      assetUrlCacheRef.current.set(assetFileName, objectUrl);
      return objectUrl;
    },
    [folderMode]
  );

  const cleanupUnreferencedAssets = useCallback(
    (candidateAssetNames: string[], nextDocs: PdfDocumentRecord[]) => {
      const handle = dirHandleRef.current;
      for (const assetName of candidateAssetNames) {
        if (!assetName) continue;
        if (!isAssetReferencedInDocuments(nextDocs, assetName)) {
          const cachedUrl = assetUrlCacheRef.current.get(assetName);
          if (cachedUrl) {
            URL.revokeObjectURL(cachedUrl);
            assetUrlCacheRef.current.delete(assetName);
          }
          fallbackAssetsRef.current.delete(assetName);
          if (handle && folderMode === 'readwrite') {
            deleteImageAssetFromFolder(handle, assetName).catch(() => {});
          }
        }
      }
    },
    [folderMode]
  );

  const activeDoc = documents.find((d) => d.id === activeDocId) ?? null;

  const handleUndoHighlight = (): boolean => {
    if (!activeDoc) return false;
    const safeIdx = Math.min(
      Math.max(0, activeDoc.activeVariantIndex),
      Math.max(0, activeDoc.variants.length - 1)
    );
    const activeVar = activeDoc.variants[safeIdx];
    if (!activeVar || activeVar.isBase || activeVar.highlights.length === 0) {
      return false;
    }

    updateActiveDocument((doc) => {
      const idx = Math.min(
        Math.max(0, doc.activeVariantIndex),
        Math.max(0, doc.variants.length - 1)
      );
      return {
        ...doc,
        variants: doc.variants.map((v, i) =>
          i === idx ? undoLastHighlight(v).variant : v
        ),
      };
    });
    return true;
  };

  if (isLoading) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center">
        <p className="text-sm font-medium text-slate-500">Checking linked folder...</p>
      </div>
    );
  }

  if (activeDoc && activeSource && activeMode === 'edit') {
    return (
      <>
        <OfflineIndicator />
        <PdfEditMode
          documentRecord={activeDoc}
          pdfSource={activeSource}
          returnTargetLabel={editReturnView === 'reader' ? 'Reader' : 'Library'}
          onBack={() => {
            if (editReturnView === 'reader') {
              setActiveMode('reader');
            } else {
              setActiveDocId(null);
              setActiveSource(null);
            }
          }}
          onSaveImageAsset={handleSaveImageAsset}
          onLoadImageAssetUrl={handleLoadImageAssetUrl}
          onApplyPageEdits={handleApplyPageEdits}
        />
      </>
    );
  }

  if (activeDoc && activeSource) {
    return (
      <>
        <OfflineIndicator />
        <LandscapeReader
        documentRecord={activeDoc}
        pdfSource={activeSource}
        onExit={() => {
          setActiveDocId(null);
          setActiveSource(null);
        }}
        onEditPages={() => {
          setEditReturnView('reader');
          setActiveMode('edit');
        }}
        onPagesResolved={(numPages) => {
          updateActiveDocument((doc) =>
            doc.pageCount === numPages ? doc : { ...doc, pageCount: numPages }
          );
        }}
        onToggleGreyscale={(greyscale) =>
          updateActiveDocument((doc) => ({ ...doc, greyscale }))
        }
        onChangeOpacity={(opacity) =>
          updateActiveDocument((doc) => ({ ...doc, opacity: clampOpacity(opacity) }))
        }
        onChangeHighlightColor={(highlightColor) =>
          updateActiveDocument((doc) => ({ ...doc, highlightColor }))
        }
        onChangeHighlightWidth={(highlightWidth) =>
          updateActiveDocument((doc) => ({
            ...doc,
            highlightWidth: clampHighlightWidth(highlightWidth),
          }))
        }
        onToggleSolidHighlight={(highlightSolid) =>
          updateActiveDocument((doc) => ({ ...doc, highlightSolid }))
        }
        onSelectVariant={(index) =>
          updateActiveDocument((doc) => ({
            ...doc,
            activeVariantIndex: Math.min(
              Math.max(0, index),
              Math.max(0, doc.variants.length - 1)
            ),
          }))
        }
        onCreateVariant={() =>
          updateActiveDocument((doc) => {
            const nextVar = createNewVariant(doc.variants);
            const variants = [...doc.variants, nextVar];
            return {
              ...doc,
              variants,
              activeVariantIndex: variants.length - 1,
            };
          })
        }
        onDuplicateVariant={() =>
          updateActiveDocument((doc) => {
            const safeIdx = Math.min(
              Math.max(0, doc.activeVariantIndex),
              doc.variants.length - 1
            );
            const source = doc.variants[safeIdx];
            if (!source) return doc;
            const copy = duplicateVariant(source, doc.variants);
            const variants = [...doc.variants, copy];
            return {
              ...doc,
              variants,
              activeVariantIndex: variants.length - 1,
            };
          })
        }
        onRenameVariant={(index, name) =>
          updateActiveDocument((doc) => ({
            ...doc,
            variants: renameVariantAt(doc.variants, index, name),
          }))
        }
        onDeleteVariant={(index) => {
          const targetVar = activeDoc.variants[index];
          const candidateAssets = (targetVar?.imagePins ?? []).map((p) => p.assetFileName);
          const nextDocs = documentsRef.current.map((doc) => {
            if (doc.id !== activeDocId) return doc;
            const { variants, activeVariantIndex } = deleteVariantAt(
              doc.variants,
              index,
              doc.activeVariantIndex
            );
            return { ...doc, variants, activeVariantIndex };
          });
          commitDocuments(nextDocs);
          persistMetadataToFolder(nextDocs);
          cleanupUnreferencedAssets(candidateAssets, nextDocs);
        }}
        onAddHighlight={(hl: HighlightRect) =>
          updateActiveDocument((doc) => {
            const safeIdx = Math.min(
              Math.max(0, doc.activeVariantIndex),
              Math.max(0, doc.variants.length - 1)
            );
            return {
              ...doc,
              variants: doc.variants.map((v, idx) =>
                idx === safeIdx ? addHighlightToVariant(v, hl) : v
              ),
            };
          })
        }
        onUpdateHighlightStars={(hlId: string, stars: number) =>
          updateActiveDocument((doc) => {
            const safeIdx = Math.min(
              Math.max(0, doc.activeVariantIndex),
              Math.max(0, doc.variants.length - 1)
            );
            return {
              ...doc,
              variants: doc.variants.map((v, idx) =>
                idx === safeIdx ? updateHighlightStarsInVariant(v, hlId, stars) : v
              ),
            };
          })
        }
        onRemoveHighlight={(hlId: string) =>
          updateActiveDocument((doc) => {
            const safeIdx = Math.min(
              Math.max(0, doc.activeVariantIndex),
              Math.max(0, doc.variants.length - 1)
            );
            return {
              ...doc,
              variants: doc.variants.map((v, idx) =>
                idx === safeIdx ? removeHighlightFromVariant(v, hlId) : v
              ),
            };
          })
        }
        onUndoHighlight={handleUndoHighlight}
        onSaveImageAsset={handleSaveImageAsset}
        onLoadImageAssetUrl={handleLoadImageAssetUrl}
        onAddImagePin={(pin: ImagePin) =>
          updateActiveDocument((doc) => addUniversalImagePinToDocument(doc, pin))
        }
        onRemoveImagePin={(pinId: string) => {
          const removedPin = getDocumentImagePins(activeDoc).find((p) => p.id === pinId);
          const nextDocs = documentsRef.current.map((doc) =>
            doc.id === activeDocId ? removeUniversalImagePinFromDocument(doc, pinId) : doc
          );
          commitDocuments(nextDocs);
          persistMetadataToFolder(nextDocs);
          if (removedPin) {
            cleanupUnreferencedAssets([removedPin.assetFileName], nextDocs);
          }
        }}
      />
      </>
    );
  }

  return (
    <>
      <OfflineIndicator />
      <LibraryView
        folderMode={folderMode}
        folderName={folderName}
        documents={documents}
        subfolders={subfolders}
        currentFolderPath={currentFolderPath}
        onNavigateFolder={setCurrentFolderPath}
        isBusy={isBusy}
        errorMessage={errorMessage}
        onChooseFolder={handleChooseFolder}
        onReconnectFolder={handleReconnectFolder}
        onRefreshFolder={handleRefreshFolder}
        onFallbackFolderSelected={handleFallbackFolderSelected}
        onImportFiles={handleImportFiles}
        onCreateSampleInFolder={handleCreateSampleInFolder}
        onExportFallbackMetadata={handleExportFallbackMetadata}
        onOpenDocument={(id) => openDocumentById(id, 'reader', 'library')}
        onEditDocument={(id) => openDocumentById(id, 'edit', 'library')}
        onDeleteDocument={handleDeleteDocument}
        onClearError={() => setErrorMessage(null)}
      />
    </>
  );
}
