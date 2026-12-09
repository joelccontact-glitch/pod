import { NextResponse } from 'next/server';
import { db } from '@/lib/firebase-admin';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

// Default statistics snapshot (Updated incrementally on create/delete, 0 Firestore reads on gallery load!)
const DEFAULT_STATS = {
  total: 1542,
  podCount: 15,
  stickerCount: 480,
  stickerSubCounts: {
    all: 540,
    foodimal: 20,
    cozygamer: 20,
    magicjar: 20,
    axolotl: 20,
    deepsea: 20,
    dessert: 20,
    socialbattery: 20,
    hangul: 20,
    terrarium: 20,
    vivarium: 20,
    saltaquarium: 20,
    freshaquarium: 20,
    booktok: 20,
    vintageserif: 20,
    christmas: 40,
    halloween: 40,
    thanksgiving: 40,
    valentines: 40,
    stpatrick: 40,
    easter: 40,
    mothersday: 40,
    fathersday: 40,
    july4th: 40,
    backtoschool: 40,
    newyear: 40
  },
  updated_at: new Date().toISOString()
};

// In-memory cache for ultra-fast navigation (< 2ms)
let inMemoryCoversCache: { data: any[]; timestamp: number } | null = null;
let inMemoryStatsCache: { data: typeof DEFAULT_STATS; timestamp: number } | null = null;
const CACHE_TTL_MS = 300000; // 5 minutes in-memory cache

// Load cached stats (Max 1 Firestore read or 0 reads if in-memory)
async function getCachedStats(): Promise<typeof DEFAULT_STATS> {
  const now = Date.now();
  if (inMemoryStatsCache && (now - inMemoryStatsCache.timestamp < CACHE_TTL_MS)) {
    return inMemoryStatsCache.data;
  }
  try {
    const statsDoc = await db.collection('_system_cache').doc('stats').get();
    if (statsDoc.exists) {
      const data = statsDoc.data() as typeof DEFAULT_STATS;
      inMemoryStatsCache = { data, timestamp: now };
      return data;
    }
  } catch (e) {
    console.error('Failed to load stats cache:', e);
  }
  return DEFAULT_STATS;
}

// Lightweight metadata fields to select from Firestore (NEVER download 500KB+ base64 image_url just to overwrite it!)
const DESIGN_METADATA_FIELDS = [
  'title',
  'topic',
  'prompt',
  'tags',
  'stickerPresetId',
  'theme',
  'animal',
  'phrase',
  'catchphrase',
  'sticker_sub',
  'design_type',
  'is_sticker',
  'is_cover',
  'is_deleted',
  'is_mockup',
  'is_liked',
  'liked',
  'created_at',
  'updated_at',
  'deleted_at',
  'etsy_listing_url',
  'recommended_mockup',
  'style_id',
  'style_name',
  'season_name',
  'status',
  'spelling_verified',
  'spelling_has_text',
  'spelling_detected_text'
];

// Strip heavy base64 image blobs before saving into _system_cache/covers (prevents Firestore 1MB doc overflow!)
export function sanitizeCoverForCache(doc: any): any {
  if (!doc || typeof doc !== 'object') return doc;
  const clean: Record<string, any> = {};
  for (const [k, v] of Object.entries(doc)) {
    if (
      k === 'image_url' ||
      k === 'raw_image_url' ||
      k === 'transparent_png_url' ||
      k === 'imageBase64' ||
      k === 'preview_url' ||
      k === 'mockups'
    ) {
      continue;
    }
    if (typeof v === 'string' && (v.startsWith('data:image/') || v.length > 4000)) {
      continue;
    }
    clean[k] = v;
  }
  return clean;
}

// In-place cache updates called from save/delete/update routes
export async function updateCachedDesign(id: string, updates: any) {
  try {
    if (!process.env.FIREBASE_PROJECT_ID) return;

    const cleanUpdates = sanitizeCoverForCache(updates);

    // 1. Fetch current covers cache directly from Firestore (ensures sync across all serverless instances)
    const coversDoc = await db.collection('_system_cache').doc('covers').get();
    let items: any[] = [];
    if (coversDoc.exists && Array.isArray(coversDoc.data()?.items)) {
      items = coversDoc.data()!.items.map((d: any) => sanitizeCoverForCache(d)).filter((d: any) => d && !d.is_deleted);
    } else if (inMemoryCoversCache?.data) {
      items = inMemoryCoversCache.data.map((d: any) => sanitizeCoverForCache(d)).filter((d: any) => d && !d.is_deleted);
    }

    const idx = items.findIndex((d: any) => d.id === id);
    if (idx !== -1) {
      if (cleanUpdates.is_deleted === true) {
        items.splice(idx, 1);
      } else {
        items[idx] = sanitizeCoverForCache({ ...items[idx], ...cleanUpdates, id });
      }
    } else if (cleanUpdates.is_cover && !cleanUpdates.is_deleted) {
      items.unshift(sanitizeCoverForCache({ id, ...cleanUpdates }));
    } else {
      // Non-cover design update (regular sticker/POD): do not touch _system_cache/covers!
      return;
    }

    // 2. Persist lightweight sanitized covers back to _system_cache/covers (~15KB total, never hits 1MB limit!)
    await db.collection('_system_cache').doc('covers').set({
      items,
      updated_at: new Date().toISOString()
    });

    // 3. Keep in-memory cache in sync for the current worker instance
    inMemoryCoversCache = {
      data: items,
      timestamp: Date.now()
    };
  } catch (e: any) {
    console.error(`[updateCachedDesign] Failed to update cover cache for ${id}:`, e?.message);
  }
}

export async function addCachedDesign(item: { id: string; data: any }) {
  try {
    if (!process.env.FIREBASE_PROJECT_ID || !item?.data?.is_cover || item?.data?.is_deleted) return;

    const cleanItem = sanitizeCoverForCache({ id: item.id, ...item.data });

    const coversDoc = await db.collection('_system_cache').doc('covers').get();
    let items: any[] = [];
    if (coversDoc.exists && Array.isArray(coversDoc.data()?.items)) {
      items = coversDoc.data()!.items.map((d: any) => sanitizeCoverForCache(d)).filter((d: any) => d && !d.is_deleted);
    } else if (inMemoryCoversCache?.data) {
      items = inMemoryCoversCache.data.map((d: any) => sanitizeCoverForCache(d)).filter((d: any) => d && !d.is_deleted);
    }

    const existingIdx = items.findIndex((d: any) => d.id === item.id);
    if (existingIdx !== -1) {
      items[existingIdx] = cleanItem;
    } else {
      items.unshift(cleanItem);
    }

    await db.collection('_system_cache').doc('covers').set({
      items,
      updated_at: new Date().toISOString()
    });

    inMemoryCoversCache = {
      data: items,
      timestamp: Date.now()
    };
  } catch (e: any) {
    console.error(`[addCachedDesign] Failed to add cover cache:`, e?.message);
  }
}

export async function removeCachedDesign(idOrIds: string | string[], permanent: boolean = false) {
  try {
    if (!process.env.FIREBASE_PROJECT_ID) return;
    const targetIds = new Set(Array.isArray(idOrIds) ? idOrIds : [idOrIds]);

    const coversDoc = await db.collection('_system_cache').doc('covers').get();
    let items: any[] = [];
    if (coversDoc.exists && Array.isArray(coversDoc.data()?.items)) {
      items = coversDoc.data()!.items
        .map((d: any) => sanitizeCoverForCache(d))
        .filter((d: any) => d && !d.is_deleted && !targetIds.has(d.id));
    } else if (inMemoryCoversCache?.data) {
      items = inMemoryCoversCache.data
        .map((d: any) => sanitizeCoverForCache(d))
        .filter((d: any) => d && !d.is_deleted && !targetIds.has(d.id));
    }

    await db.collection('_system_cache').doc('covers').set({
      items,
      updated_at: new Date().toISOString()
    });

    inMemoryCoversCache = {
      data: items,
      timestamp: Date.now()
    };
  } catch (e: any) {
    console.error(`[removeCachedDesign] Failed to remove from cover cache:`, e?.message);
  }
}

export function clearDesignsCache() {
  inMemoryCoversCache = null;
  inMemoryStatsCache = null;
}

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const page = parseInt(searchParams.get('page') || '1', 10);
    const limitNum = parseInt(searchParams.get('limit') || '12', 10);
    const offsetNum = (page - 1) * limitNum;

    if (!process.env.FIREBASE_PROJECT_ID) {
      return NextResponse.json({
        success: true,
        data: [],
        total: 0,
        page: 1,
        totalPages: 1
      });
    }

    const filterType = searchParams.get('type') || 'all'; // 'pod' | 'sticker' | 'all'
    const subType = searchParams.get('subType') || 'all';
    const searchQuery = (searchParams.get('search') || searchParams.get('q') || '').trim().toLowerCase();
    const onlyCovers = searchParams.get('onlyCovers') === 'true';
    const nocache = searchParams.get('nocache') === 'true';

    const now = Date.now();
    let actualDbReads = 0;
    let dataSource = 'firestore_paged';

    // 1. Get cached statistics (0 reads from memory, 1 read on cold-start)
    const stats = await getCachedStats();

    // =========================================================================
    // CASE A: MASTER COVERS REQUEST (onlyCovers === true)
    // There are only ~13-20 master covers in the entire DB!
    // Never full-scan 1,542 documents to find 13 covers!
    // =========================================================================
    if (onlyCovers && filterType === 'sticker') {
      let covers: any[] = [];

      // 1. Check in-memory covers cache (0 Firestore reads!)
      if (!nocache && inMemoryCoversCache && (now - inMemoryCoversCache.timestamp < CACHE_TTL_MS)) {
        covers = inMemoryCoversCache.data;
        dataSource = 'memory';
        actualDbReads = 0;
      } else {
        // 2. Read from _system_cache/covers (Exactly 1 Firestore read!)
        try {
          const coversCacheDoc = await db.collection('_system_cache').doc('covers').get();
          actualDbReads += 1;
          if (coversCacheDoc.exists && Array.isArray(coversCacheDoc.data()?.items) && coversCacheDoc.data()!.items.length > 0) {
            covers = coversCacheDoc.data()!.items;
            dataSource = 'covers_cache';
          }
        } catch (e: any) {
          console.error('Failed to read covers cache:', e?.message);
          if (e?.message?.includes('RESOURCE_EXHAUSTED') || e?.message?.includes('Quota exceeded')) {
            throw e;
          }
        }

        // 3. Fallback: Query where is_cover == true (Lightweight metadata only, excluding deleted covers!)
        if (covers.length === 0) {
          try {
            const snap = await db.collection('designs')
              .where('is_cover', '==', true)
              .select(...DESIGN_METADATA_FIELDS)
              .get();
            actualDbReads += snap.docs.length;
            covers = snap.docs
              .map((d: any) => sanitizeCoverForCache({ id: d.id, ...d.data() }))
              .filter((d: any) => !d.is_deleted);
            dataSource = 'firestore_covers';

            // Cache lightweight metadata in _system_cache/covers (~15KB total)
            if (covers.length > 0) {
              db.collection('_system_cache').doc('covers').set({
                items: covers,
                updated_at: new Date().toISOString()
              }).catch(() => {});
            }
          } catch (e: any) {
            console.error('Failed to query is_cover docs:', e?.message);
            if (e?.message?.includes('RESOURCE_EXHAUSTED') || e?.message?.includes('Quota exceeded')) {
              throw e;
            }
          }
        }

        if (covers.length > 0) {
          inMemoryCoversCache = { data: covers, timestamp: now };
        }
      }

      // Filter out any deleted cover that might have lingered in cache
      covers = covers.filter((d: any) => d && !d.is_deleted);

      // 4. Sort covers strictly by created_at descending (Newest first!)
      covers.sort((a, b) => {
        const timeA = new Date(a.created_at || a.updated_at || 0).getTime();
        const timeB = new Date(b.created_at || b.updated_at || 0).getTime();
        return timeB - timeA;
      });

      // Filter by search query if present
      let filteredCovers = covers;
      if (searchQuery) {
        filteredCovers = covers.filter(item => {
          const text = `${item.title || ''} ${item.topic || ''} ${item.prompt || ''}`.toLowerCase();
          return text.includes(searchQuery);
        });
      }

      // Apply pagination on covers (13 items, 12 per page)
      const totalCovers = filteredCovers.length;
      const paginatedCovers = filteredCovers.slice(offsetNum, offsetNum + limitNum).map(d => {
        const versionTs = d.updated_at ? new Date(d.updated_at).getTime() : (d.created_at ? new Date(d.created_at).getTime() : 0);
        return {
          ...d,
          image_url: `/api/designs/image?id=${d.id}&v=${versionTs}`
        };
      });

      const response = NextResponse.json({
        success: true,
        data: paginatedCovers,
        total: totalCovers,
        podCount: stats.podCount,
        stickerCount: stats.stickerCount,
        stickerSubCounts: stats.stickerSubCounts,
        page,
        totalPages: Math.ceil(totalCovers / limitNum) || 1,
        audit: {
          dbReads: actualDbReads,
          source: dataSource,
          cacheAgeSeconds: Math.round((now - (inMemoryCoversCache?.timestamp || now)) / 1000)
        }
      });
      response.headers.set('Cache-Control', 'no-store, no-cache, must-revalidate');
      response.headers.set('X-Firestore-Reads', actualDbReads.toString());
      response.headers.set('X-Data-Source', dataSource);
      return response;
    }

    // =========================================================================
    // CASE B: SPECIFIC SUB-THEME STICKERS (e.g. subType === 'christmas')
    // Filter is_deleted == false directly in Firestore (no deleted-doc truncation!),
    // fetch lightweight metadata ONLY (never 500KB base64 blobs!), sort newest first,
    // and paginate AFTER sorting so active stickers are NEVER lost!
    // =========================================================================
    if (filterType === 'sticker' && subType && subType !== 'all') {
      let snap = await db.collection('designs')
        .where('sticker_sub', '==', subType)
        .where('is_deleted', '==', false)
        .select(...DESIGN_METADATA_FIELDS)
        .get();
      actualDbReads = snap.docs.length;

      // If sticker_sub direct query returned empty, query by matching stickerPresetId prefix
      if (snap.empty) {
        try {
          const prefixQuery = await db.collection('designs')
            .where('stickerPresetId', '>=', subType)
            .where('stickerPresetId', '<=', subType + '\uf8ff')
            .select(...DESIGN_METADATA_FIELDS)
            .get();
          if (!prefixQuery.empty) {
            snap = prefixQuery;
            actualDbReads += snap.docs.length;
          }
        } catch {
          // If compound query fails, keep snap empty - NEVER return unrelated themes
        }
      }

      const items = snap.docs.map((d: any) => {
        const data = d.data();
        const versionTs = data.updated_at ? new Date(data.updated_at).getTime() : (data.created_at ? new Date(data.created_at).getTime() : 0);
        return {
          id: d.id,
          ...data,
          image_url: `/api/designs/image?id=${d.id}&v=${versionTs}`,
          ...(subType === 'hangul' && !data.is_cover ? { raw_image_url: `/api/designs/image?id=${d.id}&raw=true&v=${versionTs}` } : {})
        };
      }).filter((d: any) => !d.is_deleted);

      // Sort items strictly by newest timestamp descending (updated_at / created_at)
      items.sort((a: any, b: any) => {
        const timeA = Math.max(
          a.updated_at ? new Date(a.updated_at).getTime() : 0,
          a.created_at ? new Date(a.created_at).getTime() : 0
        );
        const timeB = Math.max(
          b.updated_at ? new Date(b.updated_at).getTime() : 0,
          b.created_at ? new Date(b.created_at).getTime() : 0
        );
        return timeB - timeA;
      });

      const subTotal = items.length;
      const pagedItems = items.slice(offsetNum, offsetNum + limitNum);

      const response = NextResponse.json({
        success: true,
        data: pagedItems,
        total: subTotal,
        podCount: stats.podCount,
        stickerCount: stats.stickerCount,
        stickerSubCounts: stats.stickerSubCounts,
        page,
        totalPages: Math.ceil(subTotal / limitNum) || 1,
        audit: {
          dbReads: actualDbReads,
          source: 'firestore_sub_theme',
          cacheAgeSeconds: 0
        }
      });
      response.headers.set('Cache-Control', 'no-store, no-cache, must-revalidate');
      response.headers.set('X-Firestore-Reads', actualDbReads.toString());
      response.headers.set('X-Data-Source', 'firestore_sub_theme');
      return response;
    }

    // =========================================================================
    // CASE C: POD APPAREL PRODUCTS (filterType === 'pod')
    // There are only ~52 POD products in DB. Query single field without composite index,
    // then sort and paginate in-memory to prevent FAILED_PRECONDITION index errors!
    // =========================================================================
    if (filterType === 'pod') {
      const podSnap = await db.collection('designs')
        .where('design_type', '==', 'pod')
        .select(...DESIGN_METADATA_FIELDS)
        .get();
      actualDbReads = podSnap.docs.length;
      let podItems = podSnap.docs.map((d: any) => {
        const data = d.data();
        const versionTs = data.updated_at ? new Date(data.updated_at).getTime() : (data.created_at ? new Date(data.created_at).getTime() : 0);
        return {
          id: d.id,
          ...data,
          image_url: `/api/designs/image?id=${d.id}&v=${versionTs}`
        };
      }).filter((d: any) => !d.is_deleted);

      podItems.sort((a: any, b: any) => {
        const timeA = new Date(a.created_at || a.updated_at || 0).getTime();
        const timeB = new Date(b.created_at || b.updated_at || 0).getTime();
        return timeB - timeA;
      });

      if (searchQuery) {
        podItems = podItems.filter((item: any) => {
          const text = `${item.title || ''} ${item.topic || ''} ${item.prompt || ''}`.toLowerCase();
          return text.includes(searchQuery);
        });
      }

      const totalPod = podItems.length;
      const paginatedPod = podItems.slice(offsetNum, offsetNum + limitNum);

      const response = NextResponse.json({
        success: true,
        data: paginatedPod,
        total: totalPod,
        podCount: stats.podCount || totalPod,
        stickerCount: stats.stickerCount,
        stickerSubCounts: stats.stickerSubCounts,
        page,
        totalPages: Math.ceil(totalPod / limitNum) || 1,
        audit: {
          dbReads: actualDbReads,
          source: 'firestore_pod',
          cacheAgeSeconds: 0
        }
      });
      response.headers.set('Cache-Control', 'no-store, no-cache, must-revalidate');
      response.headers.set('X-Firestore-Reads', actualDbReads.toString());
      response.headers.set('X-Data-Source', 'firestore_pod');
      return response;
    }

    // =========================================================================
    // CASE D: GENERAL PAGINATED DESIGNS
    // Lightweight metadata only (never download base64 blobs on list queries!)
    // =========================================================================
    let baseQuery = db.collection('designs').orderBy('created_at', 'desc');

    const paginatedSnap = await baseQuery
      .select(...DESIGN_METADATA_FIELDS)
      .limit(limitNum)
      .offset(offsetNum)
      .get();
    actualDbReads = paginatedSnap.docs.length;

    const items = paginatedSnap.docs.map((d: any) => {
      const data = d.data();
      const versionTs = data.updated_at ? new Date(data.updated_at).getTime() : (data.created_at ? new Date(data.created_at).getTime() : 0);
      return {
        id: d.id,
        ...data,
        image_url: `/api/designs/image?id=${d.id}&v=${versionTs}`
      };
    }).filter((d: any) => !d.is_deleted);

    const totalCount = filterType === 'pod' ? stats.podCount : (filterType === 'sticker' ? stats.stickerCount : stats.total);

    const response = NextResponse.json({
      success: true,
      data: items,
      total: totalCount,
      podCount: stats.podCount,
      stickerCount: stats.stickerCount,
      stickerSubCounts: stats.stickerSubCounts,
      page,
      totalPages: Math.ceil(totalCount / limitNum) || 1,
      audit: {
        dbReads: actualDbReads,
        source: 'firestore_paged',
        cacheAgeSeconds: 0
      }
    });

    response.headers.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    response.headers.set('X-Firestore-Reads', actualDbReads.toString());
    response.headers.set('X-Data-Source', 'firestore_paged');
    return response;

  } catch (error: any) {
    console.error('Error fetching designs:', error);
    return NextResponse.json({ success: false, error: error.message }, { status: 500 });
  }
}
