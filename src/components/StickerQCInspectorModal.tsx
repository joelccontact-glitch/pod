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
import {
  sha256Hex,
  verifyZipBlobIntegrity,
  ExpectedZipEntry,
  ETSY_MAX_BYTES,
} from '@/lib/zip-integrity-verifier';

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
  // Verified final output bytes, dataUrl & SHA-256 (exact bytes that will go into the ZIP!)
  finalDataUrl?: string;
  finalBytes?: Uint8Array;
  sha256?: string;
  qc?: StickerQCReport;
  // Optional per-item override
  customTolerance?: number;
  customBorderRatio?: number;
}

export interface QCCoverArtifact {
  status: 'loading' | 'done' | 'error';
  fileName: string;
  dataUrl?: string;
  bytes?: Uint8Array;
  sha256?: string;
  width?: number;
  height?: number;
  byteSize?: number;
  errorMsg?: string;
}

export interface QCSheetPreview {
  name: string;
  dataUrl: string;
  bytes: Uint8Array;
  sha256: string;
  qc?: StickerQCReport;
  isWhite?: boolean;
}

export interface VerifiedZipPartReport {
  name: string;
  mb: number;
  ok: boolean;
  fileCount: number;
  partSha256: string;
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
  onEditDesign?: (design: any) => void;
  onExportCompleted?: (summary: { partCount: number; parts: { name: string; mb: string }[] }) => void;
}

type BorderPreset = 'standard' | 'thick' | 'thin' | 'none';
type BgStrength = 'standard' | 'strong' | 'aggressive';
type ViewMode = 'cutline' | 'dark' | 'compare';
type ActiveSection = 'cover' | 'stickers' | 'sheets';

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

function computeActiveSignature(list: QCStickerItem[]): string {
  return list
    .filter((it) => !it.excluded && it.status === 'done' && it.sha256)
    .map((it) => `${it.id}:${it.sha256}`)
    .join('|');
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

interface HighResInspectorOptions {
  title: string;
  fileName: string;
  meta: string;
  defaultMode: 'cutline' | 'dark' | 'white' | 'original';
  sources: {
    cutline?: string;
    dark?: string;
    white?: string;
    original?: string;
  };
  downloadUrl: string;
}

/**
 * Opens a standalone, full-resolution inspection viewer in a new browser tab/window.
 * Called synchronously inside onClick so popup blockers allow it on both Desktop & Mobile.
 */
function openHighResInspectorWindow(opts: HighResInspectorOptions): boolean {
  if (typeof window === 'undefined') return false;

  const safeTitle = escapeHtml(opts.title);
  const safeFileName = escapeHtml(opts.fileName);
  const safeMeta = escapeHtml(opts.meta);
  const serializedSources = JSON.stringify(opts.sources).replace(/</g, '\\u003c');
  const serializedDownload = JSON.stringify(opts.downloadUrl).replace(/</g, '\\u003c');
  const serializedFileName = JSON.stringify(opts.fileName).replace(/</g, '\\u003c');
  const initialMode = opts.sources[opts.defaultMode]
    ? opts.defaultMode
    : opts.sources.cutline
    ? 'cutline'
    : opts.sources.dark
    ? 'dark'
    : opts.sources.white
    ? 'white'
    : 'original';

  const hasCutline = Boolean(opts.sources.cutline);
  const hasDark = Boolean(opts.sources.dark);
  const hasWhite = Boolean(opts.sources.white);
  const hasOriginal = Boolean(opts.sources.original);

  const html = `<!DOCTYPE html>
<html lang="ko">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=5.0, user-scalable=yes" />
<title>🔍 고화질 검수 — ${safeTitle}</title>
<style>
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; background: #0f172a; color: #f1f5f9; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; min-height: 100vh; }
  .bar {
    position: sticky; top: 0; z-index: 50;
    background: rgba(15, 23, 42, 0.96); backdrop-filter: blur(8px);
    border-bottom: 1px solid #334155; padding: 10px 14px;
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px;
  }
  .info { min-width: 0; }
  .title { font-size: 14px; font-weight: 800; color: #fff; word-break: break-all; }
  .meta { font-size: 11px; color: #94a3b8; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; margin-top: 2px; }
  .controls { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .group { display: inline-flex; background: #1e293b; border: 1px solid #475569; border-radius: 8px; padding: 2px; gap: 2px; }
  button {
    border: 0; background: transparent; color: #cbd5e1; font-size: 12px; font-weight: 700;
    padding: 6px 10px; border-radius: 6px; cursor: pointer; white-space: nowrap;
  }
  button:hover { background: #334155; color: #fff; }
  button.active-red { background: #e11d48; color: #fff; }
  button.active-blue { background: #2563eb; color: #fff; }
  button.active-white { background: #ffffff; color: #0f172a; }
  button.active-slate { background: #475569; color: #fff; }
  button.btn-save { background: #059669; color: #fff; }
  button.btn-save:hover { background: #10b981; }
  button.btn-close { background: #334155; color: #f8fafc; }
  .hint {
    text-align: center; font-size: 11px; color: #94a3b8; padding: 6px 12px;
    background: #020617; border-bottom: 1px solid #1e293b;
  }
  .stage {
    width: 100%; min-height: calc(100vh - 96px);
    display: flex; align-items: flex-start; justify-content: center;
    padding: 16px; overflow: auto;
  }
  .stage.bg-check {
    background-color: #334155;
    background-image:
      linear-gradient(45deg, #1e293b 25%, transparent 25%),
      linear-gradient(-45deg, #1e293b 25%, transparent 25%),
      linear-gradient(45deg, transparent 75%, #1e293b 75%),
      linear-gradient(-45deg, transparent 75%, #1e293b 75%);
    background-size: 28px 28px;
    background-position: 0 0, 0 14px, 14px -14px, -14px 0;
  }
  .stage.bg-white { background: #ffffff; }
  .stage img {
    display: block; border-radius: 8px; box-shadow: 0 10px 40px rgba(0,0,0,0.45);
    transition: width 0.12s ease; cursor: zoom-in;
  }
  .stage img.zoom-fit { max-width: 96vw; max-height: calc(100vh - 125px); width: auto; height: auto; object-fit: contain; }
  .stage img.zoom-100 { max-width: none; max-height: none; width: auto; height: auto; cursor: zoom-out; }
  .stage img.zoom-150 { max-width: none; max-height: none; cursor: zoom-out; }
  .stage img.zoom-200 { max-width: none; max-height: none; cursor: zoom-out; }
</style>
</head>
<body>
  <div class="bar">
    <div class="info">
      <div class="title">🔍 ${safeTitle}</div>
      <div class="meta">${safeFileName} · ${safeMeta}</div>
    </div>
    <div class="controls">
      <div class="group" id="modeGroup">
        ${hasCutline ? '<button data-mode="cutline">🔴 실루엣 컷라인</button>' : ''}
        ${hasDark ? '<button data-mode="dark">⬛ 다크 투명실물</button>' : ''}
        ${hasWhite ? '<button data-mode="white">⬜ 흰배경 인쇄</button>' : ''}
        ${hasOriginal ? '<button data-mode="original">🖼️ 원본</button>' : ''}
      </div>
      <div class="group" id="zoomGroup">
        <button data-zoom="fit">📐 화면맞춤</button>
        <button data-zoom="100">🔍 100% 원본</button>
        <button data-zoom="150">🔎 150%</button>
        <button data-zoom="200">🔎 200%</button>
      </div>
      <button class="btn-save" id="saveBtn">📥 저장</button>
      <button class="btn-close" id="closeBtn">✕ 닫기</button>
    </div>
  </div>
  <div class="hint">💡 이미지를 클릭하면 <strong>화면맞춤 ↔ 100% 원본 픽셀</strong>이 전환됩니다 · 상단 버튼으로 컷라인/다크/흰배경과 150~200% 초정밀 확대가 가능합니다.</div>
  <div class="stage bg-check" id="stage">
    <img id="viewerImg" class="zoom-fit" alt="${safeTitle}" />
  </div>
<script>
  const SOURCES = ${serializedSources};
  const DOWNLOAD_URL = ${serializedDownload};
  const FILE_NAME = ${serializedFileName};
  let currentMode = ${JSON.stringify(initialMode)};
  let currentZoom = 'fit';

  const img = document.getElementById('viewerImg');
  const stage = document.getElementById('stage');

  function applyZoom() {
    img.className = 'zoom-' + currentZoom;
    if (currentZoom === '150' && img.naturalWidth) {
      img.style.width = Math.round(img.naturalWidth * 1.5) + 'px';
      img.style.height = 'auto';
    } else if (currentZoom === '200' && img.naturalWidth) {
      img.style.width = Math.round(img.naturalWidth * 2) + 'px';
      img.style.height = 'auto';
    } else {
      img.style.width = '';
      img.style.height = '';
    }
    document.querySelectorAll('#zoomGroup button').forEach(btn => {
      btn.className = btn.dataset.zoom === currentZoom ? 'active-blue' : '';
    });
  }

  function applyMode(mode) {
    if (!SOURCES[mode]) return;
    currentMode = mode;
    img.src = SOURCES[mode];
    stage.className = 'stage ' + ((mode === 'white' || mode === 'original') ? 'bg-white' : 'bg-check');
    document.querySelectorAll('#modeGroup button').forEach(btn => {
      if (btn.dataset.mode !== mode) { btn.className = ''; return; }
      btn.className = mode === 'cutline' ? 'active-red' : mode === 'white' ? 'active-white' : mode === 'original' ? 'active-blue' : 'active-slate';
    });
  }

  img.onload = () => applyZoom();
  img.onclick = () => {
    currentZoom = currentZoom === 'fit' ? '100' : 'fit';
    applyZoom();
  };

  document.querySelectorAll('#modeGroup button').forEach(btn => {
    btn.onclick = () => applyMode(btn.dataset.mode);
  });
  document.querySelectorAll('#zoomGroup button').forEach(btn => {
    btn.onclick = () => { currentZoom = btn.dataset.zoom; applyZoom(); };
  });
  document.getElementById('saveBtn').onclick = () => {
    const a = document.createElement('a');
    a.href = DOWNLOAD_URL;
    a.download = FILE_NAME;
    document.body.appendChild(a);
    a.click();
    a.remove();
  };
  document.getElementById('closeBtn').onclick = () => window.close();
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') window.close();
    if (e.key === ' ' || e.key.toLowerCase() === 'z') {
      e.preventDefault();
      currentZoom = currentZoom === 'fit' ? '100' : 'fit';
      applyZoom();
    }
  });

  applyMode(currentMode);
  applyZoom();
</script>
</body>
</html>`;

  const htmlBlob = new Blob([html], { type: 'text/html;charset=utf-8' });
  const viewerUrl = URL.createObjectURL(htmlBlob);
  const win = window.open(viewerUrl, '_blank');
  if (!win) {
    URL.revokeObjectURL(viewerUrl);
    return false;
  }
  setTimeout(() => URL.revokeObjectURL(viewerUrl), 120000);
  return true;
}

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
  const [coverArtifact, setCoverArtifact] = useState<QCCoverArtifact | null>(null);
  const [coverVerified, setCoverVerified] = useState(false);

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

  // A4 sheets preview inside QC modal (strictly bound to activeItems SHA-256 signature)
  const [a4Sheets, setA4Sheets] = useState<QCSheetPreview[]>([]);
  const [a4SourceSignature, setA4SourceSignature] = useState<string>('');
  const [a4Verified, setA4Verified] = useState(false);
  const [isBuildingA4, setIsBuildingA4] = useState(false);

  const [activeSection, setActiveSection] = useState<ActiveSection>('stickers');

  // Mandatory human verification checkbox before ZIP download
  const [humanVerified, setHumanVerified] = useState(false);
  const [isPackagingZip, setIsPackagingZip] = useState(false);
  const [zipProgressMsg, setZipProgressMsg] = useState('');
  const [lastZipReport, setLastZipReport] = useState<VerifiedZipPartReport[] | null>(null);
  const [zipErrorState, setZipErrorState] = useState<{ message: string; isSizeOverflow?: boolean } | null>(null);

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

  // Build & hash exact Master Cover JPG bytes UPFRONT so the screen preview IS the exact ZIP file!
  const buildCoverArtifact = useCallback(
    async (cover: any, expectedToken?: number): Promise<QCCoverArtifact | null> => {
      if (!cover) {
        setCoverArtifact(null);
        return null;
      }

      const fileName = `00_Master_Cover_${themeName}_300DPI.jpg`;
      setCoverVerified(false);
      setHumanVerified(false);
      setLastZipReport(null);
      setZipErrorState(null);
      setCoverArtifact({ status: 'loading', fileName });

      try {
        const coverVer = cover.updated_at
          ? new Date(cover.updated_at).getTime()
          : cover.created_at
          ? new Date(cover.created_at).getTime()
          : '';
        const coverUrl =
          typeof cover.image_url === 'string' && cover.image_url.startsWith('data:image/')
            ? cover.image_url
            : cover.id
            ? `/api/designs/image?id=${cover.id}${coverVer ? `&v=${coverVer}` : ''}&_t=${Date.now()}`
            : cover.image_url || cover.url;

        if (!coverUrl) {
          throw new Error('마스터 표지 이미지 URL이 없습니다.');
        }

        const loadedImg = await new Promise<HTMLImageElement>((resolve, reject) => {
          const im = new Image();
          im.crossOrigin = 'anonymous';
          im.onload = () => resolve(im);
          im.onerror = () => {
            const fb = new Image();
            fb.onload = () => resolve(fb);
            fb.onerror = () => reject(new Error('마스터 표지 이미지 로드에 실패했습니다.'));
            fb.src = coverUrl;
          };
          im.src = coverUrl;
        });

        if (expectedToken !== undefined && runTokenRef.current !== expectedToken) return null;

        const cCanvas = document.createElement('canvas');
        const cw = Math.max(loadedImg.naturalWidth || 3000, 3000);
        const ch = Math.max(loadedImg.naturalHeight || 3000, 3000);
        cCanvas.width = cw;
        cCanvas.height = ch;
        const cctx = cCanvas.getContext('2d');
        if (!cctx) throw new Error('표지 캔버스 생성 실패');
        cctx.fillStyle = '#FFFFFF';
        cctx.fillRect(0, 0, cw, ch);
        cctx.drawImage(loadedImg, 0, 0, cw, ch);

        const coverDataUrl = cCanvas.toDataURL('image/jpeg', 0.94);
        cCanvas.width = 0;
        cCanvas.height = 0;

        const bytes = dataUrlToBytes(coverDataUrl);
        const sha256 = await sha256Hex(bytes);

        if (expectedToken !== undefined && runTokenRef.current !== expectedToken) return null;

        const artifact: QCCoverArtifact = {
          status: 'done',
          fileName,
          dataUrl: coverDataUrl,
          bytes,
          sha256,
          width: cw,
          height: ch,
          byteSize: bytes.length,
        };
        setCoverArtifact(artifact);
        return artifact;
      } catch (err: any) {
        if (expectedToken !== undefined && runTokenRef.current !== expectedToken) return null;
        const failed: QCCoverArtifact = {
          status: 'error',
          fileName,
          errorMsg: err?.message || '표지 이미지 준비 실패',
        };
        setCoverArtifact(failed);
        return failed;
      }
    },
    [themeName]
  );

  // Build & audit A4 Printable Sheets directly from exact verified PNGs (and stamp SHA-256 signature)
  const buildAndAuditA4Sheets = useCallback(
    async (sourceItemsOverride?: QCStickerItem[], expectedToken?: number): Promise<QCSheetPreview[]> => {
      const list = sourceItemsOverride ?? items;
      const readyItems = list.filter((it) => !it.excluded && it.status === 'done' && it.finalDataUrl && it.sha256);
      if (readyItems.length === 0) return [];

      const signature = computeActiveSignature(list);
      setIsBuildingA4(true);
      setA4Verified(false);
      setHumanVerified(false);
      setLastZipReport(null);
      setZipErrorState(null);

      try {
        const processedStickers = readyItems.map((it) => ({
          ...it.design,
          processedTransparentDataUrl: it.finalDataUrl,
        }));

        const rawBundleTitle =
          readyItems[0]?.design?.title ||
          readyItems[0]?.design?.topic ||
          sessionName ||
          '';

        const { transparentPages, whitePages } = await generateA4StickerSheetsPair(processedStickers, {
          pageSize: 20,
          title: rawBundleTitle,
          subType: subType || readyItems[0]?.design?.sticker_sub || '',
        });

        if (expectedToken !== undefined && runTokenRef.current !== expectedToken) return [];

        const built: QCSheetPreview[] = [];
        for (let p = 0; p < transparentPages.length; p++) {
          const suffix = transparentPages.length > 1 ? `_Sheet${p + 1}` : '';
          const dataUrl = transparentPages[p];
          const bytes = dataUrlToBytes(dataUrl);
          const sha256 = await sha256Hex(bytes);
          const qc = await analyzePngDataUrlForSilhouette(dataUrl, {
            hasDieCutBorder: borderPreset !== 'none',
            has300Dpi: true,
            previewSize: 1800,
          });
          built.push({
            name: `00_A4_Printable${suffix}_Transparent_For_Cricut.png`,
            dataUrl,
            bytes,
            sha256,
            qc,
            isWhite: false,
          });
        }

        for (let p = 0; p < whitePages.length; p++) {
          const suffix = whitePages.length > 1 ? `_Sheet${p + 1}` : '';
          const dataUrl = whitePages[p];
          const bytes = dataUrlToBytes(dataUrl);
          const sha256 = await sha256Hex(bytes);
          built.push({
            name: `00_A4_Printable${suffix}_White_For_Home_Printers_300DPI.jpg`,
            dataUrl,
            bytes,
            sha256,
            isWhite: true,
          });
        }

        if (expectedToken !== undefined && runTokenRef.current !== expectedToken) return [];

        setA4Sheets(built);
        setA4SourceSignature(signature);
        return built;
      } finally {
        if (expectedToken === undefined || runTokenRef.current === expectedToken) {
          setIsBuildingA4(false);
        }
      }
    },
    [items, sessionName, subType, borderPreset]
  );

  // Initialize & run full batch audit whenever modal opens
  const runFullAudit = useCallback(
    async (sourceDesigns: any[], presetOverride?: BorderPreset, bgOverride?: BgStrength, resOverride?: number) => {
      const token = ++runTokenRef.current;
      setHumanVerified(false);
      setCoverVerified(false);
      setA4Verified(false);
      setLastZipReport(null);
      setZipErrorState(null);
      setA4Sheets([]);
      setA4SourceSignature('');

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

      // Default to cover tab if cover exists? Keep stickers tab visible while cover loads in background
      // and highlight Step 1 (Cover) in the step bar!
      const coverPromise = cover ? buildCoverArtifact(cover, token) : Promise.resolve(null);
      if (!cover) {
        setCoverArtifact(null);
        setCoverVerified(true); // No cover in pack -> Step 1 auto-satisfied
      }

      const initialItems: QCStickerItem[] = stickersOnly.map((d, idx) => {
        const versionTs = d.updated_at ? new Date(d.updated_at).getTime() : d.created_at ? new Date(d.created_at).getTime() : '';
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

      const completedItems: QCStickerItem[] = [...initialItems];

      for (let i = 0; i < initialItems.length; i++) {
        if (runTokenRef.current !== token) return;

        const item = initialItems[i];
        setItems((prev) => prev.map((it) => (it.id === item.id ? { ...it, status: 'processing' } : it)));

        await new Promise((r) => setTimeout(r, 12));
        if (runTokenRef.current !== token) return;

        try {
          if (!item.rawUrl) throw new Error('이미지 URL 없음');
          const result = await processStickerPNGWithQC(item.rawUrl, opts);
          if (runTokenRef.current !== token) return;

          const sha256 = await sha256Hex(result.bytes);
          if (runTokenRef.current !== token) return;

          const doneItem: QCStickerItem = {
            ...item,
            status: 'done',
            finalDataUrl: result.dataUrl,
            finalBytes: result.bytes,
            sha256,
            qc: result.qc,
          };
          completedItems[i] = doneItem;

          setItems((prev) => prev.map((it) => (it.id === item.id ? doneItem : it)));
        } catch (err: any) {
          if (runTokenRef.current !== token) return;
          const errItem: QCStickerItem = {
            ...item,
            status: 'error',
            errorMsg: err?.message || '이미지 처리 오류',
          };
          completedItems[i] = errItem;
          setItems((prev) => prev.map((it) => (it.id === item.id ? errItem : it)));
        }

        setAuditProgress({ current: i + 1, total: initialItems.length });
      }

      await coverPromise;

      if (runTokenRef.current === token) {
        setIsAuditing(false);
        // Automatically pre-build A4 sheets from the exact audited PNGs so they are immediately ready to inspect!
        const hasDone = completedItems.some((it) => !it.excluded && it.status === 'done' && it.finalDataUrl);
        if (hasDone) {
          buildAndAuditA4Sheets(completedItems, token).catch((e) => {
            console.warn('Auto A4 sheet build warn:', e);
          });
        }
      }
    },
    [borderPreset, bgStrength, targetRes, themeName, isCoverFn, buildCoverArtifact, buildAndAuditA4Sheets]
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

  // Invalidate A4 sheets & human sign-off whenever any individual sticker is modified/excluded
  const invalidateA4AndSignOff = () => {
    setA4Sheets([]);
    setA4SourceSignature('');
    setA4Verified(false);
    setHumanVerified(false);
    setLastZipReport(null);
    setZipErrorState(null);
  };

  // Reprocess a single sticker with custom settings (strictly invalidates A4 sheets & recomputes SHA-256!)
  const reprocessSingleItem = async (
    itemId: string,
    override: { tolerance?: number; borderRatio?: number }
  ) => {
    const target = items.find((i) => i.id === itemId);
    if (!target || !target.rawUrl) return;

    invalidateA4AndSignOff();
    setItems((prev) =>
      prev.map((it) => (it.id === itemId ? { ...it, status: 'processing', visuallyChecked: false } : it))
    );

    try {
      const opts = buildOptions(override.tolerance, override.borderRatio);
      const result = await processStickerPNGWithQC(target.rawUrl, opts);
      const sha256 = await sha256Hex(result.bytes);
      setItems((prev) =>
        prev.map((it) =>
          it.id === itemId
            ? {
                ...it,
                status: 'done',
                finalDataUrl: result.dataUrl,
                finalBytes: result.bytes,
                sha256,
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

  // Helper to download a single already-audited byte array for direct testing
  const downloadBytesDirectly = (bytes: Uint8Array, fileName: string, mimeType: string) => {
    const blob = new Blob([new Uint8Array(bytes)], { type: mimeType });
    const url = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      a.remove();
      window.URL.revokeObjectURL(url);
    }, 30000);
  };

  const downloadSingleVerifiedPNG = (item: QCStickerItem) => {
    if (!item.finalBytes) return;
    downloadBytesDirectly(item.finalBytes, item.fileName, 'image/png');
  };

  const openCoverInNewWindow = () => {
    if (!coverArtifact?.dataUrl) return;
    const opened = openHighResInspectorWindow({
      title: `Part 1 마스터 표지 — ${themeName}`,
      fileName: coverArtifact.fileName,
      meta: `${coverArtifact.width || 3000}×${coverArtifact.height || 3000}px · ${((coverArtifact.byteSize || 0) / (1024 * 1024)).toFixed(2)}MB · SHA:${coverArtifact.sha256?.slice(0, 10) || ''}`,
      defaultMode: 'white',
      sources: {
        white: coverArtifact.dataUrl,
      },
      downloadUrl: coverArtifact.dataUrl,
    });
    if (!opened) {
      alert('브라우저에서 새 창 팝업이 차단되었습니다. 팝업 허용 후 다시 클릭해 주세요.');
    }
  };

  const openStickerInNewWindow = (item: QCStickerItem, preferredMode?: 'cutline' | 'dark' | 'white' | 'original') => {
    if (item.status !== 'done' || !item.finalDataUrl) return;
    markItemChecked(item.id, true);
    const opened = openHighResInspectorWindow({
      title: `#${String(item.index).padStart(2, '0')} ${item.title}`,
      fileName: item.fileName,
      meta: `${item.qc?.width || targetRes}×${item.qc?.height || targetRes}px · 300 DPI · 컷라인 ${item.qc?.cutContourCount ?? '-'}개 · 잡티 ${item.qc?.straySpeckleCount ?? '-'}개 · Fuzzy ${item.qc?.fuzzyEdgeRatio ?? '-'}% · ${((item.finalBytes?.length || 0) / 1024).toFixed(0)}KB · SHA:${item.sha256?.slice(0, 10) || ''}`,
      defaultMode: preferredMode || (viewMode === 'dark' ? 'dark' : 'cutline'),
      sources: {
        cutline: item.qc?.cutLinePreviewDataUrl || item.finalDataUrl,
        dark: item.finalDataUrl,
        white: item.finalDataUrl,
        original: item.rawUrl,
      },
      downloadUrl: item.finalDataUrl,
    });
    if (!opened) {
      // Fallback to in-modal lightbox if browser blocked popups
      setZoomItemId(item.id);
      setZoomView(preferredMode || (viewMode === 'dark' ? 'dark' : 'cutline'));
    }
  };

  const openA4SheetInNewWindow = (sheet: QCSheetPreview) => {
    const opened = openHighResInspectorWindow({
      title: `A4 인쇄용 시트 — ${sheet.name}`,
      fileName: sheet.name,
      meta: `${(sheet.bytes.length / (1024 * 1024)).toFixed(2)}MB · SHA:${sheet.sha256.slice(0, 10)}${sheet.qc ? ` · 컷라인 ${sheet.qc.cutContourCount}개 · 잡티 ${sheet.qc.straySpeckleCount}개 · Fuzzy ${sheet.qc.fuzzyEdgeRatio}%` : ' · 300 DPI 화이트 시트'}`,
      defaultMode: sheet.isWhite ? 'white' : 'cutline',
      sources: sheet.isWhite
        ? { white: sheet.dataUrl }
        : {
            cutline: sheet.qc?.cutLinePreviewDataUrl || sheet.dataUrl,
            dark: sheet.dataUrl,
            white: sheet.dataUrl,
          },
      downloadUrl: sheet.dataUrl,
    });
    if (!opened) {
      alert('브라우저에서 새 창 팝업이 차단되었습니다. 팝업 허용 후 다시 클릭해 주세요.');
    }
  };

  // Compute live audit stats
  const activeItems = items.filter((it) => !it.excluded);
  const doneItems = activeItems.filter((it) => it.status === 'done' && it.qc && it.finalBytes && it.sha256);
  const passCount = doneItems.filter((it) => it.qc?.status === 'pass').length;
  const warnCount = doneItems.filter((it) => it.qc?.status === 'warn').length;
  const failCount =
    doneItems.filter((it) => it.qc?.status === 'fail').length +
    activeItems.filter((it) => it.status === 'error').length;
  const totalSpeckles = doneItems.reduce((acc, it) => acc + (it.qc?.straySpeckleCount || 0), 0);
  const maxFuzzy = doneItems.reduce((acc, it) => Math.max(acc, it.qc?.fuzzyEdgeRatio || 0), 0);
  const totalPngMB = activeItems.reduce((acc, it) => acc + (it.finalBytes?.length || 0), 0) / (1024 * 1024);
  const visuallyCheckedCount = activeItems.filter((it) => it.visuallyChecked && it.status === 'done').length;
  const allVisuallyChecked = activeItems.length > 0 && visuallyCheckedCount === activeItems.length;

  const currentActiveSignature = computeActiveSignature(items);
  const isA4Fresh =
    a4Sheets.length > 0 &&
    Boolean(a4SourceSignature) &&
    a4SourceSignature === currentActiveSignature;

  const isCoverReady = !coverDesign || (coverArtifact?.status === 'done' && Boolean(coverArtifact.bytes) && Boolean(coverArtifact.sha256));
  const isStep1Done = !coverDesign || (isCoverReady && coverVerified);
  const isStep2Done = !isAuditing && activeItems.length > 0 && doneItems.length === activeItems.length && failCount === 0 && allVisuallyChecked;
  const isStep3Done = !isBuildingA4 && isA4Fresh && a4Verified;
  const canSignOff = isStep1Done && isStep2Done && isStep3Done && !isAuditing && !isBuildingA4 && !isPackagingZip;

  // Auto-uncheck humanVerified if any precondition becomes false
  useEffect(() => {
    if (!canSignOff && humanVerified) {
      setHumanVerified(false);
    }
  }, [canSignOff, humanVerified]);

  // Final Verified ZIP Packaging — ZERO re-fetch, ZERO silent re-processing, 100% SHA-256 round-trip verified!
  const handleDownloadVerifiedZip = async () => {
    setZipErrorState(null);

    if (!canSignOff || !humanVerified) {
      alert('표지 확인, 개별 PNG 전체 확인(불량 0건), 최신 A4 시트 확인 및 하단 서명을 모두 완료해 주세요.');
      return;
    }

    const verifiedActiveItems = items.filter(
      (it) => !it.excluded && it.status === 'done' && it.finalBytes && it.sha256
    );
    if (verifiedActiveItems.length === 0) {
      alert('압축할 통과된 스티커 PNG가 없습니다.');
      return;
    }

    if (coverDesign && (!coverArtifact || coverArtifact.status !== 'done' || !coverArtifact.bytes || !coverArtifact.sha256)) {
      setZipErrorState({ message: '마스터 표지가 정상 로드되지 않아 ZIP 발급을 차단했습니다. 표지 탭에서 다시 불러와 확인해 주세요.' });
      return;
    }

    if (!isA4Fresh || a4Sheets.length === 0) {
      setZipErrorState({ message: '개별 스티커가 변경되어 A4 시트가 최신 상태가 아닙니다. A4 시트 탭에서 새로 생성·확인해 주세요.' });
      return;
    }

    setIsPackagingZip(true);
    setZipProgressMsg('검수 완료된 바이트 그대로 ZIP 압축 & SHA-256 역검증 준비 중...');

    try {
      // 1. ZERO network fetch & ZERO canvas redraw: use ONLY the exact screen-verified bytes + SHA-256!
      const coverEntry: ExpectedZipEntry | null =
        coverArtifact?.status === 'done' && coverArtifact.bytes && coverArtifact.sha256
          ? {
              fileName: coverArtifact.fileName,
              bytes: coverArtifact.bytes,
              sha256: coverArtifact.sha256,
              require300DpiPng: false,
            }
          : null;

      const stickerEntries: ExpectedZipEntry[] = verifiedActiveItems.map((it, idx) => ({
        fileName: `${String(idx + 1).padStart(2, '0')}_${themeName}_Sticker_300DPI.png`,
        bytes: it.finalBytes!,
        sha256: it.sha256!,
        require300DpiPng: true,
      }));

      const printableEntries: ExpectedZipEntry[] = a4Sheets.map((s) => ({
        fileName: s.name,
        bytes: s.bytes,
        sha256: s.sha256,
        require300DpiPng: false,
      }));

      const cleanSessionName = `${themeName}_Sticker_Bundle`;

      const parts: { name: string; folderName: string; files: ExpectedZipEntry[] }[] = [];

      if (splitForEtsy && stickerEntries.length > 10) {
        if (stickerEntries.length > 20) {
          // 40-pack: Exactly 5 files (Etsy MAX 5 files compliance!)
          const p1 = [...(coverEntry ? [coverEntry] : []), ...stickerEntries.slice(0, 10)];
          parts.push({ name: `01_${themeName}_Part1_Stickers_01-10_300DPI.zip`, folderName: `${cleanSessionName}_Part1`, files: p1 });
          parts.push({ name: `02_${themeName}_Part2_Stickers_11-20_300DPI.zip`, folderName: `${cleanSessionName}_Part2`, files: stickerEntries.slice(10, 20) });
          parts.push({ name: `03_${themeName}_Part3_Stickers_21-30_300DPI.zip`, folderName: `${cleanSessionName}_Part3`, files: stickerEntries.slice(20, 30) });
          parts.push({ name: `04_${themeName}_Part4_Stickers_31-40_300DPI.zip`, folderName: `${cleanSessionName}_Part4`, files: stickerEntries.slice(30, 40) });
          parts.push({ name: `05_${themeName}_Part5_Printable_A4_Sheets_300DPI.zip`, folderName: `${cleanSessionName}_Printables`, files: printableEntries });
        } else {
          // 20-pack: Exactly 3 files (<= 5 files)
          const p1 = [...(coverEntry ? [coverEntry] : []), ...stickerEntries.slice(0, 10)];
          parts.push({ name: `01_${themeName}_Part1_Stickers_01-10_300DPI.zip`, folderName: `${cleanSessionName}_Part1`, files: p1 });
          parts.push({ name: `02_${themeName}_Part2_Stickers_11-20_300DPI.zip`, folderName: `${cleanSessionName}_Part2`, files: stickerEntries.slice(10, 20) });
          parts.push({ name: `03_${themeName}_Part3_Printable_A4_Sheets_300DPI.zip`, folderName: `${cleanSessionName}_Printables`, files: printableEntries });
        }

        if (parts.length > 5) {
          throw new Error(`Etsy 최대 5개 파일 제한 위반 (${parts.length}개 분할 감지) — 다운로드를 중단했습니다.`);
        }
      } else {
        const allFiles = [
          ...(coverEntry ? [coverEntry] : []),
          ...stickerEntries,
          ...printableEntries,
        ];
        parts.push({
          name: `${cleanSessionName}_300DPI.zip`,
          folderName: cleanSessionName,
          files: allFiles,
        });
      }

      // 2. Build ALL parts AND run full JSZip.loadAsync round-trip SHA-256 verification BEFORE downloading a single file!
      const verifiedBlobs: { name: string; blob: Blob; report: VerifiedZipPartReport }[] = [];

      for (let p = 0; p < parts.length; p++) {
        const part = parts[p];
        setZipProgressMsg(`[${p + 1}/${parts.length}] ${part.name} 압축 중...`);
        await new Promise((r) => setTimeout(r, 20));

        const partZip = new JSZip();
        const folder = partZip.folder(part.folderName);
        for (const f of part.files) {
          folder?.file(f.fileName, f.bytes);
        }

        const blob = await partZip.generateAsync({
          type: 'blob',
          compression: 'DEFLATE',
          compressionOptions: { level: 9 },
        });

        // NEVER silently mutate/reprocess bytes on >20MB! Abort cleanly so user re-audits visually at lower resolution.
        if (blob.size >= ETSY_MAX_BYTES) {
          const mb = (blob.size / (1024 * 1024)).toFixed(2);
          setZipErrorState({
            isSizeOverflow: true,
            message: `${part.name} 용량이 ${mb}MB로 Etsy 20.00MB 제한을 초과했습니다! 임의로 몰래 재변환하지 않고 다운로드를 차단했습니다. 아래 버튼으로 해상도를 1600×1600으로 낮춰 다시 눈으로 검수한 뒤 다운로드해 주세요.`,
          });
          return;
        }

        setZipProgressMsg(`[${p + 1}/${parts.length}] ${part.name} 메모리 자동 압축해제 & SHA-256 바이트 일치 검증 중...`);
        await new Promise((r) => setTimeout(r, 20));

        const check = await verifyZipBlobIntegrity(blob, part.folderName, part.files, ETSY_MAX_BYTES);
        if (!check.ok) {
          setZipErrorState({
            message: `ZIP 무결성 자동 역검증 실패 (${part.name}): ${check.errors.join(' / ')} — 다운로드를 전면 차단했습니다.`,
          });
          return;
        }

        verifiedBlobs.push({
          name: part.name,
          blob,
          report: {
            name: part.name,
            mb: check.mb,
            ok: true,
            fileCount: check.verifiedFileCount,
            partSha256: check.partSha256,
          },
        });
      }

      // 3. ALL parts passed 100% round-trip SHA-256 verification -> NOW trigger downloads!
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

      const zipReport: VerifiedZipPartReport[] = [];
      for (let i = 0; i < verifiedBlobs.length; i++) {
        const vb = verifiedBlobs[i];
        setZipProgressMsg(`[다운로드 ${i + 1}/${verifiedBlobs.length}] 검증 통과 ZIP 발급 중: ${vb.name}`);
        zipReport.push(vb.report);
        triggerDownload(vb.blob, vb.name);
        if (i < verifiedBlobs.length - 1) {
          await new Promise((r) => setTimeout(r, 1200));
        }
      }

      setLastZipReport(zipReport);
      onExportCompleted?.({
        partCount: zipReport.length,
        parts: zipReport.map((r) => ({ name: r.name, mb: `${r.mb} MB` })),
      });
    } catch (err: any) {
      console.error('Verified ZIP export failed:', err);
      setZipErrorState({ message: err?.message || 'ZIP 패키징 중 오류가 발생했습니다.' });
    } finally {
      setIsPackagingZip(false);
      setZipProgressMsg('');
    }
  };

  if (!isOpen) return null;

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

  // Preview planned Etsy ZIP part breakdown before packaging (uses exact coverArtifact & a4Sheets bytes!)
  const plannedParts: { label: string; estMB: number }[] = [];
  if (splitForEtsy && activeItems.length > 10) {
    const chunkSize = 10;
    const stickerParts = activeItems.length > 20 ? 4 : 2;
    const coverMB = coverArtifact?.byteSize ? coverArtifact.byteSize / (1024 * 1024) : (coverDesign ? 1.2 : 0);
    for (let p = 0; p < stickerParts; p++) {
      const slice = activeItems.slice(p * chunkSize, (p + 1) * chunkSize);
      const mb = slice.reduce((acc, it) => acc + (it.finalBytes?.length || 0), 0) / (1024 * 1024) + (p === 0 && coverDesign ? coverMB : 0);
      plannedParts.push({
        label: `Part ${p + 1} (${p === 0 && coverDesign ? '표지+' : ''}${p * chunkSize + 1}~${p * chunkSize + slice.length})`,
        estMB: Number(mb.toFixed(1)),
      });
    }
    const sheetsMB = isA4Fresh ? a4Sheets.reduce((a, s) => a + s.bytes.length, 0) / (1024 * 1024) : (activeItems.length > 20 ? 9.5 : 5.0);
    plannedParts.push({ label: `Part ${stickerParts + 1} (A4 시트)`, estMB: Number(sheetsMB.toFixed(1)) });
  } else if (activeItems.length > 0) {
    const coverMB = coverArtifact?.byteSize ? coverArtifact.byteSize / (1024 * 1024) : 0;
    const sheetsMB = isA4Fresh ? a4Sheets.reduce((a, s) => a + s.bytes.length, 0) / (1024 * 1024) : 5.0;
    plannedParts.push({ label: `단일 ZIP (${activeItems.length}종+A4)`, estMB: Number((totalPngMB + coverMB + sheetsMB).toFixed(1)) });
  }

  const displayedItems =
    filterMode === 'issues'
      ? items.filter((it) => it.status === 'error' || it.qc?.status === 'fail' || it.qc?.status === 'warn')
      : items;

  const zoomedItem = zoomItemId ? items.find((i) => i.id === zoomItemId) || null : null;

  // Compute remaining steps guidance so the user always knows what is needed to unlock ZIP
  const remainingSteps: { label: string; action: () => void }[] = [];
  if (!isStep1Done) {
    remainingSteps.push({ label: '① 표지 검수·확인', action: () => setActiveSection('cover') });
  }
  if (!isStep2Done) {
    remainingSteps.push({
      label: failCount > 0 ? `② 불량 ${failCount}건 해결/제외` : `② 개별 PNG 확인 (${visuallyCheckedCount}/${activeItems.length})`,
      action: () => {
        setActiveSection('stickers');
        if (failCount > 0) setFilterMode('issues');
      },
    });
  }
  if (!isStep3Done) {
    remainingSteps.push({
      label: !isA4Fresh ? '③ 최신 A4 시트 생성·확인' : '③ A4 시트 육안 확인',
      action: () => {
        setActiveSection('sheets');
        if (!isA4Fresh && !isBuildingA4 && !isAuditing) {
          buildAndAuditA4Sheets();
        }
      },
    });
  }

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
                🛡️ 화면=ZIP 100% SHA-256 일치 보증 게이트
              </span>
              <span className="text-[11px] text-emerald-300 font-mono hidden sm:inline">
                무재가공 · 자동 압축해제 역검증 · 300 DPI
              </span>
            </div>
            <h2 className="text-sm sm:text-lg font-black text-white mt-1 truncate">
              🔍 최종 ZIP 전수검사 — {sessionName} ({coverDesign ? '표지1+' : ''}{activeItems.length}종+A4)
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
          {isAuditing ? (
            <div className="bg-indigo-950/70 border border-indigo-500/40 rounded-xl p-3">
              <div className="flex items-center justify-between text-xs sm:text-sm font-bold text-indigo-200 mb-1.5">
                <span className="flex items-center gap-2">
                  <span className="animate-spin inline-block">⚙️</span>
                  <span>
                    실제 ZIP용 표지 + 300 DPI 투명 PNG 변환 · SHA-256 해시 고정 중 ({auditProgress.current}/{auditProgress.total})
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
                <div className="text-[10px] text-rose-300 font-bold">❌ 불량 (FAIL · 차단)</div>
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
                <div className="text-[10px] text-slate-300 font-bold">🔐 PNG 합계 / 해시</div>
                <div className="text-xs sm:text-sm font-black text-sky-300 mt-0.5">
                  {totalPngMB.toFixed(1)}MB · SHA-256 ✓
                </div>
              </div>
            </div>
          )}

          {/* Toolbar: Re-processing Presets & Section Tabs */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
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
                <option value={2000}>📐 2000×2000 (고해상도)</option>
                <option value={1800}>📐 1800×1800 (고화질·여유)</option>
                <option value={1600}>📐 1600×1600 (권장·20MB안전)</option>
                <option value={1500}>📐 1500×1500 (5인치·20MB확실)</option>
                <option value={1400}>📐 1400×1400 (초경량·15MB이하)</option>
                <option value={2400}>📐 2400×2400 (초고해상도)</option>
              </select>

              <button
                onClick={() => runFullAudit(packDesigns, borderPreset, bgStrength, targetRes)}
                disabled={isAuditing || isPackagingZip}
                className="bg-indigo-600 hover:bg-indigo-500 disabled:bg-slate-700 text-white text-[11px] sm:text-xs font-black px-3 py-1.5 rounded-lg cursor-pointer shadow-xs transition-colors"
              >
                🔄 설정 적용해 전체 재검사
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <div className="inline-flex rounded-lg bg-slate-800 p-0.5 border border-slate-700">
                {coverDesign && (
                  <button
                    onClick={() => setActiveSection('cover')}
                    className={`px-2.5 py-1 rounded-md text-[11px] font-bold cursor-pointer transition-colors ${
                      activeSection === 'cover' ? 'bg-teal-600 text-white' : 'text-slate-300 hover:text-white'
                    }`}
                  >
                    🖼️ 표지 {isStep1Done ? '✓' : '!'}
                  </button>
                )}
                <button
                  onClick={() => setActiveSection('stickers')}
                  className={`px-2.5 py-1 rounded-md text-[11px] font-bold cursor-pointer transition-colors ${
                    activeSection === 'stickers' ? 'bg-teal-600 text-white' : 'text-slate-300 hover:text-white'
                  }`}
                >
                  개별 PNG ({activeItems.length}) {isStep2Done ? '✓' : ''}
                </button>
                <button
                  onClick={() => {
                    setActiveSection('sheets');
                    if (!isA4Fresh && !isBuildingA4 && !isAuditing) {
                      buildAndAuditA4Sheets();
                    }
                  }}
                  className={`px-2.5 py-1 rounded-md text-[11px] font-bold cursor-pointer transition-colors ${
                    activeSection === 'sheets' ? 'bg-teal-600 text-white' : 'text-slate-300 hover:text-white'
                  }`}
                >
                  🖨️ A4 시트 {isStep3Done ? '✓' : !isA4Fresh ? '!' : ''}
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

        {/* ================= MAIN SCROLLABLE AUDIT AREA ================= */}
        <div className="flex-1 overflow-y-auto p-3.5 sm:p-5 bg-slate-950/60">
          {/* Unified 4-Step Verification Progress Bar */}
          <div className="mb-3 bg-slate-800/90 border border-slate-700 rounded-xl px-3.5 py-2.5 text-[11px] sm:text-xs text-slate-200 flex flex-col lg:flex-row lg:items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
              {coverDesign && (
                <>
                  <button
                    onClick={() => setActiveSection('cover')}
                    className={`px-2 py-0.5 rounded-full font-black text-[10.5px] cursor-pointer transition-colors ${
                      isStep1Done
                        ? 'bg-emerald-600 text-white'
                        : activeSection === 'cover'
                        ? 'bg-indigo-600 text-white ring-2 ring-indigo-300/60'
                        : 'bg-amber-600 hover:bg-amber-500 text-white'
                    }`}
                  >
                    ① 표지 확인 {isStep1Done ? '✓' : '(필수)'}
                  </button>
                  <span className="text-slate-500">➔</span>
                </>
              )}
              <button
                onClick={() => setActiveSection('stickers')}
                className={`px-2 py-0.5 rounded-full font-black text-[10.5px] cursor-pointer transition-colors ${
                  isStep2Done
                    ? 'bg-emerald-600 text-white'
                    : activeSection === 'stickers'
                    ? 'bg-indigo-600 text-white ring-2 ring-indigo-300/60'
                    : 'bg-slate-700 hover:bg-slate-600 text-slate-200'
                }`}
              >
                ② 개별 PNG ({visuallyCheckedCount}/{activeItems.length}){failCount > 0 ? ` · 불량${failCount}` : ''}
              </button>
              <span className="text-slate-500">➔</span>
              <button
                onClick={() => {
                  setActiveSection('sheets');
                  if (!isA4Fresh && !isBuildingA4 && !isAuditing) buildAndAuditA4Sheets();
                }}
                className={`px-2 py-0.5 rounded-full font-black text-[10.5px] cursor-pointer transition-colors ${
                  isStep3Done
                    ? 'bg-emerald-600 text-white'
                    : activeSection === 'sheets'
                    ? 'bg-indigo-600 text-white ring-2 ring-indigo-300/60'
                    : isA4Fresh
                    ? 'bg-amber-600 hover:bg-amber-500 text-white'
                    : 'bg-slate-700 hover:bg-slate-600 text-slate-200'
                }`}
              >
                ③ A4 시트 {isStep3Done ? `(${a4Sheets.length}장 ✓)` : isBuildingA4 ? '(생성중...)' : isA4Fresh ? `(${a4Sheets.length}장 확인필요)` : '(생성필요)'}
              </button>
              <span className="text-slate-500">➔</span>
              <span className={`px-2 py-0.5 rounded-full font-black text-[10.5px] ${humanVerified ? 'bg-emerald-600 text-white' : 'bg-slate-700 text-slate-300'}`}>
                ④ 서명 & SHA-256 역검증 ZIP
              </span>
            </div>

            {activeSection === 'stickers' && (
              <div className="flex items-center gap-2 shrink-0">
                <span className="text-[11px] text-rose-300 hidden xl:inline">
                  🔴 빨간선 = 실루엣 컷라인 · 이미지 클릭 시 새창으로 크게 열림
                </span>
                <button
                  onClick={markAllChecked}
                  disabled={isAuditing || doneItems.length === 0}
                  className="bg-emerald-700 hover:bg-emerald-600 disabled:bg-slate-700 text-white text-[11px] font-black px-2.5 py-1 rounded-lg cursor-pointer transition-colors"
                >
                  ✅ 개별 PNG 전체 육안확인 완료
                </button>
              </div>
            )}
          </div>

          {/* ================= TAB 1: MASTER COVER AUDIT SECTION ================= */}
          {activeSection === 'cover' ? (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 bg-slate-800/80 border border-slate-700 rounded-xl p-3">
                <div className="text-xs text-slate-200">
                  <strong>🖼️ Part 1 마스터 표지 실물 전수검사</strong> — 아래 보이는 표지 이미지의 <strong>정확한 JPG 바이트</strong>가 추가 재요청 없이 Part 1 ZIP에 그대로 압축됩니다. 숫자(예: 40+ / 20+)와 텍스트가 맞는지 확인해 주세요.
                </div>
                <div className="flex items-center gap-2 flex-wrap">
                  <button
                    onClick={() => coverDesign && buildCoverArtifact(coverDesign)}
                    disabled={coverArtifact?.status === 'loading' || isPackagingZip}
                    className="bg-slate-700 hover:bg-slate-600 text-white text-xs font-bold px-3 py-1.5 rounded-lg cursor-pointer"
                  >
                    🔄 표지 다시 불러오기
                  </button>
                  {coverArtifact?.dataUrl && (
                    <button
                      onClick={openCoverInNewWindow}
                      className="bg-sky-700 hover:bg-sky-600 text-white text-xs font-black px-3 py-1.5 rounded-lg cursor-pointer"
                    >
                      🔗 새창 크게보기
                    </button>
                  )}
                  {coverArtifact?.bytes && (
                    <button
                      onClick={() => downloadBytesDirectly(coverArtifact.bytes!, coverArtifact.fileName, 'image/jpeg')}
                      className="bg-teal-800 hover:bg-teal-700 text-teal-100 text-xs font-bold px-3 py-1.5 rounded-lg cursor-pointer"
                    >
                      📥 표지 JPG 1장 테스트
                    </button>
                  )}
                  <button
                    onClick={() => setCoverVerified((v) => !v)}
                    disabled={coverArtifact?.status !== 'done'}
                    className={`text-xs font-black px-3.5 py-1.5 rounded-lg cursor-pointer transition-colors disabled:opacity-40 ${
                      coverVerified
                        ? 'bg-emerald-600 hover:bg-emerald-500 text-white'
                        : 'bg-amber-500 hover:bg-amber-400 text-slate-950'
                    }`}
                  >
                    {coverVerified ? '✅ 표지 육안 확인 완료 ✓' : '👁️ 이 표지로 ZIP 압축 확인'}
                  </button>
                </div>
              </div>

              {coverArtifact?.status === 'loading' ? (
                <div className="py-20 text-center text-slate-300 text-sm font-bold">
                  <span className="animate-spin inline-block text-2xl mb-2">⚙️</span>
                  <p>ZIP에 들어갈 최종 3000×3000 마스터 표지 JPG 바이트를 준비하고 SHA-256 해시를 고정 중입니다...</p>
                </div>
              ) : coverArtifact?.status === 'error' ? (
                <div className="py-16 text-center bg-rose-950/50 border border-rose-500/60 rounded-xl p-6 space-y-3">
                  <p className="text-rose-300 text-sm font-black">❌ 마스터 표지 로드 실패 — 표지가 누락된 ZIP 생성을 차단했습니다.</p>
                  <p className="text-rose-200 text-xs">{coverArtifact.errorMsg}</p>
                  <button
                    onClick={() => coverDesign && buildCoverArtifact(coverDesign)}
                    className="bg-rose-600 hover:bg-rose-500 text-white text-xs font-black px-4 py-2 rounded-lg cursor-pointer"
                  >
                    🔄 표지 다시 불러오기
                  </button>
                </div>
              ) : coverArtifact?.dataUrl ? (
                <div className="bg-slate-900 border border-slate-700 rounded-xl overflow-hidden max-w-2xl mx-auto">
                  <div className="px-3.5 py-2.5 bg-slate-800 border-b border-slate-700 flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-black text-white truncate">{coverArtifact.fileName}</span>
                    <span className="text-[11px] font-mono text-sky-300">
                      {coverArtifact.width}×{coverArtifact.height}px · {((coverArtifact.byteSize || 0) / (1024 * 1024)).toFixed(2)} MB · SHA:{coverArtifact.sha256?.slice(0, 10)}
                    </span>
                  </div>
                  <div
                    onClick={openCoverInNewWindow}
                    className="p-4 bg-white flex items-center justify-center relative group cursor-zoom-in"
                    title="클릭하면 새 창에서 3000×3000 원본 크기로 크게 확인합니다"
                  >
                    <img
                      src={coverArtifact.dataUrl}
                      alt={coverArtifact.fileName}
                      className="max-h-[540px] w-auto object-contain rounded border border-slate-200 shadow-sm group-hover:opacity-95 transition-opacity"
                    />
                    <span className="absolute bottom-6 right-6 bg-slate-900/85 text-white text-xs font-black px-3 py-1.5 rounded-lg shadow-lg border border-slate-600">
                      🔗 클릭 시 새창 크게보기 (100% 원본)
                    </span>
                  </div>
                  <div className="px-4 py-3 bg-slate-900 border-t border-slate-800 flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs text-slate-300">
                      🔐 표지 타이틀 숫자·배경(#FFFFFF)을 확인하셨다면 우측 버튼을 눌러 다음 단계로 진행하세요.
                    </span>
                    <button
                      onClick={() => {
                        setCoverVerified(true);
                        if (!isStep2Done) setActiveSection('stickers');
                        else if (!isStep3Done) setActiveSection('sheets');
                      }}
                      className="bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-black px-4 py-2 rounded-lg cursor-pointer"
                    >
                      ✅ 표지 이상 없음 → 다음 단계
                    </button>
                  </div>
                </div>
              ) : null}
            </div>
          ) : activeSection === 'stickers' ? (
            /* ================= TAB 2: INDIVIDUAL PNG AUDIT GRID ================= */
            <>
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

                        {/* Preview Canvas Box — Click opens full-resolution inspector in a new window! */}
                        <div
                          onClick={() => {
                            if (item.status === 'done') {
                              openStickerInNewWindow(item);
                            }
                          }}
                          title="클릭하면 새 창에서 원본 크기로 크게 검증합니다"
                          className="relative aspect-square w-full cursor-zoom-in overflow-hidden flex items-center justify-center group"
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
                                <span>
                                  {(item.qc.byteSize / 1024).toFixed(0)}KB{item.sha256 ? ` · ${item.sha256.slice(0, 6)}` : ''}
                                </span>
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
                              onClick={() => openStickerInNewWindow(item)}
                              disabled={item.status !== 'done'}
                              className="bg-sky-700 hover:bg-sky-600 text-white font-black py-1 px-1.5 rounded-md text-[10px] cursor-pointer disabled:opacity-40"
                              title="새 창으로 고화질 원본 크기(100~200% 확대 + 컷라인 전환)를 엽니다"
                            >
                              🔗 새창 크게
                            </button>
                            <button
                              onClick={() => {
                                markItemChecked(item.id, true);
                                setZoomItemId(item.id);
                                setZoomView('cutline');
                              }}
                              disabled={item.status !== 'done'}
                              className="bg-slate-800 hover:bg-slate-700 text-slate-200 font-bold py-1 px-1.5 rounded-md text-[10px] cursor-pointer disabled:opacity-40"
                              title="현재 모달 안에서 확대 및 보더/노이즈 재처리"
                            >
                              🔬 보정확대
                            </button>
                            <button
                              onClick={() => downloadSingleVerifiedPNG(item)}
                              disabled={item.status !== 'done'}
                              className="col-span-2 bg-teal-900/70 hover:bg-teal-800 text-teal-200 font-bold py-1 px-1.5 rounded-md text-[10px] cursor-pointer disabled:opacity-40"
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
                                invalidateA4AndSignOff();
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
            /* ================= TAB 3: A4 SHEETS AUDIT SECTION ================= */
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 bg-slate-800/80 border border-slate-700 rounded-xl p-3">
                <div className="text-xs text-slate-200">
                  <strong>🖨️ A4 인쇄용 시트 전수검사</strong> — 방금 검수된 최신 PNG({activeItems.length}종)로만 생성된 시트이며, 이 화면의 정확한 바이트가 그대로 Part 5 ZIP에 들어갑니다.
                </div>
                <div className="flex items-center gap-2 flex-wrap">
                  <button
                    onClick={() => buildAndAuditA4Sheets()}
                    disabled={isBuildingA4 || isAuditing}
                    className="bg-slate-700 hover:bg-slate-600 disabled:bg-slate-800 text-white text-xs font-bold px-3 py-1.5 rounded-lg cursor-pointer"
                  >
                    {isBuildingA4 ? '⏳ A4 시트 생성 & 해시 고정 중...' : '🔄 A4 시트 새로 생성'}
                  </button>
                  <button
                    onClick={() => setA4Verified((v) => !v)}
                    disabled={!isA4Fresh || isBuildingA4}
                    className={`text-xs font-black px-3.5 py-1.5 rounded-lg cursor-pointer transition-colors disabled:opacity-40 ${
                      a4Verified && isA4Fresh
                        ? 'bg-emerald-600 hover:bg-emerald-500 text-white'
                        : 'bg-amber-500 hover:bg-amber-400 text-slate-950'
                    }`}
                  >
                    {a4Verified && isA4Fresh ? '✅ A4 시트 육안 확인 완료 ✓' : '👁️ A4 시트 이상 없음 확인'}
                  </button>
                </div>
              </div>

              {!isA4Fresh && !isBuildingA4 && (
                <div className="bg-amber-950/60 border border-amber-500/60 rounded-xl p-4 text-xs text-amber-200 flex flex-wrap items-center justify-between gap-2">
                  <span>⚠️ 개별 PNG가 수정/제외되었거나 아직 A4 시트가 생성되지 않았습니다. 최신 PNG 기준으로 A4 시트를 생성해 주세요.</span>
                  <button
                    onClick={() => buildAndAuditA4Sheets()}
                    disabled={isAuditing}
                    className="bg-amber-500 hover:bg-amber-400 text-slate-950 font-black px-3 py-1.5 rounded-lg cursor-pointer"
                  >
                    ⚡ 최신 A4 시트 지금 생성
                  </button>
                </div>
              )}

              {isBuildingA4 ? (
                <div className="py-20 text-center text-slate-300 text-sm font-bold">
                  <span className="animate-spin inline-block text-2xl mb-2">⚙️</span>
                  <p>검수 통과된 최신 PNG들로 A4 투명/화이트 시트를 렌더링하고 SHA-256 해시를 고정 중입니다...</p>
                </div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  {a4Sheets.map((sheet, idx) => (
                    <div key={idx} className="bg-slate-900 border border-slate-700 rounded-xl overflow-hidden">
                      <div className="px-3 py-2 bg-slate-800 border-b border-slate-700 flex items-center justify-between gap-2">
                        <span className="text-xs font-black text-white truncate">{sheet.name}</span>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <span className="text-[11px] font-mono text-sky-300">
                            {(sheet.bytes.length / (1024 * 1024)).toFixed(2)}MB · {sheet.sha256.slice(0, 6)}
                          </span>
                          <button
                            onClick={() => openA4SheetInNewWindow(sheet)}
                            className="bg-sky-700 hover:bg-sky-600 text-white text-[10px] font-black px-2 py-0.5 rounded cursor-pointer"
                            title="새 창에서 A4 시트 원본 크기로 크게 확인합니다"
                          >
                            🔗 새창 크게보기
                          </button>
                          <button
                            onClick={() =>
                              downloadBytesDirectly(
                                sheet.bytes,
                                sheet.name,
                                sheet.isWhite ? 'image/jpeg' : 'image/png'
                              )
                            }
                            className="bg-teal-900/80 hover:bg-teal-800 text-teal-200 text-[10px] font-bold px-2 py-0.5 rounded cursor-pointer"
                          >
                            📥 테스트
                          </button>
                        </div>
                      </div>
                      <div
                        onClick={() => openA4SheetInNewWindow(sheet)}
                        className="p-3 bg-slate-950 flex items-center justify-center relative group cursor-zoom-in"
                        title="클릭하면 새 창에서 A4 고화질 시트를 크게 확인합니다"
                      >
                        <img
                          src={sheet.isWhite ? sheet.dataUrl : sheet.qc?.cutLinePreviewDataUrl || sheet.dataUrl}
                          alt={sheet.name}
                          className="max-h-[520px] w-auto object-contain rounded-lg border border-slate-700 group-hover:border-sky-400 transition-colors"
                        />
                        <span className="absolute bottom-5 right-5 bg-slate-900/90 text-white text-[11px] font-black px-2.5 py-1 rounded-lg shadow-lg border border-slate-600">
                          🔗 클릭 시 새창 크게보기 (100%~200% 확대)
                        </span>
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
              <strong className="text-sky-300">📦 압축 예정 구성 (Etsy 최대 5개 · 각 20MB 이하 · 무재가공):</strong>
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
              {plannedParts.some((p) => p.estMB >= 19.5) && (
                <button
                  onClick={() => {
                    const nextRes = targetRes > 1600 ? 1500 : 1400;
                    setTargetRes(nextRes);
                    runFullAudit(packDesigns, borderPreset, bgStrength, nextRes);
                  }}
                  disabled={isPackagingZip}
                  className="bg-amber-500 hover:bg-amber-400 text-slate-950 font-black px-2.5 py-0.5 rounded-md cursor-pointer text-[10.5px]"
                >
                  ⚡ 20MB 초과 예상 → {targetRes > 1600 ? '1500×1500' : '1400×1400'}으로 즉시 최적화 재검사
                </button>
              )}
            </div>
          )}

          {zipErrorState && (
            <div className="bg-rose-950/80 border border-rose-500 rounded-xl px-3.5 py-2.5 text-xs text-rose-100 flex flex-wrap items-center justify-between gap-2">
              <span className="font-bold">🛑 {zipErrorState.message}</span>
              {zipErrorState.isSizeOverflow && (
                <button
                  onClick={() => {
                    const nextRes = targetRes > 1600 ? 1500 : 1400;
                    setTargetRes(nextRes);
                    runFullAudit(packDesigns, borderPreset, bgStrength, nextRes);
                  }}
                  className="bg-amber-500 hover:bg-amber-400 text-slate-950 font-black px-3 py-1.5 rounded-lg cursor-pointer shrink-0"
                >
                  📐 {targetRes > 1600 ? '1500×1500' : '1400×1400'}으로 변경해 다시 전수검사
                </button>
              )}
            </div>
          )}

          {lastZipReport && (
            <div className="bg-emerald-950/70 border border-emerald-500/60 rounded-xl px-3 py-2 text-xs text-emerald-200 flex flex-wrap items-center gap-2">
              <strong className="text-emerald-300">
                🔐 자동 압축해제 SHA-256 역검증 100% 통과 — 화면과 바이트 완전 일치 ZIP 발급 완료 (재확인 불필요 ✓):
              </strong>
              {lastZipReport.map((r, i) => (
                <span
                  key={i}
                  className="px-2 py-0.5 rounded font-mono text-[11px] font-bold bg-emerald-900/80 text-emerald-100 border border-emerald-600/50"
                  title={`ZIP SHA-256: ${r.partSha256}`}
                >
                  Part {i + 1}: {r.mb}MB · {r.fileCount}파일 · SHA✓
                </span>
              ))}
            </div>
          )}

          {failCount > 0 && !isAuditing && (
            <div className="bg-rose-950/70 border border-rose-500/60 rounded-xl px-3 py-2 text-xs text-rose-200 font-bold">
              🚫 불량(FAIL) 스티커가 {failCount}장 있어 ZIP 발급이 잠겨 있습니다! &quot;노이즈제거: 강하게&quot; / &quot;굵은 다이컷&quot;으로 재검사하거나 해당 항목을 [제외] 또는 [그림수정] 해주세요.
            </div>
          )}

          {!isAuditing && !isBuildingA4 && remainingSteps.length > 0 && failCount === 0 && (
            <div className="bg-amber-950/50 border border-amber-500/40 rounded-xl px-3 py-1.5 text-[11px] text-amber-200 flex flex-wrap items-center gap-2">
              <span className="font-bold">🔒 ZIP 잠금 해제 전 남은 확인:</span>
              {remainingSteps.map((s, idx) => (
                <button
                  key={idx}
                  onClick={s.action}
                  className="bg-amber-500/20 hover:bg-amber-500/35 border border-amber-400/50 text-amber-100 font-black px-2 py-0.5 rounded-md cursor-pointer"
                >
                  {s.label} →
                </button>
              ))}
            </div>
          )}

          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
            <label className={`flex items-start sm:items-center gap-2.5 select-none ${canSignOff ? 'cursor-pointer' : 'opacity-50 cursor-not-allowed'}`}>
              <input
                type="checkbox"
                checked={humanVerified}
                onChange={(e) => setHumanVerified(e.target.checked)}
                disabled={!canSignOff}
                className="mt-0.5 sm:mt-0 w-4 h-4 accent-emerald-500 rounded cursor-pointer shrink-0 disabled:cursor-not-allowed"
              />
              <span className="text-xs sm:text-sm font-bold text-slate-200">
                표지 · 개별 PNG(<span className="text-rose-400">빨간 컷라인</span>) · A4 시트를 모두 육안 확인했으며, SHA-256 일치 검증 후 ZIP을 발급합니다.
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
                disabled={!canSignOff || !humanVerified || isPackagingZip || activeItems.length === 0}
                className="px-4 sm:px-5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:bg-slate-700 disabled:text-slate-400 text-white text-xs sm:text-sm font-black shadow-lg transition-all flex items-center gap-2 cursor-pointer disabled:cursor-not-allowed"
              >
                {isPackagingZip ? (
                  <>
                    <span className="animate-spin inline-block">⏳</span>
                    <span>{zipProgressMsg || 'SHA-256 역검증 & ZIP 생성 중...'}</span>
                  </>
                ) : (
                  <>
                    <span>🔐</span>
                    <span>
                      SHA-256 검증 후 {splitForEtsy && activeItems.length > 10 ? 'Etsy 분할 ' : ''}ZIP 다운로드 ({activeItems.length}종)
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
                    컷라인 {zoomedItem.qc.cutContourCount}개 · 잡티 {zoomedItem.qc.straySpeckleCount}개 · Fuzzy {zoomedItem.qc.fuzzyEdgeRatio}% · {zoomedItem.qc.width}×{zoomedItem.qc.height}px · 300 DPI · {(zoomedItem.qc.byteSize / 1024).toFixed(0)}KB{zoomedItem.sha256 ? ` · SHA:${zoomedItem.sha256.slice(0, 10)}` : ''}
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

              <div className="flex items-center gap-1.5 flex-wrap">
                <button
                  onClick={() => openStickerInNewWindow(zoomedItem, zoomView)}
                  className="bg-sky-700 hover:bg-sky-600 text-white text-[11px] font-black px-2.5 py-1 rounded-lg cursor-pointer"
                >
                  🔗 새창 크게보기
                </button>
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
                onClick={() => openStickerInNewWindow(zoomedItem, zoomView)}
                title="클릭하면 새 창에서 100%~200% 원본 크기로 크게 확인합니다"
                src={
                  zoomView === 'original'
                    ? zoomedItem.rawUrl
                    : zoomView === 'cutline'
                    ? zoomedItem.qc?.cutLinePreviewDataUrl || zoomedItem.finalDataUrl
                    : zoomedItem.finalDataUrl
                }
                alt={zoomedItem.title}
                className="max-h-[66vh] max-w-full object-contain cursor-zoom-in"
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
