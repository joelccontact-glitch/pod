import JSZip from 'jszip';

export interface ExpectedZipEntry {
  fileName: string;
  bytes: Uint8Array;
  sha256: string;
  require300DpiPng?: boolean;
}

export interface ZipIntegrityResult {
  ok: boolean;
  byteSize: number;
  mb: number;
  verifiedFileCount: number;
  partSha256: string;
  errors: string[];
}

export const ETSY_MAX_BYTES = 20 * 1024 * 1024; // 20.00 MB hard Etsy limit
export const ETSY_SAFE_LIMIT_MB = 19.8; // Safety threshold before triggering abort

// Pure-JS SHA-256 fallback (for environments where crypto.subtle is unavailable, e.g. plain HTTP LAN)
function sha256Fallback(data: Uint8Array): string {
  const K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);

  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;

  const bitLen = data.length * 8;
  const padLen = ((56 - ((data.length + 1) % 64)) + 64) % 64;
  const padded = new Uint8Array(data.length + 1 + padLen + 8);
  padded.set(data, 0);
  padded[data.length] = 0x80;
  const dv = new DataView(padded.buffer);
  dv.setUint32(padded.length - 8, Math.floor(bitLen / 0x100000000), false);
  dv.setUint32(padded.length - 4, bitLen >>> 0, false);

  const w = new Uint32Array(64);
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = dv.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((v) => v.toString(16).padStart(8, '0'))
    .join('');
}

/**
 * Compute deterministic SHA-256 hex digest of a Uint8Array.
 * Uses native Web Crypto API when available, with a pure-JS fallback.
 */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  if (typeof globalThis !== 'undefined' && globalThis.crypto?.subtle) {
    try {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const digest = await globalThis.crypto.subtle.digest('SHA-256', copy.buffer);
      const view = new Uint8Array(digest);
      let hex = '';
      for (let i = 0; i < view.length; i++) {
        hex += view[i].toString(16).padStart(2, '0');
      }
      return hex;
    } catch {
      // Fall through to pure-JS implementation
    }
  }
  return sha256Fallback(bytes);
}

export function hasPngMagicBytes(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  );
}

export function hasJpegMagicBytes(bytes: Uint8Array): boolean {
  return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

/**
 * Parses actual PNG binary chunks to verify that a 300 DPI `pHYs` chunk (~11811 px/m, unit=1) is embedded.
 */
export function hasPng300DpiChunk(bytes: Uint8Array): boolean {
  if (!hasPngMagicBytes(bytes)) return false;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const chunkLen = dv.getUint32(offset, false);
    const type =
      String.fromCharCode(bytes[offset + 4]) +
      String.fromCharCode(bytes[offset + 5]) +
      String.fromCharCode(bytes[offset + 6]) +
      String.fromCharCode(bytes[offset + 7]);
    if (type === 'pHYs' && chunkLen === 9 && offset + 8 + 9 <= bytes.length) {
      const ppmX = dv.getUint32(offset + 8, false);
      const ppmY = dv.getUint32(offset + 12, false);
      const unit = bytes[offset + 16];
      // 300 DPI = 11811.0236 pixels per meter (unit === 1 means meter)
      return unit === 1 && Math.abs(ppmX - 11811) <= 15 && Math.abs(ppmY - 11811) <= 15;
    }
    if (type === 'IDAT' || type === 'IEND') break;
    offset += 12 + chunkLen;
  }
  return false;
}

/**
 * In-Browser Round-Trip ZIP Verification Gate:
 * Unpacks the freshly generated ZIP Blob in memory via JSZip.loadAsync,
 * verifies exact file count, exact byte lengths, exact SHA-256 digests against
 * the visually inspected bytes on screen, binary magic headers, 300 DPI pHYs chunks,
 * and Etsy's strict < 20.00 MB limit BEFORE any download is triggered.
 */
export async function verifyZipBlobIntegrity(
  blob: Blob,
  folderName: string,
  expectedFiles: ExpectedZipEntry[],
  maxBytes: number = ETSY_MAX_BYTES
): Promise<ZipIntegrityResult> {
  const errors: string[] = [];
  const byteSize = blob.size;
  const mb = Number((byteSize / (1024 * 1024)).toFixed(2));

  if (byteSize >= maxBytes) {
    errors.push(`ZIP 용량(${mb}MB)이 Etsy 제한(20.00MB)을 초과했습니다.`);
  }

  const zipArrayBuffer = await blob.arrayBuffer();
  const zipBytes = new Uint8Array(zipArrayBuffer);
  const partSha256 = await sha256Hex(zipBytes);

  let loadedZip: JSZip;
  try {
    loadedZip = await JSZip.loadAsync(zipArrayBuffer);
  } catch (err: any) {
    return {
      ok: false,
      byteSize,
      mb,
      verifiedFileCount: 0,
      partSha256,
      errors: [`ZIP 파일 손상 또는 압축 해제 실패: ${err?.message || String(err)}`],
    };
  }

  // Collect all non-directory entries inside the ZIP
  const actualEntries: string[] = [];
  loadedZip.forEach((relPath, file) => {
    if (!file.dir) actualEntries.push(relPath);
  });

  if (actualEntries.length !== expectedFiles.length) {
    errors.push(
      `파일 개수 불일치: 예상 ${expectedFiles.length}개 vs ZIP 내부 ${actualEntries.length}개`
    );
  }

  let verifiedFileCount = 0;

  for (const expected of expectedFiles) {
    const fullPath = folderName ? `${folderName}/${expected.fileName}` : expected.fileName;
    const entry = loadedZip.file(fullPath);
    if (!entry) {
      errors.push(`누락 파일 감지: ${expected.fileName}`);
      continue;
    }

    const extractedBytes = await entry.async('uint8array');

    if (extractedBytes.length !== expected.bytes.length) {
      errors.push(
        `바이트 크기 불일치(${expected.fileName}): 화면 ${expected.bytes.length}B ≠ ZIP ${extractedBytes.length}B`
      );
      continue;
    }

    const extractedSha = await sha256Hex(extractedBytes);
    if (extractedSha !== expected.sha256) {
      errors.push(
        `SHA-256 불일치(${expected.fileName}): 화면(${expected.sha256.slice(0, 8)}) ≠ ZIP(${extractedSha.slice(0, 8)})`
      );
      continue;
    }

    const lower = expected.fileName.toLowerCase();
    if (lower.endsWith('.png')) {
      if (!hasPngMagicBytes(extractedBytes)) {
        errors.push(`PNG 헤더 손상(${expected.fileName})`);
        continue;
      }
      if (expected.require300DpiPng && !hasPng300DpiChunk(extractedBytes)) {
        errors.push(`300 DPI 메타데이터 누락(${expected.fileName})`);
        continue;
      }
    } else if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) {
      if (!hasJpegMagicBytes(extractedBytes)) {
        errors.push(`JPEG 헤더 손상(${expected.fileName})`);
        continue;
      }
    }

    verifiedFileCount++;
  }

  return {
    ok: errors.length === 0 && verifiedFileCount === expectedFiles.length,
    byteSize,
    mb,
    verifiedFileCount,
    partSha256,
    errors,
  };
}
