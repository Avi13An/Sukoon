import * as FileSystem from 'expo-file-system/legacy';
import {
  TrackMetadata,
  getDownloadedTracks,
  getOfflineTracks,
  storage,
} from '../utils/storage';
import {
  findStrictJioSaavnMatch,
  getResolvedStreamInfo,
  invalidateStreamCache,
  resolveFullYouTubeAudioStream,
  resolveTrackForPlayback,
  resolveYouTubeBoundedStream,
  registerTrackMetadata,
  ResolvedAudioStream,
} from './musicApi';

const MIN_VALID_CACHE_BYTES = 50 * 1024; // > 50 KB integrity threshold
const CHUNK_DOWNLOAD_BYTES = 512 * 1024; // 512 KB bounded chunks for googlevideo range compatibility
const MAX_CACHED_TRACKS = 10; // Keep 8-10 tracks max in disk cache
const MAX_CACHE_SIZE_BYTES = 50 * 1024 * 1024; // 50 MB total cache limit
const PREFETCH_DELAY_MS = 1500; // Wait ~1.5s after song starts so current song gets 100% bandwidth
const MAX_NEXT_PREFETCH_COUNT = 2;
const DOWNLOAD_TIMEOUT_MS = 35000;
const LRU_INDEX_STORAGE_KEY = '@sukoon_audio_cache_lru_v1';
const CACHE_VERSION = 5;
const CACHE_VERSION_STORAGE_KEY = '@sukoon_audio_cache_version';

const CACHE_DIR = FileSystem.cacheDirectory
  ? `${FileSystem.cacheDirectory.replace(/\/+$/, '')}/sukoon_audio_cache/`
  : null;

interface CacheLruRecord {
  key: string;
  size: number;
  lastAccessedAt: number;
}

interface ActiveDownloadState {
  key: string;
  tmpPath: string;
  resumable: FileSystem.DownloadResumable;
  cancelled: boolean;
}

export type OnPrefetchTrackReadyCallback = (
  originalTrack: TrackMetadata,
  resolvedTrack: TrackMetadata,
  localUri: string
) => void;

let lruMapCache: Record<string, CacheLruRecord> | null = null;
let dirInitialized = false;
let cacheVersionVerified = false;
let cacheVersionPromise: Promise<void> | null = null;
let prefetchDelayTimer: ReturnType<typeof setTimeout> | null = null;
let activeDownload: ActiveDownloadState | null = null;
let activeAbortController: AbortController | null = null;
let prefetchGeneration = 0;
let isPrefetchLoopRunning = false;
let lastPlaybackStartedAt = 0;
let currentTargetTracks: TrackMetadata[] = [];
let currentOnTrackReady: OnPrefetchTrackReadyCallback | undefined;
let activePlaybackBufferKey: string | null = null;

export function normalizeAudioCacheKey(trackId?: string | null): string {
  const clean = String(trackId || '')
    .replace(/^yt_/i, '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_');
  return clean;
}

function getTempFilePath(key: string): string | null {
  if (!CACHE_DIR || !key) return null;
  return `${CACHE_DIR}${key}.tmp`;
}

function getFinalFilePath(key: string): string | null {
  if (!CACHE_DIR || !key) return null;
  return `${CACHE_DIR}${key}.audio`;
}

function getPlaybackBufferPath(key: string): string | null {
  if (!CACHE_DIR || !key) return null;
  return `${CACHE_DIR}${key}.play.m4a`;
}

function loadLruMap(): Record<string, CacheLruRecord> {
  if (lruMapCache) return lruMapCache;
  try {
    const raw = storage.getString(LRU_INDEX_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        lruMapCache = parsed;
        return lruMapCache!;
      }
    }
  } catch {}
  lruMapCache = {};
  return lruMapCache;
}

function saveLruMap(map: Record<string, CacheLruRecord>): void {
  lruMapCache = map;
  try {
    storage.set(LRU_INDEX_STORAGE_KEY, JSON.stringify(map));
  } catch {}
}

function touchLruRecord(key: string, size: number): void {
  if (!key) return;
  try {
    const map = loadLruMap();
    map[key] = {
      key,
      size: size > 0 ? size : (map[key]?.size || 0),
      lastAccessedAt: Date.now(),
    };
    saveLruMap(map);
  } catch {}
}

function removeLruRecord(key: string): void {
  if (!key) return;
  try {
    const map = loadLruMap();
    if (map[key]) {
      delete map[key];
      saveLruMap(map);
    }
  } catch {}
}

async function ensureCacheVersion(): Promise<void> {
  if (cacheVersionVerified) return;
  if (cacheVersionPromise) return cacheVersionPromise;

  cacheVersionPromise = (async () => {
    try {
      const storedVersion = storage.getNumber(CACHE_VERSION_STORAGE_KEY);
      if (storedVersion !== CACHE_VERSION) {
        if (CACHE_DIR) {
          const info = await FileSystem.getInfoAsync(CACHE_DIR).catch(() => ({ exists: false }));
          if (info.exists) {
            await FileSystem.deleteAsync(CACHE_DIR, { idempotent: true }).catch(() => {});
          }
        }
        dirInitialized = false;
        saveLruMap({});
        storage.set(CACHE_VERSION_STORAGE_KEY, CACHE_VERSION);
      }
      cacheVersionVerified = true;
    } catch (err) {
      console.warn('[AudioCacheService] Cache version migration warning:', err);
    } finally {
      cacheVersionPromise = null;
    }
  })();

  return cacheVersionPromise;
}

async function ensureCacheDir(): Promise<boolean> {
  if (!CACHE_DIR) return false;
  await ensureCacheVersion();
  if (dirInitialized) {
    try {
      const info = await FileSystem.getInfoAsync(CACHE_DIR);
      if (info.exists) return true;
    } catch {}
  }
  try {
    const dirInfo = await FileSystem.getInfoAsync(CACHE_DIR);
    if (!dirInfo.exists) {
      await FileSystem.makeDirectoryAsync(CACHE_DIR, { intermediates: true });
    }
    dirInitialized = true;
    return true;
  } catch (err) {
    console.warn('[AudioCacheService] Failed to ensure cache dir:', err);
    return false;
  }
}

function isTrackPermanentlyDownloaded(trackId?: string | null): boolean {
  if (!trackId) return false;
  try {
    const clean = normalizeAudioCacheKey(trackId);
    const downloaded = getDownloadedTracks();
    if (
      downloaded.some(
        (t) =>
          t?.id === trackId ||
          (clean && normalizeAudioCacheKey(t?.id) === clean)
      )
    ) {
      return true;
    }
    const offline = getOfflineTracks();
    if (offline[trackId] || (clean && offline[clean]) || (clean && offline[`yt_${clean}`])) {
      return true;
    }
  } catch {}
  return false;
}

/**
 * Checks whether a valid (> 50 KB) cached audio file exists on disk for trackId.
 * Updates LRU access timestamp on hit.
 */
export async function getCachedUri(trackId?: string | null): Promise<string | null> {
  try {
    if (!trackId || !CACHE_DIR) return null;
    await ensureCacheVersion();
    const key = normalizeAudioCacheKey(trackId);
    if (!key) return null;
    const finalPath = getFinalFilePath(key);
    if (!finalPath) return null;

    const info = await FileSystem.getInfoAsync(finalPath);
    const fileSize = info.exists && typeof (info as any).size === 'number' ? (info as any).size : 0;

    if (info.exists && fileSize > MIN_VALID_CACHE_BYTES) {
      touchLruRecord(key, fileSize);
      return finalPath;
    }

    // Remove invalid/corrupt small remnant if present
    if (info.exists) {
      await FileSystem.deleteAsync(finalPath, { idempotent: true }).catch(() => {});
      removeLruRecord(key);
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Enforces LRU cache limits: max 10 tracks and max 50 MB in sukoon_audio_cache/.
 * Also prunes orphaned .tmp files not belonging to an active download.
 */
export async function enforceCacheLimits(): Promise<void> {
  try {
    const ready = await ensureCacheDir();
    if (!ready || !CACHE_DIR) return;

    const files = await FileSystem.readDirectoryAsync(CACHE_DIR);
    const lruMap = loadLruMap();
    const activeTmpKey = activeDownload && !activeDownload.cancelled ? activeDownload.key : null;

    interface DiskEntry {
      key: string;
      uri: string;
      size: number;
      lastAccessedAt: number;
    }

    const entries: DiskEntry[] = [];
    const diskKeys = new Set<string>();

    for (const fileName of files) {
      const fullUri = `${CACHE_DIR}${fileName}`;
      try {
        if (fileName.endsWith('.tmp')) {
          const tmpKey = fileName.slice(0, -4);
          if (tmpKey !== activeTmpKey) {
            await FileSystem.deleteAsync(fullUri, { idempotent: true }).catch(() => {});
          }
          continue;
        }

        if (fileName.endsWith('.play.m4a')) {
          const playKey = fileName.slice(0, -9);
          if (playKey !== activePlaybackBufferKey) {
            await FileSystem.deleteAsync(fullUri, { idempotent: true }).catch(() => {});
          }
          continue;
        }

        if (!fileName.endsWith('.audio')) {
          await FileSystem.deleteAsync(fullUri, { idempotent: true }).catch(() => {});
          continue;
        }

        const key = fileName.slice(0, -6);
        const info = await FileSystem.getInfoAsync(fullUri);
        const size = info.exists && typeof (info as any).size === 'number' ? (info as any).size : 0;

        if (!info.exists || size <= MIN_VALID_CACHE_BYTES) {
          await FileSystem.deleteAsync(fullUri, { idempotent: true }).catch(() => {});
          removeLruRecord(key);
          continue;
        }

        diskKeys.add(key);
        const modMs =
          typeof (info as any).modificationTime === 'number'
            ? (info as any).modificationTime * 1000
            : Date.now();
        const lruTime = lruMap[key]?.lastAccessedAt || modMs;

        lruMap[key] = { key, size, lastAccessedAt: lruTime };
        entries.push({ key, uri: fullUri, size, lastAccessedAt: lruTime });
      } catch {}
    }

    // Prune stale LRU metadata keys that no longer exist on disk
    for (const existingKey of Object.keys(lruMap)) {
      if (!diskKeys.has(existingKey)) {
        delete lruMap[existingKey];
      }
    }

    // Oldest accessed first
    entries.sort((a, b) => a.lastAccessedAt - b.lastAccessedAt);

    let totalBytes = entries.reduce((acc, item) => acc + item.size, 0);

    while (
      entries.length > MAX_CACHED_TRACKS ||
      totalBytes > MAX_CACHE_SIZE_BYTES
    ) {
      const victim = entries.shift();
      if (!victim) break;
      await FileSystem.deleteAsync(victim.uri, { idempotent: true }).catch(() => {});
      totalBytes -= victim.size;
      delete lruMap[victim.key];
    }

    saveLruMap(lruMap);
  } catch (err) {
    console.warn('[AudioCacheService] LRU enforcement warning:', err);
  }
}

async function cancelActiveDownloadInternal(): Promise<void> {
  if (activeAbortController) {
    try {
      activeAbortController.abort();
    } catch {}
    activeAbortController = null;
  }

  if (activeDownload) {
    const task = activeDownload;
    task.cancelled = true;
    activeDownload = null;
    try {
      await task.resumable.cancelAsync();
    } catch {}
    try {
      await FileSystem.deleteAsync(task.tmpPath, { idempotent: true });
    } catch {}
  }
}

export async function cancelAllPrefetches(): Promise<void> {
  try {
    prefetchGeneration++;
    currentTargetTracks = [];
    if (prefetchDelayTimer) {
      clearTimeout(prefetchDelayTimer);
      prefetchDelayTimer = null;
    }
    await cancelActiveDownloadInternal();
  } catch {}
}

/**
 * Call whenever a new active track starts playing so background prefetch waits
 * ~1.5 seconds before using bandwidth.
 */
export function notifyPlaybackStarted(): void {
  lastPlaybackStartedAt = Date.now();
}

interface ChunkDownloadOutcome {
  success: boolean;
  complete: boolean;
  bytesWritten: number;
  expectedTotal: number;
}

function parseContentRangeTotal(res: Response, fallbackUrl: string, fallbackTotal?: number): number {
  try {
    const cr = res.headers?.get('content-range') || '';
    const m = cr.match(/\/(\d+)\s*$/);
    if (m?.[1]) {
      const n = Number(m[1]);
      if (n > 0) return n;
    }
    if (res.status === 200) {
      const cl = Number(res.headers?.get('content-length') || 0);
      if (cl > 0) return cl;
    }
    const uMatch = fallbackUrl.match(/[?&]clen=(\d+)/);
    if (uMatch?.[1]) {
      const n = Number(uMatch[1]);
      if (n > 0) return n;
    }
  } catch {}
  return fallbackTotal && fallbackTotal > 0 ? fallbackTotal : 0;
}

/**
 * Downloads a stream sequentially in 512 KB byte-range chunks (`Range: bytes=0-524287`, ...)
 * into destTmpPath using Expo's native FileHandle writer so googlevideo range blocks are avoided.
 */
async function downloadInChunksToFile(
  url: string,
  headers: Record<string, string> | undefined,
  destTmpPath: string,
  expectedContentLength: number | undefined,
  signal: AbortSignal,
  isCancelledFn: () => boolean,
  allowPartialForPlayback: boolean = false
): Promise<ChunkDownloadOutcome> {
  let handle: any = null;
  let bytesWritten = 0;
  let knownTotal = expectedContentLength && expectedContentLength > 0 ? expectedContentLength : 0;
  let complete = false;

  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const expoFs = require('expo-file-system');
    const ExpoFile = expoFs?.File;
    const ExpoFileMode = expoFs?.FileMode;
    if (typeof ExpoFile !== 'function' || !ExpoFileMode) {
      return { success: false, complete: false, bytesWritten: 0, expectedTotal: knownTotal };
    }

    await FileSystem.deleteAsync(destTmpPath, { idempotent: true }).catch(() => {});
    const targetFile = new ExpoFile(destTmpPath);
    targetFile.create({ intermediates: true, overwrite: true });
    handle = targetFile.open(ExpoFileMode.WriteOnly);

    let offset = 0;
    const maxChunks = 64; // Up to 32 MB safety bound

    for (let i = 0; i < maxChunks; i++) {
      if (signal.aborted || isCancelledFn()) {
        throw new Error('Chunked download aborted');
      }

      const end =
        knownTotal > 0
          ? Math.min(offset + CHUNK_DOWNLOAD_BYTES - 1, knownTotal - 1)
          : offset + CHUNK_DOWNLOAD_BYTES - 1;
      if (end < offset) {
        complete = bytesWritten > MIN_VALID_CACHE_BYTES;
        break;
      }

      let res: Response | null = null;
      let chunkBytes: Uint8Array | null = null;
      let status = 0;
      let chunkFatalStop = false;

      const maxChunkAttempts = offset === 0 ? 2 : 3;
      for (let attempt = 0; attempt < maxChunkAttempts; attempt++) {
        const chunkController = new AbortController();
        const onParentAbort = () => chunkController.abort();
        signal.addEventListener('abort', onParentAbort, { once: true });
        const chunkTimer = setTimeout(() => chunkController.abort(), offset === 0 ? 5000 : 7500);

        try {
          res = await fetch(url, {
            method: 'GET',
            headers: {
              ...(headers || {}),
              Range: `bytes=${offset}-${end}`,
            },
            signal: chunkController.signal,
          });
          status = res.status;

          if (status === 416 && offset > 0) {
            complete = bytesWritten > MIN_VALID_CACHE_BYTES;
            chunkFatalStop = true;
            break;
          }

          if (status !== 200 && status !== 206) {
            if (offset > 0 && allowPartialForPlayback && bytesWritten > MIN_VALID_CACHE_BYTES) {
              chunkFatalStop = true;
              break;
            }
            await FileSystem.deleteAsync(destTmpPath, { idempotent: true }).catch(() => {});
            return { success: false, complete: false, bytesWritten: 0, expectedTotal: knownTotal };
          }

          knownTotal = parseContentRangeTotal(res, url, knownTotal);
          const ab = await res.arrayBuffer();
          chunkBytes = new Uint8Array(ab);
          break;
        } catch (chunkErr) {
          if (signal.aborted || isCancelledFn()) {
            throw chunkErr;
          }
          if (attempt === maxChunkAttempts - 1) {
            if (offset > 0 && allowPartialForPlayback && bytesWritten > MIN_VALID_CACHE_BYTES) {
              chunkFatalStop = true;
              break;
            }
            await FileSystem.deleteAsync(destTmpPath, { idempotent: true }).catch(() => {});
            return { success: false, complete: false, bytesWritten: 0, expectedTotal: knownTotal };
          }
        } finally {
          clearTimeout(chunkTimer);
          signal.removeEventListener('abort', onParentAbort);
        }
      }

      if (chunkFatalStop || !chunkBytes) {
        break;
      }

      if (signal.aborted || isCancelledFn()) {
        throw new Error('Chunked download aborted');
      }

      if (chunkBytes.byteLength === 0) {
        if (offset > 0 && bytesWritten > MIN_VALID_CACHE_BYTES) {
          complete = knownTotal === 0 || bytesWritten >= knownTotal * 0.95;
        }
        break;
      }

      handle.writeBytes(chunkBytes);
      bytesWritten += chunkBytes.byteLength;
      const requestedLen = end - offset + 1;
      offset += chunkBytes.byteLength;

      if (status === 200) {
        complete = knownTotal === 0 || bytesWritten >= knownTotal * 0.95;
        break;
      }
      if (knownTotal > 0 && bytesWritten >= knownTotal) {
        complete = true;
        break;
      }
      if (chunkBytes.byteLength < requestedLen && knownTotal === 0) {
        complete = bytesWritten > MIN_VALID_CACHE_BYTES;
        break;
      }
    }

    if (knownTotal > 0 && bytesWritten >= knownTotal * 0.95) {
      complete = true;
    }

    if (bytesWritten <= MIN_VALID_CACHE_BYTES || (!complete && !allowPartialForPlayback)) {
      await FileSystem.deleteAsync(destTmpPath, { idempotent: true }).catch(() => {});
      return { success: false, complete: false, bytesWritten: 0, expectedTotal: knownTotal };
    }

    return { success: true, complete, bytesWritten, expectedTotal: knownTotal };
  } catch {
    await FileSystem.deleteAsync(destTmpPath, { idempotent: true }).catch(() => {});
    return { success: false, complete: false, bytesWritten: 0, expectedTotal: knownTotal };
  } finally {
    try {
      handle?.close?.();
    } catch {}
  }
}

/**
 * Buffers a bounded-range YouTube stream locally via 512 KB chunks for active TrackPlayer playback
 * when unbounded `Range: bytes=0-` is blocked (`403`). Stores complete downloads in permanent LRU cache
 * and incomplete cutoff prefixes in an ephemeral `.play.m4a` playback buffer.
 */
export async function cacheBoundedStreamForPlayback(
  track: TrackMetadata,
  signal?: AbortSignal,
  preferLowBitrate: boolean = false
): Promise<{ url: string; mimeType?: string; isPartialBuffer: boolean } | null> {
  if (!track?.id || !CACHE_DIR || signal?.aborted) return null;
  try {
    const ready = await ensureCacheDir();
    if (!ready || signal?.aborted) return null;

    const key = normalizeAudioCacheKey(track.id);
    if (!key) return null;

    const existingCached = await getCachedUri(track.id);
    if (existingCached) {
      return { url: existingCached, mimeType: 'audio/mp4', isPartialBuffer: false };
    }

    const tmpPath = getTempFilePath(key);
    const finalPath = getFinalFilePath(key);
    const playBufferPath = getPlaybackBufferPath(key);
    if (!tmpPath || !finalPath || !playBufferPath) return null;

    // 1. Prefer full-song deciphered YouTube stream (>= 95% complete full track into .audio cache)
    const fullStream = await resolveFullYouTubeAudioStream(track.id, preferLowBitrate, signal);
    if (fullStream?.url && !signal?.aborted) {
      await FileSystem.deleteAsync(tmpPath, { idempotent: true }).catch(() => {});
      try {
        const resumable = FileSystem.createDownloadResumable(
          fullStream.url,
          tmpPath,
          fullStream.headers ? { headers: fullStream.headers } : {}
        );
        const dlRes = await new Promise<FileSystem.FileSystemDownloadResult | undefined>((resolve, reject) => {
          const t = setTimeout(() => {
            resumable.cancelAsync().catch(() => {});
            reject(new Error('Full download timeout'));
          }, DOWNLOAD_TIMEOUT_MS);
          const onAbort = () => {
            clearTimeout(t);
            resumable.cancelAsync().catch(() => {});
            reject(new Error('Aborted'));
          };
          signal?.addEventListener('abort', onAbort, { once: true });
          resumable
            .downloadAsync()
            .then((r) => {
              clearTimeout(t);
              signal?.removeEventListener('abort', onAbort);
              resolve(r);
            })
            .catch((e) => {
              clearTimeout(t);
              signal?.removeEventListener('abort', onAbort);
              reject(e);
            });
        });
        if (dlRes && dlRes.status >= 200 && dlRes.status < 300) {
          const info = await FileSystem.getInfoAsync(tmpPath);
          const actualSize = info.exists && typeof (info as any).size === 'number' ? (info as any).size : 0;
          const headerLenRaw = dlRes.headers?.['content-length'] || dlRes.headers?.['Content-Length'];
          const expectedLen = Number(headerLenRaw || fullStream.contentLength || 0);
          if (actualSize > MIN_VALID_CACHE_BYTES && (expectedLen <= 0 || actualSize >= expectedLen * 0.95)) {
            await FileSystem.deleteAsync(finalPath, { idempotent: true }).catch(() => {});
            await FileSystem.moveAsync({ from: tmpPath, to: finalPath });
            touchLruRecord(key, actualSize);
            await enforceCacheLimits();
            return { url: finalPath, mimeType: fullStream.mimeType || 'video/mp4', isPartialBuffer: false };
          }
        }
      } catch {}

      await FileSystem.deleteAsync(tmpPath, { idempotent: true }).catch(() => {});
      if (!signal?.aborted) {
        const chunkedFull = await downloadInChunksToFile(
          fullStream.url,
          fullStream.headers,
          tmpPath,
          fullStream.contentLength,
          signal || new AbortController().signal,
          () => Boolean(signal?.aborted),
          true
        );
        if (chunkedFull.success && chunkedFull.bytesWritten > MIN_VALID_CACHE_BYTES && !signal?.aborted) {
          if (chunkedFull.complete) {
            await FileSystem.deleteAsync(finalPath, { idempotent: true }).catch(() => {});
            await FileSystem.moveAsync({ from: tmpPath, to: finalPath });
            touchLruRecord(key, chunkedFull.bytesWritten);
            await enforceCacheLimits();
            return { url: finalPath, mimeType: fullStream.mimeType || 'video/mp4', isPartialBuffer: false };
          }
          if (activePlaybackBufferKey && activePlaybackBufferKey !== key) {
            const prevPlay = getPlaybackBufferPath(activePlaybackBufferKey);
            if (prevPlay) {
              await FileSystem.deleteAsync(prevPlay, { idempotent: true }).catch(() => {});
            }
          }
          activePlaybackBufferKey = key;
          await FileSystem.deleteAsync(playBufferPath, { idempotent: true }).catch(() => {});
          await FileSystem.moveAsync({ from: tmpPath, to: playBufferPath });
          return { url: playBufferPath, mimeType: fullStream.mimeType || 'video/mp4', isPartialBuffer: true };
        }
      }
    }

    // 2. Legacy bounded chunk fallback only if full-song cipher resolver returned null
    let boundedStream = await resolveYouTubeBoundedStream(track.id, preferLowBitrate, signal);
    if (!boundedStream?.url || signal?.aborted) return null;

    const localAbort = signal || new AbortController().signal;
    let outcome = await downloadInChunksToFile(
      boundedStream.url,
      boundedStream.headers,
      tmpPath,
      boundedStream.contentLength,
      localAbort,
      () => Boolean(signal?.aborted),
      true
    );

    if ((!outcome.success || outcome.bytesWritten <= MIN_VALID_CACHE_BYTES) && !signal?.aborted) {
      const firstClient = boundedStream.url.includes('c=IOS') ? 'IOS' : 'ANDROID_20';
      const altStream = await resolveYouTubeBoundedStream(track.id, preferLowBitrate, signal, firstClient);
      if (altStream?.url && !signal?.aborted) {
        boundedStream = altStream;
        outcome = await downloadInChunksToFile(
          altStream.url,
          altStream.headers,
          tmpPath,
          altStream.contentLength,
          localAbort,
          () => Boolean(signal?.aborted),
          true
        );
      }
    }

    if (!outcome.success || outcome.bytesWritten <= MIN_VALID_CACHE_BYTES || signal?.aborted) {
      await FileSystem.deleteAsync(tmpPath, { idempotent: true }).catch(() => {});
      return null;
    }

    if (outcome.complete) {
      await FileSystem.deleteAsync(finalPath, { idempotent: true }).catch(() => {});
      await FileSystem.moveAsync({ from: tmpPath, to: finalPath });
      touchLruRecord(key, outcome.bytesWritten);
      await enforceCacheLimits();
      return { url: finalPath, mimeType: boundedStream.mimeType || 'audio/mp4', isPartialBuffer: false };
    }

    // Clear previous active playback buffer before placing current track buffer
    if (activePlaybackBufferKey && activePlaybackBufferKey !== key) {
      const prevPlay = getPlaybackBufferPath(activePlaybackBufferKey);
      if (prevPlay) {
        await FileSystem.deleteAsync(prevPlay, { idempotent: true }).catch(() => {});
      }
    }
    activePlaybackBufferKey = key;
    await FileSystem.deleteAsync(playBufferPath, { idempotent: true }).catch(() => {});
    await FileSystem.moveAsync({ from: tmpPath, to: playBufferPath });
    return { url: playBufferPath, mimeType: boundedStream.mimeType || 'audio/mp4', isPartialBuffer: true };
  } catch (err) {
    console.warn('[AudioCacheService] cacheBoundedStreamForPlayback warning:', err);
    return null;
  }
}

/**
 * Downloads a single track atomically into CACHE_DIR/<key>.tmp -> <key>.audio.
 */
async function downloadTrackAtomically(
  track: TrackMetadata,
  generation: number,
  signal: AbortSignal,
  bypassStreamCache = false
): Promise<string | null> {
  let dlTimedOut = false;
  const dlStateRef: { current: ActiveDownloadState | null } = { current: null };
  try {
    if (!track?.id || signal.aborted || generation !== prefetchGeneration) {
      return null;
    }

    const ready = await ensureCacheDir();
    if (!ready || signal.aborted || generation !== prefetchGeneration) return null;

    const key = normalizeAudioCacheKey(track.id);
    if (!key) return null;

    // 1. Already permanently downloaded
    if (isTrackPermanentlyDownloaded(track.id)) {
      return null;
    }

    // 2. Already validly cached on disk
    const existing = await getCachedUri(track.id);
    if (existing) {
      return existing;
    }

    const tmpPath = getTempFilePath(key);
    const finalPath = getFinalFilePath(key);
    if (!tmpPath || !finalPath) return null;

    // 3. Resolve audio-only URL
    registerTrackMetadata(track);
    let streamInfo: ResolvedAudioStream | null = await getResolvedStreamInfo(track.id, {
      title: track.title,
      artist: track.artist,
      duration: track.duration,
      bypassCache: bypassStreamCache,
      forceFallback: bypassStreamCache,
      signal,
    });

    if (!streamInfo?.url && !signal.aborted && generation === prefetchGeneration) {
      streamInfo =
        (await resolveFullYouTubeAudioStream(track.id, false, signal)) ||
        (await resolveYouTubeBoundedStream(track.id, false, signal));
    }

    if (!streamInfo?.url || signal.aborted || generation !== prefetchGeneration) {
      return null;
    }

    const attemptSingleShotDownload = async (info: ResolvedAudioStream) => {
      await FileSystem.deleteAsync(tmpPath, { idempotent: true }).catch(() => {});

      const resumable = FileSystem.createDownloadResumable(
        info.url,
        tmpPath,
        info.headers ? { headers: info.headers } : {}
      );

      const nextState: ActiveDownloadState = {
        key,
        tmpPath,
        resumable,
        cancelled: false,
      };
      dlStateRef.current = nextState;
      activeDownload = nextState;

      dlTimedOut = false;
      const dlTimeoutId = setTimeout(() => {
        dlTimedOut = true;
        nextState.cancelled = true;
        resumable.cancelAsync().catch(() => {});
      }, DOWNLOAD_TIMEOUT_MS);

      try {
        return await resumable.downloadAsync();
      } finally {
        clearTimeout(dlTimeoutId);
        if (activeDownload === nextState) {
          activeDownload = null;
        }
      }
    };

    // 4. Clean up any stale tmp and download (skip single-shot if stream is an HLS playlist or explicitly chunked)
    const isHlsOrChunked =
      streamInfo.requiresBoundedChunks === true ||
      streamInfo.url.toLowerCase().includes('.m3u8') ||
      streamInfo.mimeType?.includes('mpegurl');

    let result: FileSystem.FileSystemDownloadResult | undefined = !isHlsOrChunked
      ? await attemptSingleShotDownload(streamInfo).catch((err) => {
          if (streamInfo?.source === 'youtube_direct') {
            return undefined;
          }
          throw err;
        })
      : undefined;

    // If YouTube CDN rejects single-shot cache download (or HLS/chunked), try strict JioSaavn then 512 KB chunked range download
    const firstStatus = result?.status ?? 0;
    if (
      (!result || firstStatus === 401 || firstStatus === 403 || firstStatus === 410) &&
      !dlTimedOut &&
      !dlStateRef.current?.cancelled &&
      !signal.aborted &&
      generation === prefetchGeneration &&
      streamInfo.source === 'youtube_direct'
    ) {
      await FileSystem.deleteAsync(tmpPath, { idempotent: true }).catch(() => {});
      const strictSaavn = track.title
        ? await findStrictJioSaavnMatch(
            track.title,
            track.artist,
            track.duration,
            false,
            signal,
            false,
            track.id
          )
        : null;
      if (strictSaavn?.url && !signal.aborted && generation === prefetchGeneration) {
        streamInfo = strictSaavn;
        result = await attemptSingleShotDownload(strictSaavn);
      } else {
        const chunkCandidate = streamInfo.requiresBoundedChunks
          ? streamInfo
          : ((await resolveFullYouTubeAudioStream(track.id, false, signal)) ||
             (await resolveYouTubeBoundedStream(track.id, false, signal)));
        if (chunkCandidate?.url && !signal.aborted && generation === prefetchGeneration) {
          if (!chunkCandidate.requiresBoundedChunks) {
            const retrySingle = await attemptSingleShotDownload(chunkCandidate).catch(() => undefined);
            const rStatus = retrySingle?.status ?? 0;
            if (retrySingle && rStatus >= 200 && rStatus < 300) {
              result = retrySingle;
              streamInfo = chunkCandidate;
            }
          }
          if (!result || (result.status ?? 0) < 200 || (result.status ?? 0) >= 300) {
            const chunkOutcome = await downloadInChunksToFile(
              chunkCandidate.url,
              chunkCandidate.headers,
              tmpPath,
              chunkCandidate.contentLength,
              signal,
              () => Boolean(dlStateRef.current?.cancelled || generation !== prefetchGeneration),
              false
            );
            if (chunkOutcome.success && chunkOutcome.complete) {
              await FileSystem.deleteAsync(finalPath, { idempotent: true }).catch(() => {});
              await FileSystem.moveAsync({ from: tmpPath, to: finalPath });
              touchLruRecord(key, chunkOutcome.bytesWritten);
              await enforceCacheLimits();
              return finalPath;
            }
            await FileSystem.deleteAsync(tmpPath, { idempotent: true }).catch(() => {});
            return null;
          }
        }
      }
    }

    if (
      dlStateRef.current?.cancelled ||
      dlTimedOut ||
      signal.aborted ||
      generation !== prefetchGeneration
    ) {
      await FileSystem.deleteAsync(tmpPath, { idempotent: true }).catch(() => {});
      return null;
    }

    // 5. Verify HTTP status & integrity
    const httpStatus = result?.status ?? 0;
    if (!result || httpStatus < 200 || httpStatus >= 300) {
      await FileSystem.deleteAsync(tmpPath, { idempotent: true }).catch(() => {});
      if ((httpStatus === 403 || httpStatus === 401 || httpStatus === 410) && !bypassStreamCache) {
        invalidateStreamCache(track.id);
        return downloadTrackAtomically(track, generation, signal, true);
      }
      return null;
    }

    const tmpInfo = await FileSystem.getInfoAsync(tmpPath);
    const actualSize =
      tmpInfo.exists && typeof (tmpInfo as any).size === 'number' ? (tmpInfo as any).size : 0;

    if (!tmpInfo.exists || actualSize <= MIN_VALID_CACHE_BYTES) {
      await FileSystem.deleteAsync(tmpPath, { idempotent: true }).catch(() => {});
      return null;
    }

    // Guard against truncated response if Content-Length header or stream metadata was explicitly supplied
    const headerLenRaw =
      result.headers?.['content-length'] || result.headers?.['Content-Length'];
    const expectedLen = Number(headerLenRaw || streamInfo.contentLength || 0);
    if (expectedLen > MIN_VALID_CACHE_BYTES && actualSize < expectedLen * 0.95) {
      await FileSystem.deleteAsync(tmpPath, { idempotent: true }).catch(() => {});
      return null;
    }

    // 6. Atomic move (.tmp -> .audio)
    await FileSystem.deleteAsync(finalPath, { idempotent: true }).catch(() => {});
    await FileSystem.moveAsync({ from: tmpPath, to: finalPath });

    touchLruRecord(key, actualSize);
    await enforceCacheLimits();

    return finalPath;
  } catch (err) {
    try {
      const key = normalizeAudioCacheKey(track?.id);
      const tmp = getTempFilePath(key);
      if (tmp) await FileSystem.deleteAsync(tmp, { idempotent: true }).catch(() => {});
    } catch {}
    if (
      !dlTimedOut &&
      !dlStateRef.current?.cancelled &&
      !bypassStreamCache &&
      !signal.aborted &&
      generation === prefetchGeneration
    ) {
      invalidateStreamCache(track?.id);
      return downloadTrackAtomically(track, generation, signal, true);
    }
    console.warn(`[AudioCacheService] Background cache skipped for ${track?.id}:`, err);
    return null;
  }
}

async function runSequentialPrefetch(generation: number): Promise<void> {
  if (isPrefetchLoopRunning) return;
  isPrefetchLoopRunning = true;

  try {
    while (generation === prefetchGeneration) {
      const controller = new AbortController();
      activeAbortController = controller;

      const attemptedKeys = new Set<string>();
      let restarted = false;

      // Always pick the earliest unattempted track from the live currentTargetTracks (max 2)
      while (generation === prefetchGeneration && !controller.signal.aborted) {
        const nextTrack = currentTargetTracks
          .slice(0, MAX_NEXT_PREFETCH_COUNT)
          .find((t) => t?.id && !attemptedKeys.has(normalizeAudioCacheKey(t.id)));

        if (!nextTrack) break;
        const originalKey = normalizeAudioCacheKey(nextTrack.id);
        attemptedKeys.add(originalKey);

        try {
          let resolvedTrack = nextTrack;
          if (
            nextTrack.id.startsWith('chart_') ||
            nextTrack.id.startsWith('new_release_')
          ) {
            resolvedTrack = await resolveTrackForPlayback(nextTrack);
          }

          if (generation !== prefetchGeneration || controller.signal.aborted) {
            restarted = true;
            break;
          }

          if (!resolvedTrack?.id) continue;
          const onTrackReady = currentOnTrackReady;

          if (isTrackPermanentlyDownloaded(resolvedTrack.id)) {
            continue;
          }

          const cachedUri = await downloadTrackAtomically(
            resolvedTrack,
            generation,
            controller.signal
          );

          if (
            cachedUri &&
            generation === prefetchGeneration &&
            !controller.signal.aborted &&
            onTrackReady
          ) {
            try {
              onTrackReady(nextTrack, resolvedTrack, cachedUri);
            } catch {}
          }
        } catch {}
      }

      if (activeAbortController === controller) {
        activeAbortController = null;
      }

      if (!restarted || generation !== prefetchGeneration) {
        break;
      }
      generation = prefetchGeneration;
    }
  } finally {
    isPrefetchLoopRunning = false;
    // If a new generation arrived right before exiting the loop, pick it up cleanly
    if (
      currentTargetTracks.length > 0 &&
      generation !== prefetchGeneration &&
      !prefetchDelayTimer
    ) {
      const latestGen = prefetchGeneration;
      runSequentialPrefetch(latestGen).catch(() => {});
    }
  }
}

/**
 * Schedules sequential background pre-caching for upNextQueue.slice(0, 2).
 * - Waits ~1.5s after current song begins playing so current stream gets 100% bandwidth.
 * - Cancels irrelevant in-flight downloads if the next tracks changed or queue shifted.
 */
export function scheduleQueuePrefetch(
  upNextQueue: TrackMetadata[],
  onTrackReady?: OnPrefetchTrackReadyCallback
): void {
  try {
    const nextTwo = (Array.isArray(upNextQueue) ? upNextQueue : [])
      .filter((t) => t && t.id)
      .slice(0, MAX_NEXT_PREFETCH_COUNT);

    const nextKeys = nextTwo.map((t) => normalizeAudioCacheKey(t.id));
    const prevKeys = currentTargetTracks.map((t) => normalizeAudioCacheKey(t.id));

    currentTargetTracks = nextTwo;
    currentOnTrackReady = onTrackReady;

    if (nextTwo.length === 0) {
      cancelAllPrefetches().catch(() => {});
      return;
    }

    // Determine whether the active download is still relevant (specifically track +1 or +2 with matching +1 priority)
    const activeKey = activeDownload && !activeDownload.cancelled ? activeDownload.key : null;
    const isSameFirstTwo =
      nextKeys.length === prevKeys.length &&
      nextKeys.every((k, idx) => k === prevKeys[idx]);

    if (isSameFirstTwo && (isPrefetchLoopRunning || prefetchDelayTimer)) {
      return;
    }

    if (activeKey) {
      const stillInNextTwo = nextKeys.includes(activeKey);
      const firstTrackChangedWhileDownloadingSecond =
        nextKeys[0] &&
        activeKey !== nextKeys[0] &&
        prevKeys[0] !== nextKeys[0];

      if (!stillInNextTwo || firstTrackChangedWhileDownloadingSecond) {
        cancelActiveDownloadInternal().catch(() => {});
      } else if (isPrefetchLoopRunning) {
        // Track +1 is already mid-download and stays valid; let loop finish it sequentially
        return;
      }
    }

    prefetchGeneration++;
    const assignedGen = prefetchGeneration;

    if (prefetchDelayTimer) {
      clearTimeout(prefetchDelayTimer);
      prefetchDelayTimer = null;
    }

    const elapsedSincePlay = Date.now() - lastPlaybackStartedAt;
    const remainingDelayMs = Math.max(0, PREFETCH_DELAY_MS - elapsedSincePlay);

    prefetchDelayTimer = setTimeout(() => {
      prefetchDelayTimer = null;
      if (assignedGen !== prefetchGeneration) return;
      runSequentialPrefetch(assignedGen).catch(() => {});
    }, remainingDelayMs);
  } catch (err) {
    console.warn('[AudioCacheService] scheduleQueuePrefetch warning:', err);
  }
}

export async function deleteCachedTrack(trackId?: string | null): Promise<void> {
  try {
    const key = normalizeAudioCacheKey(trackId);
    if (!key) return;
    if (activeDownload && activeDownload.key === key) {
      await cancelActiveDownloadInternal();
    }
    const finalPath = getFinalFilePath(key);
    const tmpPath = getTempFilePath(key);
    const playPath = getPlaybackBufferPath(key);
    if (finalPath) {
      await FileSystem.deleteAsync(finalPath, { idempotent: true }).catch(() => {});
    }
    if (tmpPath) {
      await FileSystem.deleteAsync(tmpPath, { idempotent: true }).catch(() => {});
    }
    if (playPath) {
      await FileSystem.deleteAsync(playPath, { idempotent: true }).catch(() => {});
    }
    if (activePlaybackBufferKey === key) {
      activePlaybackBufferKey = null;
    }
    removeLruRecord(key);
  } catch (err) {
    console.warn('[AudioCacheService] deleteCachedTrack warning:', err);
  }
}

export async function initAudioCache(): Promise<void> {
  try {
    await ensureCacheVersion();
    await ensureCacheDir();
    await enforceCacheLimits();
  } catch {}
}

export async function clearAudioCache(): Promise<void> {
  try {
    await cancelAllPrefetches();
    if (!CACHE_DIR) return;
    const info = await FileSystem.getInfoAsync(CACHE_DIR);
    if (info.exists) {
      await FileSystem.deleteAsync(CACHE_DIR, { idempotent: true });
    }
    dirInitialized = false;
    saveLruMap({});
    storage.set(CACHE_VERSION_STORAGE_KEY, CACHE_VERSION);
    cacheVersionVerified = true;
    await ensureCacheDir();
  } catch (err) {
    console.warn('[AudioCacheService] clearAudioCache warning:', err);
  }
}
