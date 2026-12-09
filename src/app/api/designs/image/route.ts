import { NextResponse } from 'next/server';
import { db } from '@/lib/firebase-admin';
import fs from 'fs';
import path from 'path';
import os from 'os';

export const dynamic = 'force-dynamic';

// Disk cache directory for images (survives memory resets)
const DISK_IMG_DIR = path.join(os.tmpdir(), 'mypod-image-cache');

function getDiskImagePath(key: string) {
  const safeKey = key.replace(/[^a-zA-Z0-9_\-]/g, '_');
  return path.join(DISK_IMG_DIR, `${safeKey}.dat`);
}

function saveImageToDisk(key: string, buffer: Buffer, mimeType: string) {
  try {
    if (!fs.existsSync(DISK_IMG_DIR)) {
      fs.mkdirSync(DISK_IMG_DIR, { recursive: true });
    }
    const metaHeader = Buffer.from(mimeType + '\n', 'utf-8');
    const combined = Buffer.concat([metaHeader, buffer]);
    fs.writeFile(getDiskImagePath(key), combined, () => {});
  } catch (e) {
    // Non-critical disk write error
  }
}

function loadImageFromDisk(key: string): { buffer: Buffer; mimeType: string } | null {
  try {
    const filePath = getDiskImagePath(key);
    if (fs.existsSync(filePath)) {
      const data = fs.readFileSync(filePath);
      const newlineIdx = data.indexOf(10); // '\n'
      if (newlineIdx !== -1) {
        const mimeType = data.subarray(0, newlineIdx).toString('utf-8');
        const buffer = data.subarray(newlineIdx + 1);
        return { buffer, mimeType };
      }
    }
  } catch (e) {}
  return null;
}

// In-memory cache for high-frequency image requests (saves thousands of Firestore reads!)
const inMemoryImageCache = new Map<string, { buffer: Buffer; mimeType: string }>();
const MAX_CACHE_ITEMS = 1500;

export function clearImageCache(id?: string) {
  if (id) {
    inMemoryImageCache.delete(id);
    for (const key of Array.from(inMemoryImageCache.keys())) {
      if (key === id || key.startsWith(`${id}_`)) {
        inMemoryImageCache.delete(key);
      }
    }
    try {
      const safePrefix = id.replace(/[^a-zA-Z0-9_\-]/g, '_');
      if (fs.existsSync(DISK_IMG_DIR)) {
        const files = fs.readdirSync(DISK_IMG_DIR);
        for (const file of files) {
          if (file === `${safePrefix}.dat` || file.startsWith(`${safePrefix}_`)) {
            try { fs.unlinkSync(path.join(DISK_IMG_DIR, file)); } catch {}
          }
        }
      }
    } catch {}
  } else {
    inMemoryImageCache.clear();
  }
}

export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const { searchParams } = url;
    let id = searchParams.get('id');
    let type = searchParams.get('type');
    const isRaw = searchParams.get('raw') === 'true';
    const v = searchParams.get('v');
    const nocache = searchParams.get('nocache') === 'true' || searchParams.has('_t');

    // Extract info from filename if present in path (e.g. /api/designs/image/cozy-cover_ipad_planner.jpg)
    const pathname = url.pathname;
    const filenamePart = pathname.substring(pathname.lastIndexOf('/') + 1);

    if (filenamePart && filenamePart !== 'route' && filenamePart !== 'image') {
      const cleanFilename = filenamePart.replace(/\.jpg$|\.jpeg$|\.png$/i, '');

      // Pattern 1: mockup-[type].jpg (e.g. mockup-ipad_planner.jpg)
      if (!type && cleanFilename.startsWith('mockup-')) {
        type = cleanFilename.replace(/^mockup-/, '');
      }

      // Pattern 2: [coverId]_[mockupType].jpg
      if (cleanFilename.includes('_')) {
        const lastUnderscore = cleanFilename.lastIndexOf('_');
        const possibleType = cleanFilename.substring(lastUnderscore + 1);
        if (['ipad_planner', 'print_craft', 'phone_journal'].includes(possibleType)) {
          if (!type) type = possibleType;
          if (!id) id = cleanFilename.substring(0, lastUnderscore);
        }
      }

      // Pattern 3: direct doc id
      if (!id && cleanFilename !== 'sticker-cover' && !cleanFilename.startsWith('master-cover')) {
        id = cleanFilename;
      }
    }

    if (!id) return new NextResponse('Missing id', { status: 400 });

    const filename = type ? `mockup-${type}.jpg` : (isRaw ? 'sticker-raw.png' : 'sticker-cover.jpg');
    const baseKey = type ? `${id}_${type}` : (isRaw ? `${id}_raw` : id);
    const cacheKey = v ? `${baseKey}_${v}` : baseKey;
    const cacheControlHeader = nocache
      ? 'no-cache, no-store, must-revalidate'
      : v
      ? 'public, max-age=31536000, immutable'
      : 'public, max-age=60, must-revalidate';

    // 1. Check in-memory RAM cache first (0 Firestore reads!)
    if (!nocache) {
      // If version timestamp v is specified, ONLY accept the exact version key.
      // NEVER fall back to unversioned baseKey, which may hold an obsolete prior image!
      const cached = v ? inMemoryImageCache.get(cacheKey) : (inMemoryImageCache.get(cacheKey) || inMemoryImageCache.get(baseKey));
      if (cached) {
        return new NextResponse(new Uint8Array(cached.buffer), {
          headers: {
            'Content-Type': cached.mimeType,
            'Content-Length': cached.buffer.length.toString(),
            'Content-Disposition': `inline; filename="${filename}"`,
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': cacheControlHeader,
          },
        });
      }

      // 2. Check disk file cache before hitting Firestore (< 1ms, 0 Firestore reads!)
      const diskCached = v ? loadImageFromDisk(cacheKey) : (loadImageFromDisk(cacheKey) || loadImageFromDisk(baseKey));
      if (diskCached) {
        inMemoryImageCache.set(cacheKey, diskCached);
        return new NextResponse(new Uint8Array(diskCached.buffer), {
          headers: {
            'Content-Type': diskCached.mimeType,
            'Content-Length': diskCached.buffer.length.toString(),
            'Content-Disposition': `inline; filename="${filename}"`,
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': cacheControlHeader,
          },
        });
      }
    }

    if (!process.env.FIREBASE_PROJECT_ID) {
      return NextResponse.redirect('https://placehold.co/800x800?text=No+Firebase');
    }

    // 2. Fetch from Firestore only if not cached
    let imageUrl: string | undefined;
    try {
      if (type) {
        const doc = await db.collection('mockups').doc(`${id}_${type}`).get();
        if (doc.exists) {
          imageUrl = doc.data()?.image_url;
        } else {
          const directDoc = await db.collection('mockups').doc(id).get();
          if (directDoc.exists) {
            imageUrl = directDoc.data()?.image_url;
          } else {
            return new NextResponse('Mockup not found', { status: 404 });
          }
        }
      } else {
        const doc = await db.collection('designs').doc(id).get();
        if (!doc.exists) return new NextResponse('Not found', { status: 404 });
        imageUrl = isRaw ? (doc.data()?.raw_image_url || doc.data()?.image_url) : doc.data()?.image_url;
      }
    } catch (dbErr: any) {
      // If Firestore read fails (e.g. Quota Exceeded), check if we have any fallback in memory or on disk
      const cachedFallback = inMemoryImageCache.get(baseKey) || inMemoryImageCache.get(id) || loadImageFromDisk(baseKey) || loadImageFromDisk(id);
      if (cachedFallback) {
        return new NextResponse(new Uint8Array(cachedFallback.buffer), {
          headers: {
            'Content-Type': cachedFallback.mimeType,
            'Content-Length': cachedFallback.buffer.length.toString(),
            'Content-Disposition': `inline; filename="${filename}"`,
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': 'public, max-age=31536000, immutable',
          },
        });
      }
      throw dbErr;
    }

    if (!imageUrl) {
      return NextResponse.redirect('https://placehold.co/800x800?text=No+Image');
    }

    if (!imageUrl.startsWith('data:image/')) {
      // If it's a regular URL, try fetching to provide CORS headers or fallback to redirect
      try {
        const fetchRes = await fetch(imageUrl);
        if (fetchRes.ok) {
          const contentType = fetchRes.headers.get('content-type') || 'image/png';
          const arrayBuf = await fetchRes.arrayBuffer();
          const buffer = Buffer.from(arrayBuf);

          if (inMemoryImageCache.size >= MAX_CACHE_ITEMS) {
            const firstKey = inMemoryImageCache.keys().next().value;
            if (firstKey) inMemoryImageCache.delete(firstKey);
          }
          inMemoryImageCache.set(cacheKey, { buffer, mimeType: contentType });
          inMemoryImageCache.set(baseKey, { buffer, mimeType: contentType });
          saveImageToDisk(cacheKey, buffer, contentType);

          return new NextResponse(new Uint8Array(buffer), {
            headers: {
              'Content-Type': contentType,
              'Content-Length': buffer.length.toString(),
              'Content-Disposition': `inline; filename="${filename}"`,
              'Access-Control-Allow-Origin': '*',
              'Cache-Control': cacheControlHeader,
            },
          });
        }
      } catch (e) {
        // Fallback to redirect
      }
      return NextResponse.redirect(imageUrl);
    }

    // Extract base64 and mime type
    const matches = imageUrl.match(/^data:(image\/\w+);base64,(.*)$/);
    if (!matches) return new NextResponse('Invalid image data', { status: 500 });

    const mimeType = matches[1];
    const buffer = Buffer.from(matches[2], 'base64');

    // Store in RAM cache for instant repeat views
    if (inMemoryImageCache.size >= MAX_CACHE_ITEMS) {
      const firstKey = inMemoryImageCache.keys().next().value;
      if (firstKey) inMemoryImageCache.delete(firstKey);
    }
    inMemoryImageCache.set(cacheKey, { buffer, mimeType });
    inMemoryImageCache.set(baseKey, { buffer, mimeType });
    saveImageToDisk(cacheKey, buffer, mimeType);

    return new NextResponse(new Uint8Array(buffer), {
      headers: {
        'Content-Type': mimeType,
        'Content-Length': buffer.length.toString(),
        'Content-Disposition': `inline; filename="${filename}"`,
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': cacheControlHeader,
      },
    });
  } catch (error: any) {
    console.error('Error fetching image:', error);
    if (error?.message?.includes('RESOURCE_EXHAUSTED') || error?.message?.includes('Quota exceeded')) {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="600" viewBox="0 0 600 600">
        <rect width="600" height="600" fill="#FFFBEB" stroke="#FDE68A" stroke-width="4" rx="20"/>
        <text x="50%" y="36%" text-anchor="middle" font-size="52">⏳</text>
        <text x="50%" y="46%" text-anchor="middle" font-family="system-ui, -apple-system, sans-serif" font-size="22" font-weight="bold" fill="#92400E">Firebase DB 1일 무료 한도 소진</text>
        <text x="50%" y="54%" text-anchor="middle" font-family="system-ui, -apple-system, sans-serif" font-size="15" fill="#B45309">오후 4시 정각 자동 리셋되거나</text>
        <text x="50%" y="60%" text-anchor="middle" font-family="system-ui, -apple-system, sans-serif" font-size="15" font-weight="bold" fill="#D97706">Blaze(종량제) 전환 시 즉시 복구됩니다.</text>
      </svg>`;
      return new NextResponse(svg, {
        status: 200,
        headers: {
          'Content-Type': 'image/svg+xml',
          'Cache-Control': 'no-cache, no-store, must-revalidate',
        },
      });
    }
    return new NextResponse('Internal error', { status: 500 });
  }
}
