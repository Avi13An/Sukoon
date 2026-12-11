import * as FileSystem from 'expo-file-system/legacy';
import {
  TrackMetadata,
  getDownloadedTracks,
  getOfflineTracks,
  storage,
} from '../utils/storage';
import {
  getResolvedStreamInfo,
  invalidateStreamCache,
  resolveTrackForPlayback,
  registerTrackMetadata,
} from './musicApi';

const MIN_VALID_CACHE_BYTES = 50 * 1024; // > 50 KB integrity threshold
const MAX_CACHED_TRACKS = 10; // Keep 8-10 tracks max in disk cache
const MAX_CACHE_SIZE_BYTES = 50 * 1024 * 1024; // 50 MB total cache limit
const PREFETCH_DELAY_MS = 1500; // Wait ~1.5s after song starts so current song gets 100% bandwidth
const MAX_NEXT_PREFETCH_COUNT = 2;
const DOWNLOAD_TIMEOUT_MS = 35000;
const LRU_INDEX_STORAGE_KEY = '@sukoon_audio_cache_lru_v1';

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
let prefetchDelayTimer: ReturnType<typeof setTimeout> | null = null;
let activeDownload: ActiveDownloadState | null = null;
let activeAbortController: AbortController | null = null;
let prefetchGeneration = 0;
let isPrefetchLoopRunning = false;
let lastPlaybackStartedAt = 0;
let currentTargetTracks: TrackMetadata[] = [];
let currentOnTrackReady: OnPrefetchTrackReadyCallback | undefined;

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

async function ensureCacheDir(): Promise<boolean> {
  if (!CACHE_DIR) return false;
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

/**
 * Downloads a single track atomically into CACHE_DIR/<key>.tmp -> <key>.audio.
 */
async function downloadTrackAtomically(
  track: TrackMetadata,
  generation: number,
  signal: AbortSignal,
  bypassStreamCache = false
): Promise<string | null> {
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
    const streamInfo = await getResolvedStreamInfo(track.id, {
      title: track.title,
      artist: track.artist,
      duration: track.duration,
      bypassCache: bypassStreamCache,
      signal,
    });

    if (!streamInfo?.url || signal.aborted || generation !== prefetchGeneration) {
      return null;
    }

    // 4. Clean up any stale tmp before downloading
    await FileSystem.deleteAsync(tmpPath, { idempotent: true }).catch(() => {});

    const resumable = FileSystem.createDownloadResumable(
      streamInfo.url,
      tmpPath,
      streamInfo.headers ? { headers: streamInfo.headers } : {}
    );

    const dlState: ActiveDownloadState = {
      key,
      tmpPath,
      resumable,
      cancelled: false,
    };
    activeDownload = dlState;

    let dlTimedOut = false;
    const dlTimeoutId = setTimeout(() => {
      dlTimedOut = true;
      dlState.cancelled = true;
      resumable.cancelAsync().catch(() => {});
    }, DOWNLOAD_TIMEOUT_MS);

    let result: FileSystem.FileSystemDownloadResult | undefined;
    try {
      result = await resumable.downloadAsync();
    } finally {
      clearTimeout(dlTimeoutId);
      if (activeDownload === dlState) {
        activeDownload = null;
      }
    }

    if (
      dlState.cancelled ||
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

    // Guard against truncated response if Content-Length header was explicitly supplied
    const headerLenRaw =
      result.headers?.['content-length'] || result.headers?.['Content-Length'];
    const expectedLen = headerLenRaw ? Number(headerLenRaw) : 0;
    if (expectedLen > MIN_VALID_CACHE_BYTES && actualSize < expectedLen * 0.9) {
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

export async function initAudioCache(): Promise<void> {
  try {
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
    await ensureCacheDir();
  } catch (err) {
    console.warn('[AudioCacheService] clearAudioCache warning:', err);
  }
}
