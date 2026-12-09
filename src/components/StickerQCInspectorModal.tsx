'use client';

import React, { useState, useEffect, useCallback, useRef } from 'react';
import JSZip from 'jszip';
import {
  processStickerPNGWithQC,
  analyzePngDataUrlForSilhouette,
  dataUrlToBytes,
  StickerQCReport,
  TransparentPNGOptions,
} from '@/lib/image-processor';
import { generateA4StickerSheetsPair } from '@/lib/sticker-sheet-builder';

export interface QCStickerItem {
  id: string;
  index: number;
  design: any;
  rawUrl: string;
  title: string;
  fileName: string;
  status: 'pending' | 'processing' | 'done' | 'error';
  errorMsg?: string;
  excluded?: boolean;
  visuallyChecked?: boolean;
  // Verified final output bytes & dataUrl (exact bytes that will go into the ZIP!)
  finalDataUrl?: string;
  finalBytes?: Uint8Array;
  qc?: StickerQCReport;
  // Optional per-item override
  customTolerance?: number;
  customBorderRatio?: number;
}

export interface QCSheetPreview {
  name: string;
  dataUrl: string;
  bytes: Uint8Array;
  qc?: StickerQCReport;
  isWhite?: boolean;
}

export interface StickerQCInspectorModalProps {
  isOpen: boolean;
  onClose: () => void;
  packDesigns: any[]; // [cover?, ...stickers]
  sessionName: string;
  themeName: string;
  subType?: string;
  splitForEtsy?: boolean;
  isCoverFn: (d: any) => boolean;
  onEditDesign?: (design: any) => void; // Jump to editor if artwork itself has AI artifact (e.g. spots on face)
  onExportCompleted?: (summary: { partCount: number; parts: { name: string; mb: string }[] }) => void;
}

type BorderPreset = 'standard' | 'thick' | 'thin' | 'none';
type BgStrength = 'standard' | 'strong' | 'aggressive';
type ViewMode = 'cutline' | 'dark' | 'compare';

const BORDER_PRESETS: Record<BorderPreset, { label: string; desc: string; addDieCutBorder: boolean; ratio: number; bridge: number }> = {
  standard: {
    label: '표준 다이컷 (권장)',
    desc: '실루엣/크리컷 최적 단일 흰 테두리',
    addDieCutBorder: true,
    ratio: 0.026,
    bridge: 0.036,
  },
  thick: {
    label: '굵은 다이컷 (글자강화)',
    desc: '글자-캐릭터 간격이 넓을 때 1개로 강력 결합',
    addDieCutBorder: true,
    ratio: 0.034,
    bridge: 0.052,
  },
  thin: {
    label: '얇은 다이컷',
    desc: '슬림한 흰색 테두리',
    addDieCutBorder: true,
    ratio: 0.018,
    bridge: 0.028,
  },
  none: {
    label: '보더 없음 (순수 투명)',
    desc: '굿노트/클립아트용 순수 누끼 (글자 분리 가능)',
    addDieCutBorder: false,
    ratio: 0,
    bridge: 0,
  },
};

const BG_STRENGTHS: Record<BgStrength, { label: string; tolerance: number; defringe: number }> = {
  standard: { label: '표준 (28)', tolerance: 28, defringe: 4 },
  strong: { label: '강하게 (40 · 노이즈심함)', tolerance: 40, defringe: 5 },
  aggressive: { label: '매우강함 (52 · 얼룩제거)', tolerance: 52, defringe: 6 },
};

export default function StickerQCInspectorModal({
  isOpen,
  onClose,
  packDesigns,
  sessionName,
  themeName,
  subType,
  splitForEtsy = true,
  isCoverFn,
  onEditDesign,
  onExportCompleted,
}: StickerQCInspectorModalProps) {
  const [items, setItems] = useState<QCStickerItem[]>([]);
  const [coverDesign, setCoverDesign] = useState<any>(null);
  const [isAuditing, setIsAuditing] = useState(false);
  const [auditProgress, setAuditProgress] = useState({ current: 0, total: 0 });

  const [borderPreset, setBorderPreset] = useState<BorderPreset>('standard');
  const [bgStrength, setBgStrength] = useState<BgStrength>('standard');
  const [targetRes, setTargetRes] = useState<number>(2000);
  const [viewMode, setViewMode] = useState<ViewMode>('cutline');
  const [filterMode, setFilterMode] = useState<'all' | 'issues'>('all');

  // Zoomed single-item inspector lightbox
  const [zoomItemId, setZoomItemId] = useState<string | null>(null);
  const [zoomView, setZoomView] = useState<'cutline' | 'dark' | 'white' | 'original'>('cutline');

  // A4 sheets preview inside QC modal
  const [a4Sheets, setA4Sheets] = useState<QCSheetPreview[]>([]);
  const [isBuildingA4, setIsBuildingA4] = useState(false);
  const [activeSection, setActiveSection] = useState<'stickers' | 'sheets'>('stickers');

  // Mandatory human verification checkbox before ZIP download
  const [humanVerified, setHumanVerified] = useState(false);
  const [isPackagingZip, setIsPackagingZip] = useState(false);
  const [zipProgressMsg, setZipProgressMsg] = useState('');
  const [lastZipReport, setLastZipReport] = useState<{ name: string; mb: number; ok: boolean }[] | null>(null);

  const runTokenRef = useRef(0);

  const buildOptions = useCallback(
    (overrideTol?: number, overrideBorderRatio?: number): TransparentPNGOptions => {
      const bp = BORDER_PRESETS[borderPreset];
      const bg = BG_STRENGTHS[bgStrength];
      return {
        targetWidth: targetRes,
        targetHeight: targetRes,
        tolerance: overrideTol ?? bg.tolerance,
        defringePasses: bg.defringe,
        isSticker: true,
        addDieCutBorder: overrideBorderRatio !== undefined ? overrideBorderRatio > 0 : bp.addDieCutBorder,
        dieCutBorderRatio: overrideBorderRatio ?? bp.ratio,
        bridgeGapRatio: bp.bridge,
        hardCutEdge: true,
        sharpen: true,
        dpi: 300,
        generateQcPreview: true,
      };
    },
    [borderPreset, bgStrength, targetRes]
  );

  // Initialize & run full batch audit whenever modal opens
  const runFullAudit = useCallback(
    async (sourceDesigns: any[], presetOverride?: BorderPreset, bgOverride?: BgStrength, resOverride?: number) => {
      const token = ++runTokenRef.current;
      setHumanVerified(false);
      setLastZipReport(null);
      setA4Sheets([]);

      // Strictly filter out POD apparel/mockups just like downloadBatchSession
      const valid = (sourceDesigns || []).filter((d) => {
        if (!d) return false;
        if (d.design_type === 'pod' || d.is_mockup === true) return false;
        if (d.design_type !== 'sticker' && !d.stickerPresetId) {
          const titleOnly = `${d.title || ''} ${d.topic || ''}`.toLowerCase();
          if (
            titleOnly.includes('t-shirt') ||
            titleOnly.includes('tshirt') ||
            titleOnly.includes('티셔츠') ||
            titleOnly.includes('mockup') ||
            titleOnly.includes('목업')
          ) {
            return false;
          }
        }
        return true;
      });

      const cover = valid.find((d) => isCoverFn(d)) || null;
      const stickersOnly = valid.filter((d) => !isCoverFn(d));
      setCoverDesign(cover);

      const initialItems: QCStickerItem[] = stickersOnly.map((d, idx) => {
        const versionTs = d.updated_at ? new Date(d.updated_at).getTime() : (d.created_at ? new Date(d.created_at).getTime() : '');
        const rawUrl =
          d.transparent_png_url ||
          (typeof d.image_url === 'string' && d.image_url.startsWith('data:image/')
            ? d.image_url
            : d.id
            ? `/api/designs/image?id=${d.id}${versionTs ? `&v=${versionTs}` : ''}`
            : d.image_url || d.url || '');
        const cleanTitle = d.title || d.topic || d.name || `Sticker #${idx + 1}`;
        return {
          id: d.id || `sticker-${idx}`,
          index: idx + 1,
          design: d,
          rawUrl,
          title: cleanTitle,
          fileName: `${String(idx + 1).padStart(2, '0')}_${themeName}_Sticker_300DPI.png`,
          status: 'pending',
          excluded: false,
          visuallyChecked: false,
        };
      });

      setItems(initialItems);
      setAuditProgress({ current: 0, total: initialItems.length });
      setIsAuditing(true);

      const bp = BORDER_PRESETS[presetOverride ?? borderPreset];
      const bg = BG_STRENGTHS[bgOverride ?? bgStrength];
      const res = resOverride ?? targetRes;

      const opts: TransparentPNGOptions = {
        targetWidth: res,
        targetHeight: res,
        tolerance: bg.tolerance,
        defringePasses: bg.defringe,
        isSticker: true,
        addDieCutBorder: bp.addDieCutBorder,
        dieCutBorderRatio: bp.ratio,
        bridgeGapRatio: bp.bridge,
        hardCutEdge: true,
        sharpen: true,
        dpi: 300,
        generateQcPreview: true,
      };

      for (let i = 0; i < initialItems.length; i++) {
        if (runTokenRef.current !== token) return; // Aborted by newer run or modal close

        const item = initialItems[i];
        setItems((prev) =>
          prev.map((it) => (it.id === item.id ? { ...it, status: 'processing' } : it))
        );

        // Yield to UI thread so progress updates smoothly
        await new Promise((r) => setTimeout(r, 12));
        if (runTokenRef.current !== token) return;

        try {
          if (!item.rawUrl) throw new Error('이미지 URL 없음');
          const result = await processStickerPNGWithQC(item.rawUrl, opts);
          if (runTokenRef.current !== token) return;

          setItems((prev) =>
            prev.map((it) =>
              it.id === item.id
                ? {
                    ...it,
                    status: 'done',
                    finalDataUrl: result.dataUrl,
                    finalBytes: result.bytes,
                    qc: result.qc,
                  }
                : it
            )
          );
        } catch (err: any) {
          if (runTokenRef.current !== token) return;
          setItems((prev) =>
            prev.map((it) =>
              it.id === item.id
                ? {
                    ...it,
                    status: 'error',
                    errorMsg: err?.message || '이미지 처리 오류',
                  }
                : it
            )
          );
        }

        setAuditProgress({ current: i + 1, total: initialItems.length });
      }

      if (runTokenRef.current === token) {
        setIsAuditing(false);
      }
    },
    [borderPreset, bgStrength, targetRes, themeName, isCoverFn]
  );

  useEffect(() => {
    if (isOpen && packDesigns && packDesigns.length > 0) {
      runFullAudit(packDesigns);
    } else if (!isOpen) {
      runTokenRef.current++;
      setIsAuditing(false);
      setZoomItemId(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, packDesigns]);

  // Reprocess a single sticker with custom settings (e.g. stronger noise removal or thicker border)
  const reprocessSingleItem = async (
    itemId: string,
    override: { tolerance?: number; borderRatio?: number }
  ) => {
    const target = items.find((i) => i.id === itemId);
    if (!target || !target.rawUrl) return;

    setHumanVerified(false);
    setItems((prev) =>
      prev.map((it) => (it.id === itemId ? { ...it, status: 'processing' } : it))
    );

    try {
      const opts = buildOptions(override.tolerance, override.borderRatio);
      const result = await processStickerPNGWithQC(target.rawUrl, opts);
      setItems((prev) =>
        prev.map((it) =>
          it.id === itemId
            ? {
                ...it,
                status: 'done',
                finalDataUrl: result.dataUrl,
                finalBytes: result.bytes,
                qc: result.qc,
                customTolerance: override.tolerance ?? it.customTolerance,
                customBorderRatio: override.borderRatio ?? it.customBorderRatio,
              }
            : it
        )
      );
    } catch (err: any) {
      setItems((prev) =>
        prev.map((it) =>
          it.id === itemId ? { ...it, status: 'error', errorMsg: err?.message || '재처리 실패' } : it
        )
      );
    }
  };

  // Build & audit A4 Printable Sheets (Transparent Cricut/Silhouette + White Home Printer)
  const buildAndAuditA4Sheets = async (): Promise<QCSheetPreview[]> => {
    const activeItems = items.filter((it) => !it.excluded && it.status === 'done' && it.finalDataUrl);
    if (activeItems.length === 0) return [];

    setIsBuildingA4(true);
    try {
      const processedStickers = activeItems.map((it) => ({
        ...it.design,
        processedTransparentDataUrl: it.finalDataUrl,
      }));

      const rawBundleTitle =
        activeItems[0]?.design?.title ||
        activeItems[0]?.design?.topic ||
        sessionName ||
        '';

      const { transparentPages, whitePages } = await generateA4StickerSheetsPair(processedStickers, {
        pageSize: 20,
        title: rawBundleTitle,
        subType: subType || activeItems[0]?.design?.sticker_sub || '',
      });

      const built: QCSheetPreview[] = [];
      for (let p = 0; p < transparentPages.length; p++) {
        const suffix = transparentPages.length > 1 ? `_Sheet${p + 1}` : '';
        const dataUrl = transparentPages[p];
        const bytes = dataUrlToBytes(dataUrl);
        const qc = await analyzePngDataUrlForSilhouette(dataUrl, {
          hasDieCutBorder: borderPreset !== 'none',
          has300Dpi: true,
          previewSize: 600,
        });
        built.push({
          name: `00_A4_Printable${suffix}_Transparent_For_Cricut.png`,
          dataUrl,
          bytes,
          qc,
          isWhite: false,
        });
      }

      for (let p = 0; p < whitePages.length; p++) {
        const suffix = whitePages.length > 1 ? `_Sheet${p + 1}` : '';
        const dataUrl = whitePages[p];
        const bytes = dataUrlToBytes(dataUrl);
        built.push({
          name: `00_A4_Printable${suffix}_White_For_Home_Printers_300DPI.jpg`,
          dataUrl,
          bytes,
          isWhite: true,
        });
      }

      setA4Sheets(built);
      return built;
    } finally {
      setIsBuildingA4(false);
    }
  };

  // Download single verified PNG to test directly in Silhouette Studio / Cricut!
  const downloadSingleVerifiedPNG = (item: QCStickerItem) => {
    if (!item.finalBytes) return;
    const blob = new Blob([new Uint8Array(item.finalBytes)], { type: 'image/png' });
    const url = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = item.fileName;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      a.remove();
      window.URL.revokeObjectURL(url);
    }, 30000);
  };

  // Final Verified ZIP Packaging & Etsy <= 20MB / <= 5 Files Strict Compliance Download
  const handleDownloadVerifiedZip = async () => {
    if (!humanVerified) {
      alert('먼저 전수검사 결과를 확인하시고 하단의 확인 체크박스를 체크해 주세요.');
      return;
    }

    const activeItems = items.filter((it) => !it.excluded && it.status === 'done' && it.finalBytes);
    if (activeItems.length === 0) {
      alert('압축할 통과된 스티커 PNG가 없습니다.');
      return;
    }

    setIsPackagingZip(true);
    setZipProgressMsg('마스터 표지 및 A4 인쇄용 시트 준비 중...');

    try {
      // 1. Prepare Cover JPG (3000x3000 solid white #FFFFFF JPEG 0.94 ~1.2MB)
      let coverFile: { fileName: string; bytes: Uint8Array } | null = null;
      if (coverDesign) {
        try {
          const coverVer = coverDesign.updated_at ? new Date(coverDesign.updated_at).getTime() : (coverDesign.created_at ? new Date(coverDesign.created_at).getTime() : '');
          const coverUrl =
            typeof coverDesign.image_url === 'string' && coverDesign.image_url.startsWith('data:image/')
              ? coverDesign.image_url
              : coverDesign.id
              ? `/api/designs/image?id=${coverDesign.id}${coverVer ? `&v=${coverVer}` : ''}&_t=${Date.now()}`
              : coverDesign.image_url || coverDesign.url;
          if (coverUrl) {
            const loadedImg = await new Promise<HTMLImageElement>((resolve, reject) => {
              const im = new Image();
              im.crossOrigin = 'anonymous';
              im.onload = () => resolve(im);
              im.onerror = () => {
                const fb = new Image();
                fb.onload = () => resolve(fb);
                fb.onerror = (e) => reject(e);
                fb.src = coverUrl;
              };
              im.src = coverUrl;
            });

            const cCanvas = document.createElement('canvas');
            const cw = Math.max(loadedImg.naturalWidth || 3000, 3000);
            const ch = Math.max(loadedImg.naturalHeight || 3000, 3000);
            cCanvas.width = cw;
            cCanvas.height = ch;
            const cctx = cCanvas.getContext('2d');
            if (cctx) {
              cctx.fillStyle = '#FFFFFF';
              cctx.fillRect(0, 0, cw, ch);
              cctx.drawImage(loadedImg, 0, 0, cw, ch);
            }
            const coverDataUrl = cCanvas.toDataURL('image/jpeg', 0.94);
            cCanvas.width = 0;
            cCanvas.height = 0;
            coverFile = {
              fileName: `00_Master_Cover_${themeName}_300DPI.jpg`,
              bytes: dataUrlToBytes(coverDataUrl),
            };
          }
        } catch (coverErr) {
          console.warn('Cover packaging failed, continuing with stickers:', coverErr);
        }
      }

      // 2. Ensure A4 Printable Sheets are built using the exact verified PNGs
      let sheets = a4Sheets;
      if (sheets.length === 0) {
        setZipProgressMsg('검수 완료된 PNG로 A4 투명/화이트 인쇄 시트 생성 중...');
        sheets = await buildAndAuditA4Sheets();
      }
      const printableFiles = sheets.map((s) => ({ fileName: s.name, bytes: s.bytes }));

      // 3. Gather verified sticker files (exact bytes audited on screen!)
      const stickerFiles = activeItems.map((it, idx) => ({
        fileName: `${String(idx + 1).padStart(2, '0')}_${themeName}_Sticker_300DPI.png`,
        bytes: it.finalBytes!,
      }));

      const cleanSessionName = `${themeName}_Sticker_Bundle`;

      const triggerDownload = (blob: Blob, filename: string) => {
        const url = window.URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        setTimeout(() => {
          a.remove();
          window.URL.revokeObjectURL(url);
        }, 60000);
      };

      const zipReport: { name: string; mb: number; ok: boolean }[] = [];

      if (splitForEtsy && stickerFiles.length > 10) {
        const parts: { name: string; folderName: string; files: { fileName: string; bytes: Uint8Array }[] }[] = [];

        if (stickerFiles.length > 20) {
          // 40-pack: Exactly 5 files (Etsy MAX 5 files compliance!)
          const p1 = [...(coverFile ? [coverFile] : []), ...stickerFiles.slice(0, 10)];
          parts.push({ name: `01_${themeName}_Part1_Stickers_01-10_300DPI.zip`, folderName: `${cleanSessionName}_Part1`, files: p1 });
          parts.push({ name: `02_${themeName}_Part2_Stickers_11-20_300DPI.zip`, folderName: `${cleanSessionName}_Part2`, files: stickerFiles.slice(10, 20) });
          parts.push({ name: `03_${themeName}_Part3_Stickers_21-30_300DPI.zip`, folderName: `${cleanSessionName}_Part3`, files: stickerFiles.slice(20, 30) });
          parts.push({ name: `04_${themeName}_Part4_Stickers_31-40_300DPI.zip`, folderName: `${cleanSessionName}_Part4`, files: stickerFiles.slice(30, 40) });
          parts.push({ name: `05_${themeName}_Part5_Printable_A4_Sheets_300DPI.zip`, folderName: `${cleanSessionName}_Printables`, files: printableFiles });
        } else {
          // 20-pack: Exactly 3 files (<= 5 files, each safely < 20MB)
          const p1 = [...(coverFile ? [coverFile] : []), ...stickerFiles.slice(0, 10)];
          parts.push({ name: `01_${themeName}_Part1_Stickers_01-10_300DPI.zip`, folderName: `${cleanSessionName}_Part1`, files: p1 });
          parts.push({ name: `02_${themeName}_Part2_Stickers_11-20_300DPI.zip`, folderName: `${cleanSessionName}_Part2`, files: stickerFiles.slice(10, 20) });
          parts.push({ name: `03_${themeName}_Part3_Printable_A4_Sheets_300DPI.zip`, folderName: `${cleanSessionName}_Printables`, files: printableFiles });
        }

        const packPartWithSizeLimit = async (
          partName: string,
          folderName: string,
          partFiles: { fileName: string; bytes: Uint8Array }[]
        ): Promise<{ blob: Blob; mb: number }> => {
          const partZip = new JSZip();
          const folder = partZip.folder(folderName);
          for (const f of partFiles) {
            folder?.file(f.fileName, f.bytes);
          }
          let blob = await partZip.generateAsync({
            type: 'blob',
            compression: 'DEFLATE',
            compressionOptions: { level: 9 },
          });
          let mb = Number((blob.size / (1024 * 1024)).toFixed(2));

          // Etsy strict 20.00MB guardrail: if a part ever exceeds 19.2MB, safely downscale PNGs in this part to 1650px (still 300 DPI!)
          if (mb > 19.2) {
            setZipProgressMsg(`${partName} 용량 ${mb}MB > 19.2MB 감지 → 20MB 이하 안전 최적화 중...`);
            const optZip = new JSZip();
            const optFolder = optZip.folder(folderName);
            for (const f of partFiles) {
              if (f.fileName.toLowerCase().endsWith('.png') && !f.fileName.includes('A4_Printable')) {
                const origBlob = new Blob([new Uint8Array(f.bytes)], { type: 'image/png' });
                const origUrl = URL.createObjectURL(origBlob);
                try {
                  const res = await processStickerPNGWithQC(origUrl, {
                    targetWidth: 1650,
                    targetHeight: 1650,
                    addDieCutBorder: false, // Already has die-cut border baked in!
                    defringePasses: 0,
                    hardCutEdge: true,
                    sharpen: false,
                    dpi: 300,
                    generateQcPreview: false,
                  });
                  optFolder?.file(f.fileName, res.bytes);
                } finally {
                  URL.revokeObjectURL(origUrl);
                }
              } else {
                optFolder?.file(f.fileName, f.bytes);
              }
            }
            blob = await optZip.generateAsync({
              type: 'blob',
              compression: 'DEFLATE',
              compressionOptions: { level: 9 },
            });
            mb = Number((blob.size / (1024 * 1024)).toFixed(2));
          }

          return { blob, mb };
        };

        for (let p = 0; p < parts.length; p++) {
          setZipProgressMsg(`[Etsy 분할 ${p + 1}/${parts.length}] ${parts[p].name} 압축 & 20MB 검증 중...`);
          await new Promise((r) => setTimeout(r, 25));

          const { blob, mb } = await packPartWithSizeLimit(
            parts[p].name,
            parts[p].folderName,
            parts[p].files
          );

          zipReport.push({ name: parts[p].name, mb, ok: mb < 20.0 });
          triggerDownload(blob, parts[p].name);

          if (p < parts.length - 1) {
            await new Promise((r) => setTimeout(r, 1400));
          }
        }
      } else {
        setZipProgressMsg('통합 ZIP 압축 & 용량 검증 중...');
        const singleZip = new JSZip();
        const folder = singleZip.folder(cleanSessionName);
        if (coverFile) folder?.file(coverFile.fileName, coverFile.bytes);
        for (const f of stickerFiles) folder?.file(f.fileName, f.bytes);
        for (const f of printableFiles) folder?.file(f.fileName, f.bytes);

        const blob = await singleZip.generateAsync({
          type: 'blob',
          compression: 'DEFLATE',
          compressionOptions: { level: 9 },
        });
        const mb = Number((blob.size / (1024 * 1024)).toFixed(2));
        const name = `${cleanSessionName}_300DPI.zip`;
        zipReport.push({ name, mb, ok: mb < 20.0 });
        triggerDownload(blob, name);
      }

      setLastZipReport(zipReport);
      onExportCompleted?.({
        partCount: zipReport.length,
        parts: zipReport.map((r) => ({ name: r.name, mb: `${r.mb} MB` })),
      });
    } catch (err: any) {
      console.error('Verified ZIP export failed:', err);
      alert(err?.message || 'ZIP 패키징 중 오류가 발생했습니다.');
    } finally {
      setIsPackagingZip(false);
      setZipProgressMsg('');
    }
  };

  if (!isOpen) return null;

  // Compute live audit stats
  const activeItems = items.filter((it) => !it.excluded);
  const doneItems = activeItems.filter((it) => it.status === 'done' && it.qc);
  const passCount = doneItems.filter((it) => it.qc?.status === 'pass').length;
  const warnCount = doneItems.filter((it) => it.qc?.status === 'warn').length;
  const failCount =
    doneItems.filter((it) => it.qc?.status === 'fail').length +
    activeItems.filter((it) => it.status === 'error').length;
  const totalSpeckles = doneItems.reduce((acc, it) => acc + (it.qc?.straySpeckleCount || 0), 0);
  const maxFuzzy = doneItems.reduce((acc, it) => Math.max(acc, it.qc?.fuzzyEdgeRatio || 0), 0);
  const totalPngMB = activeItems.reduce((acc, it) => acc + (it.finalBytes?.length || 0), 0) / (1024 * 1024);
  const visuallyCheckedCount = activeItems.filter((it) => it.visuallyChecked).length;
  const allVisuallyChecked = activeItems.length > 0 && visuallyCheckedCount === activeItems.length;

  const markItemChecked = (itemId: string, val?: boolean) => {
    setItems((prev) =>
      prev.map((it) =>
        it.id === itemId ? { ...it, visuallyChecked: val !== undefined ? val : !it.visuallyChecked } : it
      )
    );
  };

  const markAllChecked = () => {
    setItems((prev) => prev.map((it) => (it.status === 'done' ? { ...it, visuallyChecked: true } : it)));
  };

  // Preview planned Etsy ZIP part breakdown before packaging
  const plannedParts: { label: string; estMB: number }[] = [];
  if (splitForEtsy && activeItems.length > 10) {
    const chunkSize = 10;
    const stickerParts = activeItems.length > 20 ? 4 : 2;
    for (let p = 0; p < stickerParts; p++) {
      const slice = activeItems.slice(p * chunkSize, (p + 1) * chunkSize);
      const mb = slice.reduce((acc, it) => acc + (it.finalBytes?.length || 0), 0) / (1024 * 1024) + (p === 0 && coverDesign ? 1.2 : 0);
      plannedParts.push({
        label: `Part ${p + 1} (${p === 0 && coverDesign ? '표지+' : ''}${p * chunkSize + 1}~${p * chunkSize + slice.length})`,
        estMB: Number(mb.toFixed(1)),
      });
    }
    const sheetsMB = a4Sheets.length > 0 ? a4Sheets.reduce((a, s) => a + s.bytes.length, 0) / (1024 * 1024) : (activeItems.length > 20 ? 9.5 : 5.0);
    plannedParts.push({ label: `Part ${stickerParts + 1} (A4 시트)`, estMB: Number(sheetsMB.toFixed(1)) });
  } else if (activeItems.length > 0) {
    plannedParts.push({ label: `단일 ZIP (${activeItems.length}종+A4)`, estMB: Number((totalPngMB + 5.0).toFixed(1)) });
  }

  const displayedItems =
    filterMode === 'issues'
      ? items.filter((it) => it.status === 'error' || it.qc?.status === 'fail' || it.qc?.status === 'warn')
      : items;

  const zoomedItem = zoomItemId ? items.find((i) => i.id === zoomItemId) || null : null;

  return (
    <div
      className="fixed inset-0 bg-slate-950/90 backdrop-blur-sm flex items-center justify-center p-1.5 sm:p-4"
      style={{ zIndex: 120 }}
      onClick={(e) => {
        if (e.target === e.currentTarget && !isPackagingZip) onClose();
      }}
    >
      <div className="bg-slate-900 text-slate-100 border border-slate-700 rounded-2xl shadow-2xl w-full max-w-7xl h-[96vh] sm:h-[92vh] flex flex-col overflow-hidden">
        {/* ================= HEADER ================= */}
        <div className="px-3.5 sm:px-6 py-3 sm:py-4 bg-gradient-to-r from-slate-950 via-slate-900 to-indigo-950 border-b border-slate-700/80 flex items-center justify-between gap-2 shrink-0">
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="inline-flex items-center gap-1 bg-rose-600/20 text-rose-300 border border-rose-500/40 px-2 py-0.5 rounded-full text-[10px] sm:text-xs font-black tracking-wide">
                🛡️ ETSY 등록 전 필수 전수검사 게이트
              </span>
              <span className="text-[11px] text-slate-400 font-mono hidden sm:inline">
                Silhouette / Cricut Auto-Trace 300 DPI 검증
              </span>
            </div>
            <h2 className="text-sm sm:text-lg font-black text-white mt-1 truncate">
              🔍 압축 PNG 전수검사 — {sessionName} ({activeItems.length}종)
            </h2>
          </div>

          <button
            onClick={onClose}
            disabled={isPackagingZip}
            className="w-9 h-9 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white font-bold text-lg flex items-center justify-center shrink-0 cursor-pointer disabled:opacity-40"
            title="검수 모달 닫기"
          >
            ✕
          </button>
        </div>

        {/* ================= SUMMARY STATS + CONTROLS ================= */}
        <div className="px-3.5 sm:px-6 py-3 bg-slate-900/95 border-b border-slate-800 space-y-2.5 shrink-0">
          {/* Live Audit Progress or Metrics Row */}
          {isAuditing ? (
            <div className="bg-indigo-950/70 border border-indigo-500/40 rounded-xl p-3">
              <div className="flex items-center justify-between text-xs sm:text-sm font-bold text-indigo-200 mb-1.5">
                <span className="flex items-center gap-2">
                  <span className="animate-spin inline-block">⚙️</span>
                  <span>
                    실제 ZIP용 300 DPI 투명 PNG 변환 + 실루엣 컷라인 전수검사 중 ({auditProgress.current}/{auditProgress.total})
                  </span>
                </span>
                <span className="font-mono font-black text-indigo-300">
                  {Math.round((auditProgress.current / Math.max(1, auditProgress.total)) * 100)}%
                </span>
              </div>
              <div className="w-full h-2.5 bg-slate-800 rounded-full overflow-hidden">
                <div
                  className="h-full bg-gradient-to-r from-indigo-400 via-teal-400 to-emerald-400 transition-all duration-200"
                  style={{ width: `${Math.max(4, Math.round((auditProgress.current / Math.max(1, auditProgress.total)) * 100))}%` }}
                />
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
              <div className="bg-emerald-950/50 border border-emerald-500/40 rounded-xl px-3 py-2">
                <div className="text-[10px] text-emerald-300 font-bold">✅ 완벽 합격 (PASS)</div>
                <div className="text-base sm:text-lg font-black text-emerald-400">
                  {passCount} <span className="text-xs font-medium text-emerald-200/70">/ {activeItems.length}</span>
                </div>
              </div>
              <div className={`rounded-xl px-3 py-2 border ${warnCount > 0 ? 'bg-amber-950/50 border-amber-500/50' : 'bg-slate-800/60 border-slate-700'}`}>
                <div className="text-[10px] text-amber-300 font-bold">⚠️ 분리 주의 (WARN)</div>
                <div className={`text-base sm:text-lg font-black ${warnCount > 0 ? 'text-amber-400' : 'text-slate-400'}`}>
                  {warnCount}장
                </div>
              </div>
              <div className={`rounded-xl px-3 py-2 border ${failCount > 0 ? 'bg-rose-950/60 border-rose-500/60' : 'bg-slate-800/60 border-slate-700'}`}>
                <div className="text-[10px] text-rose-300 font-bold">❌ 불량 (FAIL)</div>
                <div className={`text-base sm:text-lg font-black ${failCount > 0 ? 'text-rose-400' : 'text-slate-400'}`}>
                  {failCount}장
                </div>
              </div>
              <div className="bg-slate-800/70 border border-slate-700 rounded-xl px-3 py-2">
                <div className="text-[10px] text-slate-300 font-bold">🧹 잔여 잡티 / Fuzzy</div>
                <div className="text-xs sm:text-sm font-black text-teal-300 mt-0.5">
                  잡티 {totalSpeckles}개 · Fuzzy {maxFuzzy.toFixed(1)}%
                </div>
              </div>
              <div className="col-span-2 sm:col-span-1 bg-slate-800/70 border border-slate-700 rounded-xl px-3 py-2">
                <div className="text-[10px] text-slate-300 font-bold">📦 예상 PNG 합계 / DPI</div>
                <div className="text-xs sm:text-sm font-black text-sky-300 mt-0.5">
                  {totalPngMB.toFixed(1)}MB · 300 DPI ✓
                </div>
              </div>
            </div>
          )}

          {/* Toolbar: Re-processing Presets & View Toggles */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            {/* Left: Engine Preset Controls */}
            <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
              <select
                value={borderPreset}
                onChange={(e) => setBorderPreset(e.target.value as BorderPreset)}
                disabled={isAuditing || isPackagingZip}
                className="bg-slate-800 border border-slate-600 text-slate-100 text-[11px] sm:text-xs font-bold rounded-lg px-2 py-1.5 cursor-pointer"
                title="흰색 다이컷 스티커 테두리 두께"
              >
                {Object.entries(BORDER_PRESETS).map(([k, v]) => (
                  <option key={k} value={k}>
                    ✂️ {v.label}
                  </option>
                ))}
              </select>

              <select
                value={bgStrength}
                onChange={(e) => setBgStrength(e.target.value as BgStrength)}
                disabled={isAuditing || isPackagingZip}
                className="bg-slate-800 border border-slate-600 text-slate-100 text-[11px] sm:text-xs font-bold rounded-lg px-2 py-1.5 cursor-pointer"
                title="배경 JPEG 노이즈 제거 강도"
              >
                {Object.entries(BG_STRENGTHS).map(([k, v]) => (
                  <option key={k} value={k}>
                    🧼 노이즈제거: {v.label}
                  </option>
                ))}
              </select>

              <select
                value={targetRes}
                onChange={(e) => setTargetRes(Number(e.target.value))}
                disabled={isAuditing || isPackagingZip}
                className="bg-slate-800 border border-slate-600 text-slate-100 text-[11px] sm:text-xs font-bold rounded-lg px-2 py-1.5 cursor-pointer"
                title="최종 PNG 출력 해상도 (300 DPI)"
              >
                <option value={2000}>📐 2000×2000 (권장·20MB안전)</option>
                <option value={2400}>📐 2400×2400 (초고해상도)</option>
                <option value={1600}>📐 1600×1600 (경량)</option>
              </select>

              <button
                onClick={() => runFullAudit(packDesigns, borderPreset, bgStrength, targetRes)}
                disabled={isAuditing || isPackagingZip}
                className="bg-indigo-600 hover:bg-indigo-500 disabled:bg-slate-700 text-white text-[11px] sm:text-xs font-black px-3 py-1.5 rounded-lg cursor-pointer shadow-xs transition-colors"
              >
                🔄 설정 적용해 전체 재검사
              </button>
            </div>

            {/* Right: Section Tabs + View Mode + Filter */}
            <div className="flex flex-wrap items-center gap-1.5">
              <div className="inline-flex rounded-lg bg-slate-800 p-0.5 border border-slate-700">
                <button
                  onClick={() => setActiveSection('stickers')}
                  className={`px-2.5 py-1 rounded-md text-[11px] font-bold cursor-pointer transition-colors ${
                    activeSection === 'stickers' ? 'bg-teal-600 text-white' : 'text-slate-300 hover:text-white'
                  }`}
                >
                  개별 PNG ({items.length})
                </button>
                <button
                  onClick={() => {
                    setActiveSection('sheets');
                    if (a4Sheets.length === 0 && !isBuildingA4 && !isAuditing) {
                      buildAndAuditA4Sheets();
                    }
                  }}
                  className={`px-2.5 py-1 rounded-md text-[11px] font-bold cursor-pointer transition-colors ${
                    activeSection === 'sheets' ? 'bg-teal-600 text-white' : 'text-slate-300 hover:text-white'
                  }`}
                >
                  🖨️ A4 시트 검수
                </button>
              </div>

              {activeSection === 'stickers' && (
                <>
                  <div className="inline-flex rounded-lg bg-slate-800 p-0.5 border border-slate-700">
                    <button
                      onClick={() => setViewMode('cutline')}
                      className={`px-2 py-1 rounded-md text-[11px] font-bold cursor-pointer ${
                        viewMode === 'cutline' ? 'bg-rose-600 text-white' : 'text-slate-300 hover:text-white'
                      }`}
                      title="실루엣 스튜디오 빨간 컷라인 오버레이 보기"
                    >
                      🔴 컷라인
                    </button>
                    <button
                      onClick={() => setViewMode('dark')}
                      className={`px-2 py-1 rounded-md text-[11px] font-bold cursor-pointer ${
                        viewMode === 'dark' ? 'bg-slate-600 text-white' : 'text-slate-300 hover:text-white'
                      }`}
                      title="어두운 배경 위 최종 PNG 실물 보기"
                    >
                      ⬛ 다크실물
                    </button>
                    <button
                      onClick={() => setViewMode('compare')}
                      className={`px-2 py-1 rounded-md text-[11px] font-bold cursor-pointer ${
                        viewMode === 'compare' ? 'bg-sky-600 text-white' : 'text-slate-300 hover:text-white'
                      }`}
                      title="원본 vs 컷라인 변환 비교"
                    >
                      ↔️ 비교
                    </button>
                  </div>

                  <button
                    onClick={() => setFilterMode((f) => (f === 'all' ? 'issues' : 'all'))}
                    className={`px-2.5 py-1.5 rounded-lg text-[11px] font-bold border cursor-pointer ${
                      filterMode === 'issues'
                        ? 'bg-amber-600 border-amber-400 text-white'
                        : 'bg-slate-800 border-slate-700 text-slate-300 hover:text-white'
                    }`}
                  >
                    {filterMode === 'issues' ? `⚠️ 문제항목만 (${warnCount + failCount})` : '전체 표시'}
                  </button>
                </>
              )}
            </div>
          </div>
        </div>

        {/* ================= MAIN SCROLLABLE AUDIT GRID ================= */}
        <div className="flex-1 overflow-y-auto p-3.5 sm:p-5 bg-slate-950/60">
          {activeSection === 'stickers' ? (
            <>
              <div className="mb-3 bg-slate-800/90 border border-slate-700 rounded-xl px-3.5 py-2.5 text-[11px] sm:text-xs text-slate-200 flex flex-col lg:flex-row lg:items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
                  <span className={`px-2 py-0.5 rounded-full font-black text-[10.5px] ${allVisuallyChecked ? 'bg-emerald-600 text-white' : 'bg-indigo-600 text-white'}`}>
                    ① PNG 육안확인 ({visuallyCheckedCount}/{activeItems.length})
                  </span>
                  <span className="text-slate-500">➔</span>
                  <button
                    onClick={() => {
                      setActiveSection('sheets');
                      if (a4Sheets.length === 0 && !isBuildingA4 && !isAuditing) buildAndAuditA4Sheets();
                    }}
                    className={`px-2 py-0.5 rounded-full font-black text-[10.5px] cursor-pointer ${a4Sheets.length > 0 ? 'bg-emerald-700 text-white' : 'bg-slate-700 hover:bg-slate-600 text-slate-200'}`}
                  >
                    ② A4 시트 확인 {a4Sheets.length > 0 ? `(${a4Sheets.length}장 ✓)` : ''}
                  </button>
                  <span className="text-slate-500">➔</span>
                  <span className={`px-2 py-0.5 rounded-full font-black text-[10.5px] ${humanVerified ? 'bg-emerald-600 text-white' : 'bg-slate-700 text-slate-300'}`}>
                    ③ 확인 서명 후 ZIP 발급
                  </span>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <span className="text-[11px] text-rose-300 hidden xl:inline">
                    🔴 빨간선 = 실루엣 컷라인 · 클릭 시 확대+확인체크
                  </span>
                  <button
                    onClick={markAllChecked}
                    disabled={isAuditing || doneItems.length === 0}
                    className="bg-emerald-700 hover:bg-emerald-600 disabled:bg-slate-700 text-white text-[11px] font-black px-2.5 py-1 rounded-lg cursor-pointer transition-colors"
                  >
                    ✅ 화면 전체 육안확인 완료
                  </button>
                </div>
              </div>

              {displayedItems.length === 0 ? (
                <div className="text-center py-16 text-slate-400 text-sm font-bold">
                  {filterMode === 'issues'
                    ? '🎉 주의 또는 불량 항목이 단 1개도 없습니다! 모든 스티커가 PASS 상태입니다.'
                    : '검사할 스티커가 없습니다.'}
                </div>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-3">
                  {displayedItems.map((item) => {
                    const statusBadge =
                      item.status === 'processing' || item.status === 'pending'
                        ? { text: '검사중...', cls: 'bg-slate-700 text-slate-200' }
                        : item.status === 'error' || item.qc?.status === 'fail'
                        ? { text: '❌ FAIL', cls: 'bg-rose-600 text-white' }
                        : item.qc?.status === 'warn'
                        ? { text: '⚠️ WARN', cls: 'bg-amber-500 text-slate-950' }
                        : { text: '✅ PASS', cls: 'bg-emerald-600 text-white' };

                    return (
                      <div
                        key={item.id}
                        className={`rounded-xl border overflow-hidden flex flex-col transition-all ${
                          item.excluded
                            ? 'opacity-45 border-slate-700 bg-slate-900'
                            : item.qc?.status === 'fail' || item.status === 'error'
                            ? 'border-rose-500 bg-slate-900 ring-1 ring-rose-500/50'
                            : item.qc?.status === 'warn'
                            ? 'border-amber-500/80 bg-slate-900'
                            : 'border-slate-700/80 bg-slate-900 hover:border-teal-500/70'
                        }`}
                      >
                        {/* Top Card Bar */}
                        <div className="px-2.5 py-1.5 bg-slate-800/90 border-b border-slate-700/70 flex items-center justify-between gap-1">
                          <span className="text-[11px] font-black text-slate-200 truncate">
                            #{String(item.index).padStart(2, '0')} {item.title}
                          </span>
                          <span className={`text-[10px] font-black px-1.5 py-0.5 rounded shrink-0 ${statusBadge.cls}`}>
                            {statusBadge.text}
                          </span>
                        </div>

                        {/* Preview Canvas Box */}
                        <div
                          onClick={() => {
                            if (item.status === 'done') {
                              markItemChecked(item.id, true);
                              setZoomItemId(item.id);
                              setZoomView(viewMode === 'dark' ? 'dark' : 'cutline');
                            }
                          }}
                          className="relative aspect-square w-full cursor-zoom-in overflow-hidden flex items-center justify-center"
                          style={{
                            backgroundImage:
                              'linear-gradient(45deg, #1e293b 25%, transparent 25%), linear-gradient(-45deg, #1e293b 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #1e293b 75%), linear-gradient(-45deg, transparent 75%, #1e293b 75%)',
                            backgroundSize: '18px 18px',
                            backgroundPosition: '0 0, 0 9px, 9px -9px, -9px 0px',
                            backgroundColor: '#334155',
                          }}
                        >
                          {item.status === 'processing' || item.status === 'pending' ? (
                            <div className="flex flex-col items-center gap-2 text-slate-300 text-xs">
                              <span className="animate-spin text-xl">⚙️</span>
                              <span>처리 중...</span>
                            </div>
                          ) : item.status === 'error' ? (
                            <div className="p-3 text-center text-rose-300 text-xs font-bold">
                              ❌ {item.errorMsg || '변환 실패'}
                            </div>
                          ) : viewMode === 'compare' ? (
                            <div className="grid grid-cols-2 w-full h-full">
                              <div className="bg-white flex items-center justify-center p-1 border-r border-slate-600 relative">
                                <img src={item.rawUrl} alt="원본" className="max-w-full max-h-full object-contain" />
                                <span className="absolute bottom-1 left-1 bg-black/70 text-white text-[9px] px-1 rounded">
                                  원본
                                </span>
                              </div>
                              <div className="flex items-center justify-center p-1 relative">
                                <img
                                  src={item.qc?.cutLinePreviewDataUrl || item.finalDataUrl}
                                  alt="컷라인"
                                  className="max-w-full max-h-full object-contain"
                                />
                                <span className="absolute bottom-1 right-1 bg-rose-600 text-white text-[9px] px-1 rounded">
                                  컷라인
                                </span>
                              </div>
                            </div>
                          ) : (
                            <img
                              src={
                                viewMode === 'cutline'
                                  ? item.qc?.cutLinePreviewDataUrl || item.finalDataUrl
                                  : item.finalDataUrl
                              }
                              alt={item.title}
                              className="w-full h-full object-contain p-1.5"
                            />
                          )}

                          {item.excluded && (
                            <div className="absolute inset-0 bg-slate-950/70 flex items-center justify-center">
                              <span className="bg-rose-600 text-white text-xs font-black px-2.5 py-1 rounded-lg">
                                ZIP 제외됨
                              </span>
                            </div>
                          )}
                        </div>

                        {/* Measured QC Metrics */}
                        <div className="p-2.5 space-y-1.5 text-[10.5px] bg-slate-900 flex-1 flex flex-col justify-between">
                          {item.qc && (
                            <div className="space-y-1">
                              <div className="flex flex-wrap gap-1">
                                <span
                                  className={`px-1.5 py-0.5 rounded font-bold ${
                                    item.qc.cutContourCount === 1
                                      ? 'bg-emerald-950 text-emerald-300 border border-emerald-700/60'
                                      : 'bg-amber-950 text-amber-300 border border-amber-700/60'
                                  }`}
                                >
                                  컷라인 {item.qc.cutContourCount}개
                                </span>
                                <span
                                  className={`px-1.5 py-0.5 rounded font-bold ${
                                    item.qc.straySpeckleCount === 0
                                      ? 'bg-emerald-950 text-emerald-300 border border-emerald-700/60'
                                      : 'bg-rose-950 text-rose-300 border border-rose-700/60'
                                  }`}
                                >
                                  잡티 {item.qc.straySpeckleCount}
                                </span>
                                <span
                                  className={`px-1.5 py-0.5 rounded font-bold ${
                                    item.qc.fuzzyEdgeRatio <= 1.0
                                      ? 'bg-teal-950 text-teal-300 border border-teal-700/60'
                                      : 'bg-rose-950 text-rose-300 border border-rose-700/60'
                                  }`}
                                >
                                  Fuzzy {item.qc.fuzzyEdgeRatio}%
                                </span>
                              </div>

                              <div className="text-[10px] text-slate-400 flex items-center justify-between font-mono">
                                <span>
                                  {item.qc.width}px · {item.qc.has300Dpi ? '300DPI' : '72DPI'}
                                </span>
                                <span>{(item.qc.byteSize / 1024).toFixed(0)} KB</span>
                              </div>

                              {item.qc.issues.length > 0 && (
                                <div className="text-[10px] text-amber-300 bg-amber-950/40 border border-amber-700/40 rounded px-1.5 py-1 leading-snug">
                                  {item.qc.issues[0]}
                                </div>
                              )}
                            </div>
                          )}

                          {/* Per-Item Quick Actions */}
                          <div className="grid grid-cols-2 gap-1 pt-1.5 border-t border-slate-800">
                            <button
                              onClick={() => markItemChecked(item.id)}
                              disabled={item.status !== 'done'}
                              className={`col-span-2 font-black py-1 px-1.5 rounded-md text-[10.5px] cursor-pointer transition-colors disabled:opacity-40 ${
                                item.visuallyChecked
                                  ? 'bg-emerald-700 hover:bg-emerald-600 text-white'
                                  : 'bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-600'
                              }`}
                            >
                              {item.visuallyChecked ? '👁️ 육안 확인 완료 ✓' : '⬜ 눈으로 확인 체크'}
                            </button>
                            <button
                              onClick={() => {
                                markItemChecked(item.id, true);
                                setZoomItemId(item.id);
                                setZoomView('cutline');
                              }}
                              disabled={item.status !== 'done'}
                              className="bg-slate-800 hover:bg-slate-700 text-slate-200 font-bold py-1 px-1.5 rounded-md text-[10px] cursor-pointer disabled:opacity-40"
                            >
                              🔍 확대검사
                            </button>
                            <button
                              onClick={() => downloadSingleVerifiedPNG(item)}
                              disabled={item.status !== 'done'}
                              className="bg-teal-900/70 hover:bg-teal-800 text-teal-200 font-bold py-1 px-1.5 rounded-md text-[10px] cursor-pointer disabled:opacity-40"
                              title="이 1장 PNG만 바로 받아 실루엣 스튜디오에서 직접 열어 테스트할 수 있습니다"
                            >
                              📥 1장 테스트
                            </button>
                            {item.qc && item.qc.cutContourCount > 1 && (
                              <button
                                onClick={() => reprocessSingleItem(item.id, { borderRatio: 0.042 })}
                                className="col-span-2 bg-indigo-700 hover:bg-indigo-600 text-white font-bold py-1 px-1.5 rounded-md text-[10px] cursor-pointer"
                              >
                                🔗 보더 강화로 1개 컷라인 합치기
                              </button>
                            )}
                            {onEditDesign && (
                              <button
                                onClick={() => {
                                  onEditDesign(item.design);
                                }}
                                className="bg-amber-900/60 hover:bg-amber-800 text-amber-200 font-bold py-1 px-1.5 rounded-md text-[10px] cursor-pointer"
                                title="원본 그림 자체에 AI 얼룩/오타가 있으면 편집/재생성 모달을 엽니다"
                              >
                                🛠️ 그림수정
                              </button>
                            )}
                            <button
                              onClick={() => {
                                setHumanVerified(false);
                                setItems((prev) =>
                                  prev.map((it) =>
                                    it.id === item.id ? { ...it, excluded: !it.excluded } : it
                                  )
                                );
                              }}
                              className={`font-bold py-1 px-1.5 rounded-md text-[10px] cursor-pointer ${
                                item.excluded
                                  ? 'bg-emerald-800 text-emerald-100 hover:bg-emerald-700'
                                  : 'bg-slate-800 text-rose-300 hover:bg-rose-900/60'
                              }`}
                            >
                              {item.excluded ? '↩️ 다시포함' : '🚫 제외'}
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          ) : (
            /* ================= A4 SHEETS AUDIT SECTION ================= */
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 bg-slate-800/80 border border-slate-700 rounded-xl p-3">
                <div className="text-xs text-slate-200">
                  <strong>🖨️ A4 인쇄용 시트 전수검사</strong> — 방금 검수된 깨끗한 300 DPI PNG로 배치된 투명 커팅기용 시트 & 화이트 가정용 시트를 확인합니다.
                </div>
                <button
                  onClick={buildAndAuditA4Sheets}
                  disabled={isBuildingA4 || isAuditing}
                  className="bg-teal-600 hover:bg-teal-500 disabled:bg-slate-700 text-white text-xs font-black px-3 py-1.5 rounded-lg cursor-pointer"
                >
                  {isBuildingA4 ? '⏳ A4 시트 생성 & 검수 중...' : '🔄 A4 시트 새로 생성/검수'}
                </button>
              </div>

              {isBuildingA4 ? (
                <div className="py-20 text-center text-slate-300 text-sm font-bold">
                  <span className="animate-spin inline-block text-2xl mb-2">⚙️</span>
                  <p>검수 통과된 PNG들로 A4 투명/화이트 시트를 렌더링하고 실루엣 컷라인을 분석 중입니다...</p>
                </div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  {a4Sheets.map((sheet, idx) => (
                    <div key={idx} className="bg-slate-900 border border-slate-700 rounded-xl overflow-hidden">
                      <div className="px-3 py-2 bg-slate-800 border-b border-slate-700 flex items-center justify-between gap-2">
                        <span className="text-xs font-black text-white truncate">{sheet.name}</span>
                        <span className="text-[11px] font-mono text-sky-300 shrink-0">
                          {(sheet.bytes.length / (1024 * 1024)).toFixed(2)} MB
                        </span>
                      </div>
                      <div className="p-3 bg-slate-950 flex items-center justify-center">
                        <img
                          src={sheet.isWhite ? sheet.dataUrl : sheet.qc?.cutLinePreviewDataUrl || sheet.dataUrl}
                          alt={sheet.name}
                          className="max-h-[520px] w-auto object-contain rounded-lg border border-slate-700"
                        />
                      </div>
                      {sheet.qc && (
                        <div className="px-3 py-2 bg-slate-900 border-t border-slate-800 flex flex-wrap gap-2 text-[11px]">
                          <span className="bg-emerald-950 text-emerald-300 px-2 py-0.5 rounded font-bold">
                            감지된 스티커 컷라인: {sheet.qc.cutContourCount}개
                          </span>
                          <span
                            className={`px-2 py-0.5 rounded font-bold ${
                              sheet.qc.straySpeckleCount === 0
                                ? 'bg-emerald-950 text-emerald-300'
                                : 'bg-rose-950 text-rose-300'
                            }`}
                          >
                            잡티: {sheet.qc.straySpeckleCount}개
                          </span>
                          <span className="bg-teal-950 text-teal-300 px-2 py-0.5 rounded font-bold">
                            Fuzzy Edge: {sheet.qc.fuzzyEdgeRatio}% · 300 DPI ✓
                          </span>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        {/* ================= BOTTOM MANDATORY VERIFICATION GATE BAR ================= */}
        <div className="px-3.5 sm:px-6 py-3 bg-slate-950 border-t border-slate-700/80 space-y-2.5 shrink-0">
          {/* Planned ZIP Parts Breakdown Preview BEFORE Packaging */}
          {!isAuditing && plannedParts.length > 0 && !lastZipReport && (
            <div className="bg-slate-900 border border-slate-700/80 rounded-xl px-3 py-1.5 text-[11px] text-slate-300 flex flex-wrap items-center gap-1.5">
              <strong className="text-sky-300">📦 압축 예정 구성 (Etsy 최대 5개 · 각 20MB 이하):</strong>
              {plannedParts.map((p, idx) => (
                <span
                  key={idx}
                  className={`px-2 py-0.5 rounded font-mono text-[10.5px] font-bold ${
                    p.estMB < 19.5 ? 'bg-slate-800 text-emerald-300 border border-slate-700' : 'bg-amber-950 text-amber-300 border border-amber-600'
                  }`}
                >
                  {p.label}: ~{p.estMB}MB
                </span>
              ))}
            </div>
          )}

          {lastZipReport && (
            <div className="bg-emerald-950/60 border border-emerald-500/50 rounded-xl px-3 py-2 text-xs text-emerald-200 flex flex-wrap items-center gap-2">
              <strong className="text-emerald-300">✅ 검수 완료 ZIP 발급 완료 (Etsy 20MB & 최대 5개 파일 규격 검증):</strong>
              {lastZipReport.map((r, i) => (
                <span
                  key={i}
                  className={`px-2 py-0.5 rounded font-mono text-[11px] font-bold ${
                    r.ok ? 'bg-emerald-900/80 text-emerald-200' : 'bg-rose-900 text-rose-200'
                  }`}
                >
                  Part {i + 1}: {r.mb}MB {r.ok ? '✓' : '⚠️20MB초과'}
                </span>
              ))}
            </div>
          )}

          {failCount > 0 && !isAuditing && (
            <div className="bg-rose-950/70 border border-rose-500/60 rounded-xl px-3 py-2 text-xs text-rose-200 font-bold">
              ⚠️ 현재 불량(FAIL) 판정된 스티커가 {failCount}장 있습니다! 상단에서 &quot;노이즈제거: 강하게&quot; 또는 &quot;굵은 다이컷&quot;으로 재검사하거나, 문제가 있는 스티커를 [제외] 또는 [그림수정] 해주세요.
            </div>
          )}

          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
            <label className="flex items-start sm:items-center gap-2.5 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={humanVerified}
                onChange={(e) => setHumanVerified(e.target.checked)}
                disabled={isAuditing || isPackagingZip}
                className="mt-0.5 sm:mt-0 w-4 h-4 accent-emerald-500 rounded cursor-pointer shrink-0"
              />
              <span className="text-xs sm:text-sm font-bold text-slate-200">
                모든 스티커 PNG의 <span className="text-rose-400">빨간 실루엣 컷라인</span>, 잡티 0개, 그림 결함 없음을 직접 육안으로 확인했습니다.
              </span>
            </label>

            <div className="flex items-center gap-2 shrink-0">
              <button
                onClick={onClose}
                disabled={isPackagingZip}
                className="px-3.5 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs sm:text-sm font-bold cursor-pointer disabled:opacity-40"
              >
                닫기
              </button>
              <button
                onClick={handleDownloadVerifiedZip}
                disabled={!humanVerified || isAuditing || isPackagingZip || activeItems.length === 0}
                className="px-4 sm:px-5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:bg-slate-700 disabled:text-slate-400 text-white text-xs sm:text-sm font-black shadow-lg transition-all flex items-center gap-2 cursor-pointer disabled:cursor-not-allowed"
              >
                {isPackagingZip ? (
                  <>
                    <span className="animate-spin inline-block">⏳</span>
                    <span>{zipProgressMsg || '최종 ZIP 패키징 중...'}</span>
                  </>
                ) : (
                  <>
                    <span>📦</span>
                    <span>
                      전수검사 완료 — 최종 {splitForEtsy && activeItems.length > 10 ? 'Etsy 분할 ' : ''}ZIP 다운로드 ({activeItems.length}종)
                    </span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* ================= ZOOMED SINGLE STICKER PRECISION LIGHTBOX ================= */}
      {zoomedItem && (
        <div
          className="fixed inset-0 bg-black/90 flex items-center justify-center p-2 sm:p-6"
          style={{ zIndex: 130 }}
          onClick={() => setZoomItemId(null)}
        >
          <div
            className="bg-slate-900 border border-slate-600 rounded-2xl max-w-3xl w-full max-h-[92vh] flex flex-col overflow-hidden shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-4 py-3 bg-slate-950 border-b border-slate-800 flex items-center justify-between gap-2">
              <div className="min-w-0">
                <h3 className="text-sm sm:text-base font-black text-white truncate">
                  🔬 정밀 확대 검수 — #{String(zoomedItem.index).padStart(2, '0')} {zoomedItem.title}
                </h3>
                {zoomedItem.qc && (
                  <p className="text-[11px] text-slate-400 font-mono">
                    컷라인 {zoomedItem.qc.cutContourCount}개 · 잡티 {zoomedItem.qc.straySpeckleCount}개 · Fuzzy {zoomedItem.qc.fuzzyEdgeRatio}% · {zoomedItem.qc.width}×{zoomedItem.qc.height}px · 300 DPI · {(zoomedItem.qc.byteSize / 1024).toFixed(0)}KB
                  </p>
                )}
              </div>
              <button
                onClick={() => setZoomItemId(null)}
                className="w-8 h-8 rounded-lg bg-slate-800 hover:bg-slate-700 text-white font-bold cursor-pointer shrink-0"
              >
                ✕
              </button>
            </div>

            <div className="px-4 py-2 bg-slate-900 border-b border-slate-800 flex flex-wrap items-center justify-between gap-2">
              <div className="inline-flex rounded-lg bg-slate-800 p-0.5 border border-slate-700">
                <button
                  onClick={() => setZoomView('cutline')}
                  className={`px-2.5 py-1 rounded-md text-xs font-bold cursor-pointer ${zoomView === 'cutline' ? 'bg-rose-600 text-white' : 'text-slate-300'}`}
                >
                  🔴 실루엣 컷라인
                </button>
                <button
                  onClick={() => setZoomView('dark')}
                  className={`px-2.5 py-1 rounded-md text-xs font-bold cursor-pointer ${zoomView === 'dark' ? 'bg-slate-600 text-white' : 'text-slate-300'}`}
                >
                  ⬛ 다크 배경 PNG
                </button>
                <button
                  onClick={() => setZoomView('white')}
                  className={`px-2.5 py-1 rounded-md text-xs font-bold cursor-pointer ${zoomView === 'white' ? 'bg-white text-slate-900' : 'text-slate-300'}`}
                >
                  ⬜ 흰 배경 인쇄느낌
                </button>
                <button
                  onClick={() => setZoomView('original')}
                  className={`px-2.5 py-1 rounded-md text-xs font-bold cursor-pointer ${zoomView === 'original' ? 'bg-sky-600 text-white' : 'text-slate-300'}`}
                >
                  🖼️ 원본 JPEG
                </button>
              </div>

              <div className="flex items-center gap-1.5">
                <button
                  onClick={() => reprocessSingleItem(zoomedItem.id, { tolerance: 44 })}
                  className="bg-indigo-700 hover:bg-indigo-600 text-white text-[11px] font-bold px-2.5 py-1 rounded-lg cursor-pointer"
                >
                  🧼 노이즈 강력제거
                </button>
                <button
                  onClick={() => reprocessSingleItem(zoomedItem.id, { borderRatio: 0.038 })}
                  className="bg-teal-700 hover:bg-teal-600 text-white text-[11px] font-bold px-2.5 py-1 rounded-lg cursor-pointer"
                >
                  ✂️ 보더 더 굵게
                </button>
                <button
                  onClick={() => downloadSingleVerifiedPNG(zoomedItem)}
                  className="bg-emerald-700 hover:bg-emerald-600 text-white text-[11px] font-bold px-2.5 py-1 rounded-lg cursor-pointer"
                >
                  📥 PNG 다운
                </button>
              </div>
            </div>

            <div
              className="flex-1 overflow-auto p-4 flex items-center justify-center"
              style={
                zoomView === 'white' || zoomView === 'original'
                  ? { backgroundColor: '#FFFFFF' }
                  : {
                      backgroundImage:
                        'linear-gradient(45deg, #1e293b 25%, transparent 25%), linear-gradient(-45deg, #1e293b 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #1e293b 75%), linear-gradient(-45deg, transparent 75%, #1e293b 75%)',
                      backgroundSize: '24px 24px',
                      backgroundPosition: '0 0, 0 12px, 12px -12px, -12px 0px',
                      backgroundColor: '#334155',
                    }
              }
            >
              <img
                src={
                  zoomView === 'original'
                    ? zoomedItem.rawUrl
                    : zoomView === 'cutline'
                    ? zoomedItem.qc?.cutLinePreviewDataUrl || zoomedItem.finalDataUrl
                    : zoomedItem.finalDataUrl
                }
                alt={zoomedItem.title}
                className="max-h-[66vh] max-w-full object-contain"
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
