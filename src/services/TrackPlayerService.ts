import TrackPlayer, { Event, RepeatMode, PlayerCommand, PlaybackState } from '@rntp/player';
import * as FileSystem from 'expo-file-system/legacy';
import { Alert, AppState } from 'react-native';
import { showToast } from '../components/ToastNotification';
import { 
  getOfflineTracks, 
  getDownloadedTracks, 
  setLastPlayedTrack, 
  getLastPlayedTrack, 
  saveListenHistory, 
  TrackMetadata 
} from '../utils/storage';
import {
  getAudioStream,
  getResolvedStreamInfo,
  invalidateStreamCache,
  isUrlNotExpired,
  registerTrackMetadata,
  getAlgorithmicRecommendations,
  resolveTrackForPlayback,
  ResolvedAudioStream,
} from './musicApi';
import * as AudioCacheService from './AudioCacheService';
import { handleTrackEndedForSleepTimer, resetSleepPaused, checkSleepTimerExpiration } from './sleepTimerService';
import { sanitizeTrack, sanitizeTrackList } from '../utils/trackSanitizer';
import { fetchYouTubeMusicAutomix } from './youtubeRadioService';
import { getAmbientThemeForTrack, boostAmbientColor } from '../utils/colorExtractor';

export const Capability = {
  Play: PlayerCommand.PlayPause,
  Pause: PlayerCommand.PlayPause,
  SkipToNext: PlayerCommand.Next,
  SkipToPrevious: PlayerCommand.Previous,
  SeekTo: PlayerCommand.Seek,
};

export const AppKilledPlaybackBehavior = {
  StopPlaybackAndRemoveNotification: 'stop',
};

export const DEFAULT_AMBIENT_COLOR = '#0f2b5c';

function extractDominantAmbientColor(track?: TrackMetadata | null): string {
  if (!track || (!track.id && !track.title)) {
    const lastTrack = getLastPlayedTrack();
    if (lastTrack && (lastTrack.id || lastTrack.title)) {
      const theme = getAmbientThemeForTrack(lastTrack);
      const seed = `${lastTrack.id}_${lastTrack.title}_${lastTrack.artist || ''}`;
      return boostAmbientColor(theme.primary, seed);
    }
    return DEFAULT_AMBIENT_COLOR;
  }
  const theme = getAmbientThemeForTrack(track);
  const seed = `${track.id}_${track.title}_${track.artist || ''}`;
  return boostAmbientColor(theme.primary, seed);
}

let activeAmbientColor: string = extractDominantAmbientColor(getLastPlayedTrack());
const ambientColorListeners: Array<(color: string) => void> = [];

export function getActiveAmbientColor(): string {
  return activeAmbientColor || DEFAULT_AMBIENT_COLOR;
}

export function updateAmbientColorForTrack(track?: TrackMetadata | null): string {
  const newColor = extractDominantAmbientColor(track);
  if (newColor && newColor !== activeAmbientColor) {
    activeAmbientColor = newColor;
    notifyAmbientColorListeners();
  }
  return activeAmbientColor;
}

export function setActiveAmbientColor(color: string) {
  if (color && color !== activeAmbientColor) {
    activeAmbientColor = color;
    notifyAmbientColorListeners();
  }
}

export function notifyAmbientColorListeners() {
  const color = getActiveAmbientColor();
  ambientColorListeners.forEach(cb => {
    try {
      cb(color);
    } catch (e) {
      console.error('[TrackPlayerService] Ambient color listener error:', e);
    }
  });
}

export function subscribeToAmbientColor(callback: (color: string) => void): () => void {
  ambientColorListeners.push(callback);
  callback(getActiveAmbientColor());
  return () => {
    const idx = ambientColorListeners.indexOf(callback);
    if (idx !== -1) {
      ambientColorListeners.splice(idx, 1);
    }
  };
}

const NATIVE_QUEUE_URL_MAX_AGE_MS = 20 * 60 * 1000; // 20 minutes

let isPlayerSetup = false;
let isListenersAttached = false;
let isResolvingAutoplay = false;
let resolvingAutoplayStartedAt = 0;
let isLoadingTrack = false;
let loadingStartedAt = 0;
let suppressTransitionUntil = 0;
let isAutoTransitioning = false;
let autoTransitionStartedAt = 0;
let lastAutoTransitionAt = 0;
let isHandlingRemotePlay = false;
let remotePlayStartedAt = 0;
let isRefreshingNativeQueue = false;
let refreshNativeQueueStartedAt = 0;
let activeQueueSessionId = 0;
let upNextQueue: TrackMetadata[] = [];
let playbackHistory: TrackMetadata[] = [];
let currentTrack: TrackMetadata | null = null;
const playedTrackIds = new Set<string>();
const queueListeners: Array<(queue: TrackMetadata[]) => void> = [];
let lastFailedTrackId: string | null = null;
let currentResolvedStream: ResolvedAudioStream | null = null;
let retryCount = 0;

export function getCurrentTrack(): TrackMetadata | null {
  return currentTrack || getLastPlayedTrack();
}

export function notifyQueueChange() {
  queueListeners.forEach(cb => {
    try {
      cb([...upNextQueue]);
    } catch (e) {
      console.error('[TrackPlayerService] Queue listener callback error:', e);
    }
  });
}
export const notifyQueueListeners = notifyQueueChange;

export function subscribeToQueue(callback: (queue: TrackMetadata[]) => void) {
  queueListeners.push(callback);
  callback([...upNextQueue]);
  return () => {
    const idx = queueListeners.indexOf(callback);
    if (idx !== -1) queueListeners.splice(idx, 1);
  };
}

export function getUpNextQueue(): TrackMetadata[] {
  return [...upNextQueue];
}

export function cleanTrackId(id?: string | null): string {
  return (id || '').replace(/^yt_/i, '').trim();
}

let activePlayAbortController: AbortController | null = null;

function getNativeItemUrlString(item: any): string {
  if (!item) return '';
  if (typeof item.url === 'string') return item.url;
  if (item.url && typeof item.url.uri === 'string') return item.url.uri;
  if (typeof item.uri === 'string') return item.uri;
  return '';
}

function isNativeItemFresh(item: any): boolean {
  if (!item) return false;
  const uri = getNativeItemUrlString(item);
  if (!uri) return false;
  if (uri.startsWith('file://') || uri.startsWith('/')) return true;
  if (!uri.startsWith('http')) return false;
  if (!isUrlNotExpired(uri, 180_000)) return false;

  const resolvedAtRaw = item?.extras?.resolvedAt;
  const resolvedAt = typeof resolvedAtRaw === 'number' ? resolvedAtRaw : Number(resolvedAtRaw);
  if (Number.isFinite(resolvedAt) && resolvedAt > 0 && Date.now() - resolvedAt > NATIVE_QUEUE_URL_MAX_AGE_MS) {
    return false;
  }
  return true;
}

export async function refreshStaleNativeQueueItems(activeIndexInput?: number): Promise<void> {
  if (isRefreshingNativeQueue && Date.now() - refreshNativeQueueStartedAt < 15000) {
    return;
  }
  isRefreshingNativeQueue = true;
  refreshNativeQueueStartedAt = Date.now();
  try {
    if (typeof (TrackPlayer as any).replaceMediaItem !== 'function') return;

    const nativeQueue = await getNativeQueue();
    if (!Array.isArray(nativeQueue) || nativeQueue.length === 0) return;

    const activeIndex =
      typeof activeIndexInput === 'number' ? activeIndexInput : ((await getNativeActiveIndex()) ?? 0);
    const maxIdx = Math.min(nativeQueue.length - 1, activeIndex + 2);

    for (let idx = activeIndex + 1; idx <= maxIdx; idx++) {
      const item = nativeQueue[idx];
      if (!item) continue;

      const itemId = item.id || item.mediaId;
      if (!itemId) continue;
      const cleanItem = cleanTrackId(itemId);

      const matchingTrack: TrackMetadata =
        upNextQueue.find(
          (t) => t?.id === itemId || (cleanItem && cleanTrackId(t?.id) === cleanItem)
        ) || {
          id: itemId,
          title: item.title || 'Unknown Title',
          artist: item.artist || 'Unknown Artist',
          artwork: item.artwork || item.artworkUrl,
          duration: item.duration,
        };

      const currentUrl = getNativeItemUrlString(item);
      const localUri =
        (await getPermanentLocalUri(matchingTrack)) ||
        (await AudioCacheService.getCachedUri(matchingTrack.id));

      if (localUri && currentUrl !== localUri) {
        const latestQueue = await getNativeQueue();
        const latestItem = latestQueue[idx];
        const latestId = latestItem?.id || latestItem?.mediaId;
        if (latestItem && (latestId === itemId || (cleanItem && cleanTrackId(latestId) === cleanItem))) {
          await (TrackPlayer as any).replaceMediaItem(idx, formatForTrackPlayer(matchingTrack, localUri));
        }
        continue;
      }

      if (!isNativeItemFresh(item)) {
        invalidateStreamCache(matchingTrack.id);
        const freshStream = await resolveStreamInfo(matchingTrack, { bypassCache: true });
        if (freshStream?.url) {
          const latestQueue = await getNativeQueue();
          const latestItem = latestQueue[idx];
          const latestId = latestItem?.id || latestItem?.mediaId;
          if (latestItem && (latestId === itemId || (cleanItem && cleanTrackId(latestId) === cleanItem))) {
            await (TrackPlayer as any).replaceMediaItem(idx, formatForTrackPlayer(matchingTrack, freshStream));
          }
        }
      }
    }
  } catch (err) {
    console.warn('[TrackPlayerService] refreshStaleNativeQueueItems error:', err);
  } finally {
    isRefreshingNativeQueue = false;
    refreshNativeQueueStartedAt = 0;
  }
}

async function syncPrefetchedTrackIntoNativeQueue(
  originalTrack: TrackMetadata,
  resolvedTrack: TrackMetadata,
  localUri: string,
  sessionId: number
): Promise<void> {
  try {
    if (sessionId !== activeQueueSessionId) return;

    // Update upNextQueue item if virtual chart_/new_release_ ID was resolved
    if (resolvedTrack.id !== originalTrack.id) {
      const qIdx = upNextQueue.findIndex(
        (t) => t?.id === originalTrack.id || cleanTrackId(t?.id) === cleanTrackId(originalTrack.id)
      );
      if (qIdx !== -1) {
        upNextQueue[qIdx] = { ...resolvedTrack, url: localUri };
        notifyQueueListeners();
      }
    }

    const cleanTarget = cleanTrackId(resolvedTrack.id);
    const nativeQueue = await getNativeQueue();
    const activeIndex = (await getNativeActiveIndex()) ?? 0;

    // Look for existing upcoming native item matching this track (strictly after activeIndex)
    const existingFutureIdx = nativeQueue.findIndex((item: any, idx: number) => {
      if (idx <= activeIndex) return false;
      const itemId = item?.id || item?.mediaId;
      return (
        itemId === resolvedTrack.id ||
        itemId === originalTrack.id ||
        (cleanTarget && cleanTrackId(itemId) === cleanTarget)
      );
    });

    const formattedLocal = formatForTrackPlayer(resolvedTrack, localUri);

    if (existingFutureIdx !== -1) {
      const existingUrl = getNativeItemUrlString(nativeQueue[existingFutureIdx]);
      if (existingUrl !== localUri && typeof (TrackPlayer as any).replaceMediaItem === 'function') {
        await (TrackPlayer as any).replaceMediaItem(existingFutureIdx, formattedLocal);
      }
      return;
    }

    const remainingAhead = nativeQueue.length - 1 - activeIndex;
    const isNextTwo = upNextQueue
      .slice(0, 2)
      .some((t) => t?.id === resolvedTrack.id || (cleanTarget && cleanTrackId(t?.id) === cleanTarget));

    if (isNextTwo && remainingAhead < 2) {
      await addTracksToNativeQueue([formattedLocal]);
    }
  } catch (err) {
    console.warn('[TrackPlayerService] syncPrefetchedTrackIntoNativeQueue warning:', err);
  }
}

export function triggerNextTracksPrefetch(sessionId: number = activeQueueSessionId): void {
  try {
    if (sessionId !== activeQueueSessionId) return;
    if (upNextQueue.length === 0) {
      AudioCacheService.cancelAllPrefetches().catch(() => {});
      return;
    }

    AudioCacheService.scheduleQueuePrefetch(
      upNextQueue.slice(0, 2),
      (origTrack, resolvedTrack, localUri) => {
        syncPrefetchedTrackIntoNativeQueue(origTrack, resolvedTrack, localUri, sessionId).catch(() => {});
      }
    );
  } catch {}
}

export function addToUpNextQueue(track: TrackMetadata) {
  if (!track || !track.id) return;
  registerTrackMetadata(track);
  const cId = cleanTrackId(track.id);
  const isCurrent = currentTrack && (currentTrack.id === track.id || (cId && cleanTrackId(currentTrack.id) === cId));
  if (isCurrent) return;
  if (!upNextQueue.some(t => t.id === track.id || (cId && cleanTrackId(t.id) === cId))) {
    upNextQueue.push(track);
    notifyQueueChange();
    triggerNextTracksPrefetch();
  }
}

export const MIN_QUEUE_SIZE = 10;

export function removeTrackFromQueue(index: number) {
  if (index >= 0 && index < upNextQueue.length) {
    upNextQueue.splice(index, 1);
    notifyQueueChange();
    triggerNextTracksPrefetch();
    if (upNextQueue.length < 10) {
      maintainMinimumQueue(10).catch(() => {});
    }
  }
}
export const removeFromUpNextQueue = removeTrackFromQueue;

export function reorderQueue(fromIndex: number, toIndex: number) {
  if (fromIndex < 0 || fromIndex >= upNextQueue.length || toIndex < 0 || toIndex >= upNextQueue.length) return;
  const [movedItem] = upNextQueue.splice(fromIndex, 1);
  upNextQueue.splice(toIndex, 0, movedItem);
  notifyQueueChange();
  triggerNextTracksPrefetch();
}
export const reorderUpNextQueue = reorderQueue;

export function clearUpNextQueue() {
  upNextQueue = [];
  isPlaylistQueueActive = false;
  AudioCacheService.cancelAllPrefetches().catch(() => {});
  notifyQueueChange();
}

export async function syncQueueFromHost(hostTrack: TrackMetadata | null, hostQueue: TrackMetadata[]) {
  if (Array.isArray(hostQueue)) {
    upNextQueue = [...hostQueue];
    upNextQueue.forEach(registerTrackMetadata);
    notifyQueueChange();
    triggerNextTracksPrefetch();
    try {
      const nativeQueue = await getNativeQueue();
      const activeIndex = (await getNativeActiveIndex()) ?? 0;
      const remainingAhead = nativeQueue.length - 1 - activeIndex;
      if (remainingAhead < 2 && upNextQueue.length > 0) {
        const readyItems: any[] = [];
        for (const t of upNextQueue.slice(0, 2)) {
          const cachedUri = await AudioCacheService.getCachedUri(t.id);
          if (cachedUri) {
            readyItems.push(formatForTrackPlayer(t, cachedUri));
          }
        }
        if (readyItems.length > 0) {
          await addTracksToNativeQueue(readyItems);
        }
      }
    } catch {}
  }
}

export async function getNativeQueue(): Promise<any[]> {
  try {
    if (typeof (TrackPlayer as any).getQueue === 'function') {
      const q = await (TrackPlayer as any).getQueue();
      return Array.isArray(q) ? q : [];
    }
  } catch {}
  return [];
}

export async function getNativeActiveIndex(): Promise<number> {
  try {
    if (typeof (TrackPlayer as any).getActiveMediaItemIndex === 'function') {
      const idx = await (TrackPlayer as any).getActiveMediaItemIndex();
      if (typeof idx === 'number') return idx;
    }
    if (typeof (TrackPlayer as any).getActiveTrackIndex === 'function') {
      const idx = await (TrackPlayer as any).getActiveTrackIndex();
      if (typeof idx === 'number') return idx;
    }
  } catch {}
  return 0;
}

let isShuffleActive = false;
let preShuffleUpNextQueue: TrackMetadata[] = [];
const shuffleListeners: ((active: boolean) => void)[] = [];

export function getIsShuffleActive(): boolean {
  return isShuffleActive;
}

export function subscribeToShuffle(callback: (active: boolean) => void) {
  shuffleListeners.push(callback);
  callback(isShuffleActive);
  return () => {
    const idx = shuffleListeners.indexOf(callback);
    if (idx !== -1) shuffleListeners.splice(idx, 1);
  };
}

function notifyShuffleListeners() {
  shuffleListeners.forEach(cb => {
    try {
      cb(isShuffleActive);
    } catch {}
  });
}

let isPlaylistQueueActive = false;

export function getIsPlaylistQueueActive(): boolean {
  return isPlaylistQueueActive;
}

export function setIsPlaylistQueueActive(active: boolean) {
  isPlaylistQueueActive = active;
}

export async function addTracksToNativeQueue(tracks: any[]) {
  if (!tracks || tracks.length === 0) return;
  try {
    const currentQueue = await getNativeQueue();
    let activeTrack: any = null;
    try {
      if (typeof (TrackPlayer as any).getActiveTrack === 'function') {
        activeTrack = await (TrackPlayer as any).getActiveTrack();
      } else if (typeof (TrackPlayer as any).getActiveMediaItem === 'function') {
        activeTrack = await (TrackPlayer as any).getActiveMediaItem();
      }
    } catch {}

    const cleanId = (id: string) => (id || '').replace(/^yt_/i, '').trim();
    const existingIds = new Set<string>();
    currentQueue.forEach((t: any) => {
      const tid = t?.id || t?.mediaId;
      if (tid) {
        existingIds.add(tid);
        existingIds.add(cleanId(tid));
      }
    });

    const activeId = activeTrack?.id || activeTrack?.mediaId || currentTrack?.id;
    if (activeId) {
      existingIds.add(activeId);
      existingIds.add(cleanId(activeId));
    }

    const uniqueNewTracks = tracks.filter((track) => {
      const tid = track?.id || track?.mediaId;
      if (!tid) return false;
      const cId = cleanId(tid);
      return !existingIds.has(tid) && !existingIds.has(cId) && (!activeId || (tid !== activeId && cId !== cleanId(activeId)));
    });

    if (uniqueNewTracks.length === 0) return;

    if (typeof (TrackPlayer as any).addMediaItems === 'function') {
      await (TrackPlayer as any).addMediaItems(uniqueNewTracks);
    } else if (typeof (TrackPlayer as any).add === 'function') {
      await (TrackPlayer as any).add(uniqueNewTracks);
    }
  } catch (err) {
    console.warn('[TrackPlayerService] addTracksToNativeQueue error:', err);
  }
}

async function verifyExistingLocalUri(uri?: string | null): Promise<string | null> {
  if (!uri || typeof uri !== 'string') return null;
  try {
    const normalized = uri.startsWith('/') ? `file://${uri}` : uri;
    if (!normalized.startsWith('file://')) return null;
    const info = await FileSystem.getInfoAsync(normalized);
    if (info.exists && typeof (info as any).size === 'number' && (info as any).size > 1024) {
      return normalized;
    }
  } catch {}
  return null;
}

async function getPermanentLocalUri(track: TrackMetadata): Promise<string | null> {
  try {
    const cId = cleanTrackId(track.id);
    const downloadedTracks = getDownloadedTracks();
    const downloadedTrack = downloadedTracks.find(
      (t) => t.id === track.id || (cId && cleanTrackId(t.id) === cId)
    );
    const offlineTracks = getOfflineTracks();
    const offlineTrack =
      offlineTracks[track.id] ||
      (cId ? offlineTracks[cId] || offlineTracks[`yt_${cId}`] : undefined);

    const candidateUri = downloadedTrack?.localUri || offlineTrack?.localUri;
    const verified = await verifyExistingLocalUri(candidateUri);
    if (verified) return verified;

    // Also allow explicit local file:// track URIs (e.g. studio recordings)
    if (track.url && (track.url.startsWith('file://') || track.url.startsWith('/'))) {
      return await verifyExistingLocalUri(track.url);
    }
  } catch {}
  return null;
}

export async function reorderNativeQueueFromUpNext(): Promise<void> {
  try {
    const queue = await getNativeQueue();
    const activeIndex = (await getNativeActiveIndex()) ?? 0;

    if (activeIndex !== undefined && activeIndex !== null && queue.length > activeIndex + 1) {
      for (let i = queue.length - 1; i > activeIndex; i--) {
        try {
          if (typeof (TrackPlayer as any).removeMediaItem === 'function') {
            await (TrackPlayer as any).removeMediaItem(i);
          } else if (typeof (TrackPlayer as any).remove === 'function') {
            await (TrackPlayer as any).remove(i);
          }
        } catch {}
      }
    }

    if (upNextQueue.length > 0) {
      const readyPayloads: any[] = [];
      for (const t of upNextQueue.slice(0, 2)) {
        const localUri = (await getPermanentLocalUri(t)) || (await AudioCacheService.getCachedUri(t.id));
        if (localUri) {
          readyPayloads.push(formatForTrackPlayer(t, localUri));
        }
      }
      if (readyPayloads.length > 0) {
        await addTracksToNativeQueue(readyPayloads);
      }
    }

    notifyQueueListeners();
    triggerNextTracksPrefetch();
  } catch (err) {
    console.warn('[TrackPlayerService] reorderNativeQueueFromUpNext error:', err);
  }
}

export async function applySmartShuffle(enable: boolean): Promise<boolean> {
  try {
    isShuffleActive = enable;

    if (enable) {
      preShuffleUpNextQueue = [...upNextQueue];

      // Fisher-Yates shuffle
      const shuffled = [...upNextQueue];
      for (let i = shuffled.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
      }
      upNextQueue = shuffled;
    } else {
      if (preShuffleUpNextQueue.length > 0) {
        upNextQueue = [...preShuffleUpNextQueue];
      }
    }

    notifyShuffleListeners();
    notifyQueueListeners();
    await reorderNativeQueueFromUpNext();
    return isShuffleActive;
  } catch (err) {
    console.error('[SmartShuffle] Failed to shuffle upcoming queue:', err);
    notifyShuffleListeners();
    return isShuffleActive;
  }
}

export async function toggleSmartShuffle(): Promise<boolean> {
  return await applySmartShuffle(!isShuffleActive);
}

export async function shuffleUpNextQueue(): Promise<TrackMetadata[]> {
  try {
    const shuffled = [...upNextQueue];
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    upNextQueue = shuffled;
    isShuffleActive = true;
    notifyShuffleListeners();
    notifyQueueListeners();
    await reorderNativeQueueFromUpNext();
    return [...shuffled];
  } catch (err) {
    console.error('[TrackPlayerService] shuffleUpNextQueue error:', err);
    return [...upNextQueue];
  }
}

export async function getAudioStreamUrl(
  trackId: string,
  forceRefresh = false,
  preferLowBitrate = false,
  trackMeta?: TrackMetadata | null
): Promise<string | null> {
  try {
    const info = await getResolvedStreamInfo(trackId, {
      title: trackMeta?.title,
      artist: trackMeta?.artist,
      duration: trackMeta?.duration,
      bypassCache: forceRefresh,
      preferLowBitrate,
    });
    if (info?.url && (info.url.startsWith('http') || info.url.startsWith('file://'))) {
      return info.url;
    }
  } catch (err) {
    console.warn('[TrackPlayer] getAudioStreamUrl error:', err);
  }
  return null;
}

let stallWatchdogTimer: NodeJS.Timeout | null = null;
let stallTargetTrackId: string | null = null;
let hasAttemptedStallRefresh = false;

export function clearStallWatchdog() {
  if (stallWatchdogTimer) {
    clearTimeout(stallWatchdogTimer);
    stallWatchdogTimer = null;
  }
  stallTargetTrackId = null;
  hasAttemptedStallRefresh = false;
}

export function startStallWatchdog(trackId?: string) {
  const targetId = trackId || currentTrack?.id;
  if (!targetId) return;

  // Avoid repeatedly resetting the timer during buffering for the same track
  if (stallTargetTrackId === targetId && stallWatchdogTimer) {
    return;
  }

  if (stallWatchdogTimer) {
    clearTimeout(stallWatchdogTimer);
    stallWatchdogTimer = null;
  }

  stallTargetTrackId = targetId;
  stallWatchdogTimer = setTimeout(async () => {
    console.warn(`[TrackPlayer] Stall watchdog triggered (>14s in buffering/loading for track: ${targetId})`);

    if (stallTargetTrackId !== targetId) {
      return;
    }

    if (!hasAttemptedStallRefresh) {
      hasAttemptedStallRefresh = true;
      showToast('Slow network — switching to lighter audio stream...', 'info');
      try {
        console.log(`[TrackPlayer] Watchdog attempting fallback stream for: ${targetId}`);
        invalidateStreamCache(targetId);
        await AudioCacheService.deleteCachedTrack(targetId);
        const failedWasAdaptive =
          currentResolvedStream?.isAdaptive === true ||
          Boolean(
            currentResolvedStream?.url &&
              currentResolvedStream.url.includes('googlevideo.com') &&
              !currentResolvedStream.url.includes('itag=18')
          );
        const freshStream = currentTrack
          ? await getResolvedStreamInfo(targetId, {
              title: currentTrack.title,
              artist: currentTrack.artist,
              duration: currentTrack.duration,
              bypassCache: true,
              preferLowBitrate: !failedWasAdaptive,
              forceFallback: true,
              excludeAdaptive: failedWasAdaptive,
              excludeItags: currentResolvedStream?.itag ? [currentResolvedStream.itag] : undefined,
              excludeSources: currentResolvedStream?.source === 'saavn' ? ['saavn'] : undefined,
            })
          : null;

        if (freshStream?.url && currentTrack && currentTrack.id === targetId) {
          currentResolvedStream = freshStream;
          const updatedTrack = { ...currentTrack, url: freshStream.url };
          const formatted = formatForTrackPlayer(updatedTrack, freshStream);
          if (typeof (TrackPlayer as any).setMediaItem === 'function') {
            await (TrackPlayer as any).setMediaItem(formatted);
            await TrackPlayer.play();
          } else {
            await playTrack(updatedTrack, undefined, { preserveQueue: true });
          }

          // Arm a second 12s window for the lightweight fallback stream
          if (stallWatchdogTimer) clearTimeout(stallWatchdogTimer);
          stallWatchdogTimer = setTimeout(async () => {
            console.warn('[TrackPlayer] Watchdog: Stream still stalled after low-bitrate recovery. Auto-skipping...');
            showToast('Track unplayable, skipping to next...', 'info');
            clearStallWatchdog();
            await playNextTrack();
          }, 12000);
          return;
        }
      } catch (err) {
        console.warn('[TrackPlayer] Watchdog stream recovery failed:', err);
      }
    }

    console.warn('[TrackPlayer] Watchdog auto-skipping stalled track to next in queue');
    showToast('Track unplayable, skipping to next...', 'info');
    clearStallWatchdog();
    await playNextTrack();
  }, 14000);
}

export async function resolveStreamInfo(
  track: TrackMetadata,
  options: {
    bypassCache?: boolean;
    preferLowBitrate?: boolean;
    forceFallback?: boolean;
    excludeAdaptive?: boolean;
    excludeItags?: number[];
    excludeSources?: Array<'youtube_direct' | 'saavn' | 'backend' | 'fallback'>;
    signal?: AbortSignal;
  } = {}
): Promise<ResolvedAudioStream | null> {
  let currentTarget = track;
  registerTrackMetadata(track);

  if (track.id && (track.id.startsWith('chart_') || track.id.startsWith('new_release_'))) {
    currentTarget = await resolveTrackForPlayback(track);
  }
  if (options.signal?.aborted) return null;

  // 1. User's permanent offline downloads or local studio recordings
  const localDownloadUri = await getPermanentLocalUri(currentTarget);
  if (localDownloadUri) {
    return { url: localDownloadUri, source: 'fallback' };
  }

  // 2. Background AudioCacheService cached file:// URI (0ms instant playback unless bypassing bad cache)
  if (!options.bypassCache) {
    const cachedUri = await AudioCacheService.getCachedUri(currentTarget.id);
    if (cachedUri) {
      return { url: cachedUri, source: 'fallback' };
    }
  }

  // 3. Direct non-expired URL on track (skip stale googlevideo.com, dead invidious proxies, and expiring links)
  if (!options.bypassCache && currentTarget.url) {
    const isGoogleVideo = currentTarget.url.includes('googlevideo.com');
    const isDeadProxy = currentTarget.url.includes('invidious.f5.si') || currentTarget.url.includes('yt.omada.cafe');
    if (
      !isGoogleVideo &&
      !isDeadProxy &&
      currentTarget.url.startsWith('http') &&
      isUrlNotExpired(currentTarget.url, 180_000)
    ) {
      return { url: currentTarget.url, source: 'fallback' };
    }
  }

  // 4. In-memory 20-min URL cache + progressive stream resolver
  try {
    const stream = await getResolvedStreamInfo(currentTarget.id, {
      title: currentTarget.title,
      artist: currentTarget.artist,
      duration: currentTarget.duration,
      bypassCache: options.bypassCache,
      preferLowBitrate: options.preferLowBitrate,
      forceFallback: options.forceFallback,
      excludeAdaptive: options.excludeAdaptive,
      excludeItags: options.excludeItags,
      excludeSources: options.excludeSources,
      signal: options.signal,
    });
    if (stream?.url && (stream.url.startsWith('http') || stream.url.startsWith('file://'))) {
      return stream;
    }
  } catch {}

  // 5. Fallback for non-JioSaavn YouTube tracks lacking HLS / unbounded streams:
  // buffer bounded byte-range chunks locally and hand the local file:// URI to ExoPlayer.
  if (!options.signal?.aborted) {
    try {
      const buffered = await AudioCacheService.cacheBoundedStreamForPlayback(
        currentTarget,
        options.signal,
        options.preferLowBitrate
      );
      if (buffered?.url) {
        return {
          url: buffered.url,
          mimeType: buffered.mimeType || 'audio/mp4',
          source: 'fallback',
        };
      }
    } catch {}
  }

  return null;
}

export async function resolveStreamUrl(track: TrackMetadata, bypassCache = false): Promise<string> {
  const info = await resolveStreamInfo(track, { bypassCache });
  return info?.url || '';
}

let isMaintainingQueue = false;
let maintainingQueueStartedAt = 0;

function filterRadioQueue(candidates: TrackMetadata[], current: TrackMetadata): TrackMetadata[] {
  const normalize = (s: string) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const currentNormTitle = normalize(current?.title || '');
  const cleanCurrentId = cleanTrackId(current?.id);

  const junkTerms = [
    'karaoke', 'instrumental', 'ringtone', '8d audio',
    'slowed', 'reverb', 'bass boosted', 'tribute', 'parody'
  ];

  const currentTitleLower = (current?.title || '').toLowerCase();

  return candidates.filter((candidate) => {
    if (!candidate || !candidate.id) return false;

    const candCleanId = cleanTrackId(candidate.id);

    // Do not repeat current song (check raw and clean ID)
    if (candidate.id === current?.id || (cleanCurrentId && candCleanId === cleanCurrentId)) {
      return false;
    }

    // Do not repeat tracks recently played (check raw and prefixed variants)
    if (
      playedTrackIds.has(candidate.id) ||
      (candCleanId && (playedTrackIds.has(candCleanId) || playedTrackIds.has(`yt_${candCleanId}`)))
    ) {
      return false;
    }

    // Do not queue covers or duplicate versions of the exact same title
    const candidateNorm = normalize(candidate.title || '');
    if (candidateNorm && candidateNorm === currentNormTitle) return false;

    // Filter out low quality junk unless original song is that type
    const lowerTitle = (candidate.title || '').toLowerCase();
    const isJunk = junkTerms.some(term => lowerTitle.includes(term) && !currentTitleLower.includes(term));
    if (isJunk) return false;

    return true;
  });
}

export async function resolveVideoIdForTrack(track: TrackMetadata): Promise<string | null> {
  if (!track) return null;
  const rawId = (track.id || '').replace(/^yt_/i, '').trim();
  if (/^[a-zA-Z0-9_-]{11}$/.test(rawId)) {
    return rawId;
  }
  try {
    const { searchTracks } = require('./musicApi');
    const query = `${track.title || ''} ${track.artist || ''}`.trim();
    if (query) {
      const results = await searchTracks(query);
      const match = results.find((t: any) => t?.id && /^[a-zA-Z0-9_-]{11}$/.test(String(t.id).replace(/^yt_/i, '')));
      if (match?.id) {
        return String(match.id).replace(/^yt_/i, '').trim();
      }
    }
  } catch {}
  return null;
}

export async function fetchRadioQueue(track: TrackMetadata, sessionId: number): Promise<void> {
  try {
    const videoId = await resolveVideoIdForTrack(track);
    let rawRadioTracks: TrackMetadata[] = [];
    if (videoId) {
      rawRadioTracks = await fetchYouTubeMusicAutomix(videoId);
    }
    if (rawRadioTracks.length === 0) {
      rawRadioTracks = await getAlgorithmicRecommendations(track);
    }
    
    // Validate session before mutating queue
    if (sessionId !== activeQueueSessionId) {
      console.log('[Autoplay] Session changed, discarding stale radio queue');
      return;
    }

    const filteredTracks = filterRadioQueue(rawRadioTracks, track);

    if (filteredTracks.length > 0) {
      const existingIds = new Set<string>();
      const addIdVariants = (id?: string | null) => {
        if (!id) return;
        existingIds.add(id);
        const c = cleanTrackId(id);
        if (c) {
          existingIds.add(c);
          existingIds.add(`yt_${c}`);
        }
      };

      addIdVariants(track?.id);
      addIdVariants(currentTrack?.id);
      upNextQueue.forEach(t => addIdVariants(t?.id));

      const uniqueNewTracks = filteredTracks.filter(t => {
        if (!t?.id) return false;
        const c = cleanTrackId(t.id);
        return !existingIds.has(t.id) && (!c || !existingIds.has(c));
      });

      if (uniqueNewTracks.length > 0) {
        uniqueNewTracks.forEach(t => {
          addIdVariants(t.id);
          registerTrackMetadata(t);
        });
        upNextQueue = [...upNextQueue, ...uniqueNewTracks];

        // Seed ExoPlayer only with tracks already available locally so we don't choke current playback bandwidth
        try {
          const nativeQueue = await getNativeQueue();
          const activeIndex = (await getNativeActiveIndex()) ?? 0;
          if (nativeQueue.length - 1 - activeIndex < 2 && upNextQueue.length > 0) {
            const readyPayloads: any[] = [];
            for (const t of upNextQueue.slice(0, 2)) {
              const localUri = (await getPermanentLocalUri(t)) || (await AudioCacheService.getCachedUri(t.id));
              if (localUri) {
                readyPayloads.push(formatForTrackPlayer(t, localUri));
              }
            }
            if (sessionId === activeQueueSessionId && readyPayloads.length > 0) {
              await addTracksToNativeQueue(readyPayloads);
            }
          }
        } catch {}

        notifyQueueListeners();
        triggerNextTracksPrefetch(sessionId);
        console.log(`[Autoplay] YTM Automix Radio queue populated with ${uniqueNewTracks.length} tracks for "${track.title}"`);
      }
    }
  } catch (err) {
    console.warn('[Autoplay] Radio queue error:', err);
  }
}

export const prefetchAutoplayQueue = fetchRadioQueue;

export async function maintainMinimumQueue(
  minSize = 10, 
  sessionId?: number
): Promise<TrackMetadata[]> {
  try {
    const syncService = require('./syncService');
    if (typeof syncService.isGuest === 'function' && syncService.isGuest()) {
      return [];
    }
  } catch {}
  const assignedSessionId = typeof sessionId === 'number' ? sessionId : activeQueueSessionId;
  if (isMaintainingQueue && Date.now() - maintainingQueueStartedAt < 20000) return [];
  if (!currentTrack) return [];

  // If playlist queue has > 3 tracks ahead, keep playlist pure while seeding/refreshing next 2
  if (isPlaylistQueueActive && upNextQueue.length > 3) {
    try {
      const nativeQueue = await getNativeQueue();
      const activeIndex = (await getNativeActiveIndex()) ?? 0;
      await refreshStaleNativeQueueItems(activeIndex);
      const updatedQueue = await getNativeQueue();
      const updatedActiveIndex = (await getNativeActiveIndex()) ?? activeIndex;
      const remainingAhead = updatedQueue.length - 1 - updatedActiveIndex;

      if (remainingAhead < 2 && upNextQueue.length > 0) {
        const readyPayloads: any[] = [];
        for (const t of upNextQueue.slice(0, 2)) {
          const localUri = (await getPermanentLocalUri(t)) || (await AudioCacheService.getCachedUri(t.id));
          if (localUri) {
            readyPayloads.push(formatForTrackPlayer(t, localUri));
          }
        }
        if (assignedSessionId === activeQueueSessionId && readyPayloads.length > 0) {
          await addTracksToNativeQueue(readyPayloads);
        }
      }
      triggerNextTracksPrefetch(assignedSessionId);
    } catch {}
    return [];
  }

  if (isPlaylistQueueActive && upNextQueue.length <= 3) {
    isPlaylistQueueActive = false;
  }

  if (upNextQueue.length >= minSize) return [];

  isMaintainingQueue = true;
  maintainingQueueStartedAt = Date.now();
  const added: TrackMetadata[] = [];
  try {
    const baseTrack = upNextQueue[upNextQueue.length - 1] || currentTrack;
    if (!baseTrack) return [];

    if (assignedSessionId !== activeQueueSessionId) {
      console.log('[Queue] Dropping maintainMinimumQueue (session mismatch)');
      return [];
    }

    const videoId = await resolveVideoIdForTrack(baseTrack);
    let rawRadioTracks: TrackMetadata[] = [];
    if (videoId) {
      rawRadioTracks = await fetchYouTubeMusicAutomix(videoId);
    }
    if (rawRadioTracks.length === 0) {
      rawRadioTracks = await getAlgorithmicRecommendations(baseTrack);
    }

    if (assignedSessionId !== activeQueueSessionId) return [];

    const filteredTracks = filterRadioQueue(rawRadioTracks, currentTrack);

    if (filteredTracks.length > 0) {
      const existingIds = new Set<string>();
      const addIdVariants = (id?: string | null) => {
        if (!id) return;
        existingIds.add(id);
        const c = cleanTrackId(id);
        if (c) {
          existingIds.add(c);
          existingIds.add(`yt_${c}`);
        }
      };

      addIdVariants(currentTrack?.id);
      upNextQueue.forEach(t => addIdVariants(t?.id));

      const uniqueNewTracks = filteredTracks.filter(t => {
        if (!t?.id) return false;
        const c = cleanTrackId(t.id);
        return !existingIds.has(t.id) && (!c || !existingIds.has(c));
      });

      for (const cand of uniqueNewTracks) {
        if (upNextQueue.length >= minSize) break;
        registerTrackMetadata(cand);
        upNextQueue.push(cand);
        added.push(cand);
        addIdVariants(cand.id);
      }

      if (assignedSessionId !== activeQueueSessionId) return [];

      // Seed native ExoPlayer with any upcoming tracks already available offline/cached
      const nativeQueue = await getNativeQueue();
      const activeIndex = (await getNativeActiveIndex()) ?? 0;
      const remainingAhead = nativeQueue.length - 1 - activeIndex;

      if (remainingAhead < 2 && upNextQueue.length > 0) {
        const readyPayloads: any[] = [];
        for (const t of upNextQueue.slice(0, 2)) {
          const localUri = (await getPermanentLocalUri(t)) || (await AudioCacheService.getCachedUri(t.id));
          if (localUri) {
            readyPayloads.push(formatForTrackPlayer(t, localUri));
          }
        }
        if (assignedSessionId !== activeQueueSessionId) return [];
        if (readyPayloads.length > 0) {
          await addTracksToNativeQueue(readyPayloads);
        }
      }

      notifyQueueListeners();
      triggerNextTracksPrefetch(assignedSessionId);
      console.log(`[Queue] maintainMinimumQueue updated via YTM Automix Radio (size: ${upNextQueue.length}, added: ${added.length})`);
    }
  } catch (err) {
    console.error('[Queue] Error in maintainMinimumQueue:', err);
  } finally {
    isMaintainingQueue = false;
    maintainingQueueStartedAt = 0;
  }
  return added;
}

export async function handleActiveTrackChanged(event: any) {
  if (!event) return;
  const activeTrack = event.track || event.item || (event as any).nextTrack;
  // Guard: Ignore if item is null or during active manual track load
  if (!activeTrack) return;
  if (Date.now() < suppressTransitionUntil) return;
  if (isLoadingTrack && Date.now() - loadingStartedAt < 12000) return;

  const activeTrackId = activeTrack.id || activeTrack.mediaId;
  const cleanActiveId = cleanTrackId(activeTrackId);
  const currentIdMatches =
    activeTrackId &&
    currentTrack?.id &&
    (currentTrack.id === activeTrackId || (cleanActiveId && cleanTrackId(currentTrack.id) === cleanActiveId));

  if (activeTrackId && !currentIdMatches) {
    lastFailedTrackId = null;
    retryCount = 0;
    console.log(`[Queue] Native track changed to: ${activeTrack.title || activeTrackId}`);
    if (currentTrack) {
      playbackHistory.push(currentTrack);
      if (playbackHistory.length > 30) playbackHistory.shift();
    }

    const activeUrl = getNativeItemUrlString(activeTrack);
    currentResolvedStream = activeUrl
      ? {
          url: activeUrl,
          mimeType: activeTrack.mimeType,
          source: activeUrl.startsWith('file://')
            ? 'fallback'
            : activeUrl.includes('saavn')
              ? 'saavn'
              : 'youtube_direct',
        }
      : null;

    const nextIndex = upNextQueue.findIndex(
      (t) => t?.id === activeTrackId || (cleanActiveId && cleanTrackId(t?.id) === cleanActiveId)
    );
    if (nextIndex !== -1) {
      currentTrack = upNextQueue[nextIndex];
      upNextQueue = upNextQueue.slice(nextIndex + 1);
    } else if (upNextQueue.length > 0) {
      currentTrack = upNextQueue.shift()!;
    } else {
      currentTrack = {
        id: activeTrackId,
        title: activeTrack.title || 'Unknown Title',
        artist: activeTrack.artist || 'Unknown Artist',
        artwork: activeTrack.artwork || activeTrack.artworkUrl,
        duration: activeTrack.duration,
        url: activeUrl || undefined,
      };
    }

    if (currentTrack?.id) {
      AudioCacheService.notifyPlaybackStarted();
      playedTrackIds.add(currentTrack.id);
      if (cleanActiveId) {
        playedTrackIds.add(cleanActiveId);
        playedTrackIds.add(`yt_${cleanActiveId}`);
      }
      setLastPlayedTrack(currentTrack);
      saveListenHistory(currentTrack);
      updateAmbientColorForTrack(currentTrack);
    }

    if (isPlaylistQueueActive && upNextQueue.length <= 3) {
      isPlaylistQueueActive = false;
    }

    notifyQueueChange();
    triggerNextTracksPrefetch();

    try {
      const { isPartyActive, isHandlingRemoteSync, broadcastPartyAction } = require('./partyService');
      if (isPartyActive() && !isHandlingRemoteSync()) {
        broadcastPartyAction('TRACK_CHANGE', { track: currentTrack, queue: upNextQueue });
      }
    } catch {}
    try {
      const syncService = require('./syncService');
      if (typeof syncService.isSyncActive === 'function' && syncService.isSyncActive() && !syncService.isHandlingRemoteSync()) {
        syncService.broadcastTrackChange(currentTrack, upNextQueue);
      }
    } catch {}
  }

  // Refresh any expiring native queue items, seed cached upcoming tracks, replenish at <= 3, and prefetch next 2
  try {
    const initialActiveIndex = (await getNativeActiveIndex()) ?? 0;
    await refreshStaleNativeQueueItems(initialActiveIndex);

    const nativeQueue = await getNativeQueue();
    const activeIndex = (await getNativeActiveIndex()) ?? initialActiveIndex;
    const remainingAhead = nativeQueue.length - 1 - activeIndex;

    if (remainingAhead < 2 && upNextQueue.length > 0) {
      const nextToSeed = upNextQueue[0];
      const localUri =
        (await getPermanentLocalUri(nextToSeed)) ||
        (await AudioCacheService.getCachedUri(nextToSeed.id));
      if (localUri) {
        await addTracksToNativeQueue([formatForTrackPlayer(nextToSeed, localUri)]);
      }
    }

    // Ensure queue replenishes reliably when <= 3 tracks remain ahead
    if (upNextQueue.length <= 3 || !isPlaylistQueueActive) {
      await maintainMinimumQueue(10);
    }
    triggerNextTracksPrefetch();
  } catch (replenishErr) {
    console.warn('[Queue] Replenish error in handleActiveTrackChanged:', replenishErr);
  }
}

export async function handleEmergencyQueueEnded() {
  if (isLoadingTrack && Date.now() - loadingStartedAt < 12000) return;
  if (
    (isAutoTransitioning && Date.now() - autoTransitionStartedAt < 12000) ||
    Date.now() - lastAutoTransitionAt < 1200
  ) {
    return;
  }
  isAutoTransitioning = true;
  autoTransitionStartedAt = Date.now();
  try {
    if (await handleTrackEndedForSleepTimer()) return;
    let repeatMode = RepeatMode.Off;
    try {
      repeatMode = TrackPlayer.getRepeatMode();
    } catch {}
    if (repeatMode !== RepeatMode.Off) return;

    if (upNextQueue.length > 0) {
      const next = upNextQueue[0];
      await playTrack(next, undefined, { fromQueue: true });
    } else {
      isPlaylistQueueActive = false;
      await maintainMinimumQueue(10);
      if (upNextQueue.length > 0) {
        const next = upNextQueue[0];
        await playTrack(next, undefined, { fromQueue: true });
      }
    }
  } catch (err) {
    console.warn('[Queue] Emergency queue ended error:', err);
  } finally {
    isAutoTransitioning = false;
    autoTransitionStartedAt = 0;
    lastAutoTransitionAt = Date.now();
  }
}

export const handleAutoplayTransition = handleEmergencyQueueEnded;

export async function playNextTrack(forcedTrackIndex?: number) {
  if (isResolvingAutoplay && Date.now() - resolvingAutoplayStartedAt < 12000) return;
  isResolvingAutoplay = true;
  resolvingAutoplayStartedAt = Date.now();

  try {
    if (typeof forcedTrackIndex === 'number' && forcedTrackIndex >= 0 && forcedTrackIndex < upNextQueue.length) {
      const chosen = upNextQueue[forcedTrackIndex];
      if (chosen) {
        await playTrack(chosen, undefined, { fromQueue: true });
      }
      return;
    }

    if (upNextQueue.length > 0) {
      const next = upNextQueue[0];
      await playTrack(next, undefined, { fromQueue: true });
      return;
    }

    isPlaylistQueueActive = false;
    await maintainMinimumQueue(10);
    if (upNextQueue.length > 0) {
      const next = upNextQueue[0];
      await playTrack(next, undefined, { fromQueue: true });
    }
  } catch (err) {
    console.error('[Queue] playNextTrack error:', err);
  } finally {
    isResolvingAutoplay = false;
    resolvingAutoplayStartedAt = 0;
  }
}

export async function playPreviousTrack() {
  try {
    const progress = await TrackPlayer.getProgress();
    if (progress && typeof progress.position === 'number' && progress.position > 3) {
      await TrackPlayer.seekTo(0);
      return;
    }

    if (playbackHistory.length > 0) {
      const prevTrack = playbackHistory.pop();
      if (prevTrack) {
        if (currentTrack) {
          upNextQueue.unshift(currentTrack);
          notifyQueueChange();
        }
        await playTrack(prevTrack, undefined, { fromQueue: true, isPrevious: true });
        return;
      }
    }

    // Edge case: first track in queue/session, seek to beginning
    await TrackPlayer.seekTo(0);
  } catch (err) {
    console.warn('Error in playPreviousTrack:', err);
    try { await TrackPlayer.seekTo(0); } catch {}
  }
}

function broadcastSyncPlayIfActive(positionSec?: number) {
  try {
    const syncService = require('./syncService');
    if (
      typeof syncService.isSyncActive === 'function' &&
      syncService.isSyncActive() &&
      !syncService.isHandlingRemoteSync()
    ) {
      const pos = typeof positionSec === 'number' ? positionSec : TrackPlayer.getProgress()?.position || 0;
      syncService.broadcastPlay(pos);
    }
  } catch {}
}

export async function handleRemotePlay(): Promise<void> {
  if (isHandlingRemotePlay && Date.now() - remotePlayStartedAt < 10000) return;
  isHandlingRemotePlay = true;
  remotePlayStartedAt = Date.now();
  try {
    await setupPlayer();

    let state: any = PlaybackState.Idle;
    let isCurrentlyPlaying = false;
    let activeNativeItem: any = null;
    let resumePositionSec = 0;

    try { state = await Promise.resolve(TrackPlayer.getPlaybackState()); } catch {}
    try { isCurrentlyPlaying = Boolean(await Promise.resolve(TrackPlayer.isPlaying())); } catch {}
    try { activeNativeItem = await Promise.resolve(TrackPlayer.getActiveMediaItem()); } catch {}
    try {
      const progress = await Promise.resolve(TrackPlayer.getProgress());
      if (progress && typeof progress.position === 'number' && Number.isFinite(progress.position) && progress.position > 0) {
        resumePositionSec = progress.position;
      }
    } catch {}

    if (isCurrentlyPlaying) {
      broadcastSyncPlayIfActive(resumePositionSec);
      return;
    }

    const activeItemId = activeNativeItem?.id || activeNativeItem?.mediaId;
    const activeUrl = getNativeItemUrlString(activeNativeItem);
    const targetTrack: TrackMetadata | null =
      currentTrack ||
      (activeItemId
        ? {
            id: activeItemId,
            title: activeNativeItem?.title || 'Unknown Title',
            artist: activeNativeItem?.artist || 'Unknown Artist',
            artwork: activeNativeItem?.artwork || activeNativeItem?.artworkUrl,
            duration: activeNativeItem?.duration,
            url: activeUrl || undefined,
          }
        : getLastPlayedTrack());

    const stateStr = String(state || '').toLowerCase();
    const isResumableState =
      stateStr === 'ready' ||
      stateStr === 'paused' ||
      stateStr === 'buffering';

    if (isResumableState && activeNativeItem && isNativeItemFresh(activeNativeItem)) {
      console.log('[TrackPlayerService] RemotePlay: resuming active track & running 2.5s health check');
      try {
        await Promise.resolve(TrackPlayer.play());
      } catch {}

      const deadline = Date.now() + 2500;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 250));
        let nowPlaying = false;
        let nowState = '';
        try { nowPlaying = Boolean(await Promise.resolve(TrackPlayer.isPlaying())); } catch {}
        try { nowState = String((await Promise.resolve(TrackPlayer.getPlaybackState())) || '').toLowerCase(); } catch {}

        if (nowPlaying || nowState === 'playing') {
          broadcastSyncPlayIfActive(resumePositionSec);
          return;
        }
        if (nowState === 'error' || nowState === 'ended') {
          break;
        }
      }
      console.warn('[TrackPlayerService] RemotePlay: track failed 2.5s health check, recovering fresh stream...');
    } else {
      console.log(`[TrackPlayerService] RemotePlay: recovering directly (state=${stateStr}, hasItem=${Boolean(activeNativeItem)})`);
    }

    const recoveryPositionSec = stateStr === 'ended' ? 0 : resumePositionSec;
    if (targetTrack && targetTrack.id) {
      invalidateStreamCache(targetTrack.id);
      const shouldDropLocalCache = activeUrl.startsWith('file://') && stateStr !== 'ended';
      if (shouldDropLocalCache) {
        await AudioCacheService.deleteCachedTrack(targetTrack.id).catch(() => {});
      }
      await playTrack(targetTrack, undefined, {
        preserveQueue: true,
        forceFallback: true,
        bypassCache: shouldDropLocalCache || !activeUrl.startsWith('file://'),
        resumePositionSec: recoveryPositionSec,
      });
      broadcastSyncPlayIfActive(recoveryPositionSec);
      return;
    }

    if (upNextQueue.length === 0) {
      isPlaylistQueueActive = false;
      await maintainMinimumQueue(10);
    }
    if (upNextQueue.length > 0) {
      await playTrack(upNextQueue[0], undefined, {
        fromQueue: true,
        forceFallback: true,
        bypassCache: true,
      });
      broadcastSyncPlayIfActive(0);
    }
  } catch (err) {
    console.warn('[TrackPlayerService] handleRemotePlay error:', err);
  } finally {
    isHandlingRemotePlay = false;
    remotePlayStartedAt = 0;
  }
}

export async function handleRemotePause(): Promise<void> {
  try {
    await Promise.resolve(TrackPlayer.pause());
  } catch {}
  try {
    const syncService = require('./syncService');
    if (typeof syncService.isSyncActive === 'function' && syncService.isSyncActive() && !syncService.isHandlingRemoteSync()) {
      const p = (await Promise.resolve(TrackPlayer.getProgress()))?.position || 0;
      syncService.broadcastPause(p);
    }
  } catch {}
}

export async function handleRemoteNext(): Promise<void> {
  await playNextTrack();
  try {
    const syncService = require('./syncService');
    if (typeof syncService.isSyncActive === 'function' && syncService.isSyncActive() && !syncService.isHandlingRemoteSync()) {
      syncService.broadcastTrackChange(currentTrack, upNextQueue);
    }
  } catch {}
}

export async function handleRemotePrevious(): Promise<void> {
  await playPreviousTrack();
  try {
    const syncService = require('./syncService');
    if (typeof syncService.isSyncActive === 'function' && syncService.isSyncActive() && !syncService.isHandlingRemoteSync()) {
      syncService.broadcastTrackChange(currentTrack, upNextQueue);
    }
  } catch {}
}

export async function handleRemoteSeek(position?: number): Promise<void> {
  if (typeof position !== 'number' || !Number.isFinite(position)) return;
  try {
    await Promise.resolve(TrackPlayer.seekTo(position));
  } catch {}
  try {
    const syncService = require('./syncService');
    if (typeof syncService.isSyncActive === 'function' && syncService.isSyncActive() && !syncService.isHandlingRemoteSync()) {
      syncService.broadcastSeek(position);
    }
  } catch {}
}

export async function handlePlaybackError(error: any): Promise<void> {
  console.warn('[TrackPlayer] Playback error encountered:', error);
  clearStallWatchdog();
  const failedId = currentTrack?.id;
  if (failedId) {
    invalidateStreamCache(failedId);
    await AudioCacheService.deleteCachedTrack(failedId).catch(() => {});
  }

  if (currentTrack && failedId && lastFailedTrackId !== failedId) {
    lastFailedTrackId = failedId;
    retryCount = 1;
    try {
      showToast('Switching to alternate audio stream...', 'info');
      const failedWasAdaptive =
        currentResolvedStream?.isAdaptive === true ||
        Boolean(
          currentResolvedStream?.url &&
            currentResolvedStream.url.includes('googlevideo.com') &&
            !currentResolvedStream.url.includes('itag=18')
        );
      let fallbackStream = await getResolvedStreamInfo(failedId, {
        title: currentTrack.title,
        artist: currentTrack.artist,
        duration: currentTrack.duration,
        bypassCache: true,
        preferLowBitrate: !failedWasAdaptive,
        forceFallback: true,
        excludeAdaptive: failedWasAdaptive,
        excludeItags: currentResolvedStream?.itag ? [currentResolvedStream.itag] : undefined,
        excludeSources: currentResolvedStream?.source === 'saavn' ? ['saavn'] : undefined,
      });
      if (!fallbackStream?.url && !currentResolvedStream?.url?.startsWith('file://')) {
        const buffered = await AudioCacheService.cacheBoundedStreamForPlayback(
          currentTrack,
          undefined,
          !failedWasAdaptive
        );
        if (buffered?.url) {
          fallbackStream = {
            url: buffered.url,
            mimeType: buffered.mimeType || 'audio/mp4',
            source: 'fallback',
          };
        }
      }
      if (fallbackStream?.url && currentTrack?.id === failedId) {
        currentResolvedStream = fallbackStream;
        const formatted = formatForTrackPlayer(currentTrack, fallbackStream);
        if (typeof (TrackPlayer as any).setMediaItem === 'function') {
          suppressTransitionUntil = Date.now() + 500;
          await (TrackPlayer as any).setMediaItem(formatted);
          await TrackPlayer.play();
        } else {
          await playTrack({ ...currentTrack, url: fallbackStream.url }, undefined, {
            preserveQueue: true,
            forceFallback: true,
            bypassCache: true,
          });
        }
        return;
      }
    } catch (recoveryErr) {
      console.warn('[TrackPlayer] PlaybackError alternate fallback recovery failed:', recoveryErr);
    }
  }

  showToast('Track unplayable, skipping to next...', 'info');
  try {
    await playNextTrack();
  } catch (e) {
    console.warn('[TrackPlayer] playNextTrack failed after error:', e);
  }
}

export async function handlePlaybackStateChanged(event: any): Promise<void> {
  const rawState = event?.state;
  const stateStr = typeof rawState === 'string' ? rawState.toLowerCase() : '';
  if (rawState === PlaybackState.Buffering || stateStr === 'buffering' || stateStr === 'loading') {
    startStallWatchdog();
  } else if (rawState === PlaybackState.Ready || stateStr === 'ready' || stateStr === 'playing') {
    clearStallWatchdog();
  } else if (rawState === PlaybackState.Ended || stateStr === 'ended') {
    clearStallWatchdog();
    await handleEmergencyQueueEnded();
  } else if (rawState === PlaybackState.Error || stateStr === 'error') {
    clearStallWatchdog();
  }
}

export async function setupPlayer(): Promise<boolean> {
  if (isPlayerSetup) return true;
  try {
    // Note: @rntp/player v5.8.0 uses ExoPlayer DefaultLoadControl natively and does not expose
    // minBuffer/maxBuffer/playBuffer/backBuffer in PlayerConfig.
    TrackPlayer.setupPlayer({
      android: {
        taskRemovedBehavior: 'stop',
        wakeMode: 'network',
      }
    });
    AudioCacheService.initAudioCache().catch(() => {});

    TrackPlayer.setCommands({
      capabilities: [
        PlayerCommand.PlayPause,
        PlayerCommand.Next,
        PlayerCommand.Previous,
        PlayerCommand.Seek,
      ],
      handling: 'hybrid', // Required to fire JS background events on V5
      perCommandHandling: {
        [PlayerCommand.Next]: 'js',
        [PlayerCommand.Previous]: 'js',
        [PlayerCommand.PlayPause]: 'js',
        [PlayerCommand.Seek]: 'native',
      }
    });

    if (typeof (TrackPlayer as any).updateOptions === 'function') {
      try {
        await (TrackPlayer as any).updateOptions({
          progressUpdateEventInterval: 0.25,
          android: {
            appKilledPlaybackBehavior: AppKilledPlaybackBehavior.StopPlaybackAndRemoveNotification,
          },
          capabilities: [
            Capability.Play,
            Capability.Pause,
            Capability.SkipToNext,
            Capability.SkipToPrevious,
            Capability.SeekTo,
          ],
          notificationCapabilities: [
            Capability.Play,
            Capability.Pause,
            Capability.SkipToNext,
            Capability.SkipToPrevious,
            Capability.SeekTo,
          ],
          // Crucial: Android compact notification only has room for 3 actions
          compactCapabilities: [
            Capability.SkipToPrevious,
            Capability.Play,
            Capability.SkipToNext,
          ],
        });
      } catch (err) {
        console.log('[TrackPlayerService] Optional updateOptions call skipped:', err);
      }
    }

    if (!isListenersAttached) {
      // 1. Listen for native track transitions (ExoPlayer automatically advancing in foreground & background)
      TrackPlayer.addEventListener(Event.MediaItemTransition, async (event: any) => {
        await handleActiveTrackChanged(event);
      });

      const activeTrackChangedEvent = (Event as any).PlaybackActiveTrackChanged;
      if (activeTrackChangedEvent) {
        TrackPlayer.addEventListener(activeTrackChangedEvent as any, async (event: any) => {
          await handleActiveTrackChanged(event);
        });
      }

      // 2. Emergency fallback ONLY if native queue completely empties
      const queueEndedEvent = (Event as any).PlaybackQueueEnded || 'event.playback-queue-ended';
      TrackPlayer.addEventListener(queueEndedEvent as any, async () => {
        console.log('[TrackPlayerService] PlaybackQueueEnded emergency fallback triggered');
        await handleEmergencyQueueEnded();
      });

      // 3. Remote control events from lockscreen, notification shade, Bluetooth, or headset
      TrackPlayer.addEventListener(Event.RemoteNext, async () => {
        console.log('[TrackPlayerService] RemoteNext triggered from media notification/controls');
        await handleRemoteNext();
      });

      TrackPlayer.addEventListener(Event.RemotePrevious, async () => {
        console.log('[TrackPlayerService] RemotePrevious triggered from media notification/controls');
        await handleRemotePrevious();
      });

      TrackPlayer.addEventListener(Event.RemotePlay, async () => {
        console.log('[TrackPlayerService] RemotePlay triggered');
        await handleRemotePlay();
      });

      TrackPlayer.addEventListener(Event.RemotePause, async () => {
        console.log('[TrackPlayerService] RemotePause triggered');
        await handleRemotePause();
      });

      TrackPlayer.addEventListener(Event.RemoteSeek, async (event: any) => {
        console.log('[TrackPlayerService] RemoteSeek triggered', event?.position);
        await handleRemoteSeek(event?.position);
      });

      // 4. Playback error recovery: invalidate stale URL/cached file and try alternate fallback once before skipping
      TrackPlayer.addEventListener(Event.PlaybackError, async (error: any) => {
        await handlePlaybackError(error);
      });

      // 5. Playback state monitoring for stall watchdog and queue-ended recovery
      TrackPlayer.addEventListener(Event.PlaybackStateChanged, async (event: any) => {
        await handlePlaybackStateChanged(event);
      });

      TrackPlayer.addEventListener(Event.IsPlayingChanged, async (event: any) => {
        if (event?.playing) {
          clearStallWatchdog();
        }
      });

      // 6. Sleep timer background & progress check
      TrackPlayer.addEventListener(Event.PlaybackProgressUpdated, async () => {
        await checkSleepTimerExpiration();
      });

      isListenersAttached = true;
    }

    isPlayerSetup = true;
    try {
      await TrackPlayer.setRepeatMode(RepeatMode.Off);
    } catch (repeatErr) {
      console.warn('[TrackPlayerService] Failed to set initial repeat mode:', repeatErr);
    }
    // Allow Android MediaController async connection to finish
    await new Promise((r) => setTimeout(r, 150));
    return true;
  } catch (e: any) {
    if (e?.message?.includes('already set up') || e?.message?.includes('Already set up')) {
      isPlayerSetup = true;
      try {
        await TrackPlayer.setRepeatMode(RepeatMode.Off);
      } catch {}
      return true;
    }
    console.error('setupPlayer initialization error:', e);
    return false;
  }
}

export async function setPlayerVolume(volume: number) {
  const clamped = Math.max(0, Math.min(1, volume));
  if (typeof TrackPlayer.setVolume === 'function') {
    await TrackPlayer.setVolume(clamped);
  }
}

export const load = (TrackPlayer as any).load;
export const setMediaItem = (TrackPlayer as any).setMediaItem;
export const setMediaItems = (TrackPlayer as any).setMediaItems;
export const addMediaItem = (TrackPlayer as any).addMediaItem;
export const play = (TrackPlayer as any).play;
export const getPlaybackState = (TrackPlayer as any).getPlaybackState;
export const getActiveMediaItem = (TrackPlayer as any).getActiveMediaItem;
export const getQueue = (TrackPlayer as any).getQueue;

export async function addTracks(tracks: any[]) {
  await TrackPlayer.setMediaItems(tracks);
  TrackPlayer.setRepeatMode(RepeatMode.Off);
}

export async function toggleLoopMode() {
  const currentMode = TrackPlayer.getRepeatMode();
  let nextMode = RepeatMode.Off;
  
  if (currentMode === RepeatMode.Off) {
    nextMode = RepeatMode.One;
  } else if (currentMode === RepeatMode.One) {
    nextMode = RepeatMode.All;
  } else {
    nextMode = RepeatMode.Off;
  }
  
  TrackPlayer.setRepeatMode(nextMode);
  return nextMode;
}

export function formatForTrackPlayer(
  metadata: TrackMetadata,
  resolvedOrStream?: string | ResolvedAudioStream,
  matchedUA?: string
) {
  const streamObj =
    resolvedOrStream && typeof resolvedOrStream === 'object' ? resolvedOrStream : null;
  const rawUrl = streamObj
    ? streamObj.url
    : (typeof resolvedOrStream === 'string' && resolvedOrStream) || metadata.url || '';

  const normalizedUrl = rawUrl.startsWith('/') ? `file://${rawUrl}` : rawUrl;
  const isLocalFile = normalizedUrl.startsWith('file://');

  if (isLocalFile) {
    return {
      id: metadata.id,
      mediaId: metadata.id,
      url: normalizedUrl,
      title: metadata.title || 'Unknown Title',
      artist: metadata.artist || 'Unknown Artist',
      artwork: metadata.artwork || undefined,
      artworkUrl: metadata.artwork || undefined,
      duration: metadata.duration,
      extras: {
        resolvedAt: 0,
        isLocalFile: true,
        trackId: metadata.id,
      },
      ...(streamObj?.mimeType ? { mimeType: streamObj.mimeType } : {}),
    };
  }

  const defaultUa = normalizedUrl.includes('c=IOS')
    ? 'com.google.ios.youtube/20.11.6 (iPhone16,2; U; CPU iOS 18_1 like Mac OS X)'
    : normalizedUrl.includes('c=ANDROID_VR')
      ? 'com.google.android.apps.youtube.vr.oculus/1.61.48 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip'
      : normalizedUrl.includes('c=ANDROID')
        ? 'com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip'
        : normalizedUrl.includes('c=MWEB')
          ? 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Mobile Safari/537.36'
          : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

  const headers = streamObj?.headers || {
    'User-Agent': matchedUA || defaultUa,
    'Accept': '*/*',
  };

  return {
    id: metadata.id,
    mediaId: metadata.id,
    // @rntp/player TrackPlayerMediaItem.parseUrl reads headers from { uri, headers }
    url: {
      uri: normalizedUrl,
      headers,
    },
    title: metadata.title || 'Unknown Title',
    artist: metadata.artist || 'Unknown Artist',
    artwork: metadata.artwork || undefined,
    artworkUrl: metadata.artwork || undefined,
    duration: metadata.duration,
    extras: {
      resolvedAt: Date.now(),
      isLocalFile: false,
      trackId: metadata.id,
    },
    ...(streamObj?.mimeType ? { mimeType: streamObj.mimeType } : {}),
  };
}

export async function executeSeamlessTransition(
  track: TrackMetadata,
  playUrlOrStream: string | ResolvedAudioStream,
  matchedUA?: string
): Promise<void> {
  updateAmbientColorForTrack(track);
  const formatted = formatForTrackPlayer(track, playUrlOrStream, matchedUA);
  try {
    if (typeof (TrackPlayer as any).add === 'function') {
      await (TrackPlayer as any).add([formatted], 0);
    } else if (typeof (TrackPlayer as any).insertMediaItem === 'function') {
      await (TrackPlayer as any).insertMediaItem(0, formatted);
    } else if (typeof (TrackPlayer as any).addMediaItems === 'function') {
      await (TrackPlayer as any).addMediaItems([formatted]);
    }
  } catch (err) {
    console.warn('[TrackPlayerService] add track error in seamless transition:', err);
  }

  try {
    if (typeof (TrackPlayer as any).skip === 'function') {
      await (TrackPlayer as any).skip(0);
    } else if (typeof (TrackPlayer as any).skipToIndex === 'function') {
      await (TrackPlayer as any).skipToIndex(0);
    }
  } catch (err) {
    console.warn('[TrackPlayerService] skip error in seamless transition:', err);
  }

  try {
    const currentQueue = await getNativeQueue();
    if (currentQueue.length > 2) {
      if (typeof (TrackPlayer as any).remove === 'function') {
        await (TrackPlayer as any).remove([1]);
      } else if (typeof (TrackPlayer as any).removeMediaItem === 'function') {
        await (TrackPlayer as any).removeMediaItem(1);
      }
    }
  } catch {}

  resetSleepPaused();

  if (typeof play === 'function') {
    await play();
  } else {
    await TrackPlayer.play();
  }
}

export async function playFromQueue(index: number): Promise<void> {
  if (index < 0 || index >= upNextQueue.length) return;

  try {
    // 1. Extract the target track
    const targetTrack = upNextQueue[index];
    if (!targetTrack || !targetTrack.id) return;

    // 2. Push currentTrack and all bypassed items [0...index-1] into playbackHistory
    if (currentTrack && currentTrack.id) {
      playbackHistory.push(currentTrack);
    }
    const bypassed = upNextQueue.slice(0, index);
    if (bypassed.length > 0) {
      playbackHistory.push(...bypassed);
    }
    if (playbackHistory.length > 30) {
      playbackHistory = playbackHistory.slice(playbackHistory.length - 30);
    }

    // 3. Play the target track from queue
    await playTrack(targetTrack, undefined, { fromQueue: true });
  } catch (err) {
    console.warn('[Queue] Error playing track from queue:', err);
  }
}

export async function playTrack(
  selectedTrack: TrackMetadata, 
  newQueue?: TrackMetadata[],
  options?: {
    fromQueue?: boolean;
    isPrevious?: boolean;
    preserveQueue?: boolean;
    forceFallback?: boolean;
    bypassCache?: boolean;
    resumePositionSec?: number;
  } | boolean
): Promise<void> {
  // Cancel any stale in-flight resolution from a previous tap so slow networks don't hijack playback
  if (activePlayAbortController) {
    try { activePlayAbortController.abort(); } catch {}
  }
  const playAbortController = new AbortController();
  activePlayAbortController = playAbortController;

  // Pause any in-flight background cache transfers while resolving & starting the new active song
  AudioCacheService.cancelAllPrefetches().catch(() => {});
  clearStallWatchdog();
  lastFailedTrackId = null;
  retryCount = 0;

  const isFromQueue = typeof options === 'boolean' ? options : options?.fromQueue === true;
  const isPrevious = typeof options === 'object' && options?.isPrevious === true;
  const preserveQueue = typeof options === 'object' && options?.preserveQueue === true;
  const forceFallback = typeof options === 'object' && options?.forceFallback === true;
  const bypassCache = typeof options === 'object' && options?.bypassCache === true;
  const resumePositionSec =
    typeof options === 'object' &&
    typeof options?.resumePositionSec === 'number' &&
    Number.isFinite(options.resumePositionSec) &&
    options.resumePositionSec > 0
      ? options.resumePositionSec
      : 0;

  isLoadingTrack = true;
  loadingStartedAt = Date.now();

  try {
    let initialTrack = selectedTrack;
    registerTrackMetadata(selectedTrack);
    if (selectedTrack?.id && (selectedTrack.id.startsWith('chart_') || selectedTrack.id.startsWith('new_release_'))) {
      initialTrack = await resolveTrackForPlayback(selectedTrack);
    }
    if (playAbortController.signal.aborted) return;

    const safeTrack = sanitizeTrack(initialTrack);
    if (!safeTrack || !safeTrack.id) {
      console.warn('[TrackPlayerService] playTrack called without valid track');
      return;
    }

    const isPlayerReady = await setupPlayer();
    if (playAbortController.signal.aborted) return;
    if (!isPlayerReady) {
      console.warn('[TrackPlayerService] TrackPlayer setup failed or service unavailable');
      return;
    }

    activeQueueSessionId++;
    const currentSession = activeQueueSessionId;

    const previousTrack = currentTrack;
    currentTrack = safeTrack;

    const cleanTargetId = cleanTrackId(safeTrack.id);

    if (Array.isArray(newQueue) && newQueue.length > 0) {
      isPlaylistQueueActive = true;
      const sanitizedQueue = sanitizeTrackList(newQueue);
      sanitizedQueue.forEach(registerTrackMetadata);
      const idx = sanitizedQueue.findIndex(t => {
        if (!t?.id) return false;
        return t.id === safeTrack.id || (cleanTargetId && cleanTrackId(t.id) === cleanTargetId);
      });
      if (idx !== -1) {
        playbackHistory = sanitizedQueue.slice(0, idx);
        upNextQueue = sanitizedQueue.slice(idx + 1);
      } else {
        playbackHistory = [];
        upNextQueue = [...sanitizedQueue];
      }
    } else if (isPrevious || preserveQueue) {
      // Backwards navigation or current-track stream recovery:
      // Preserve upNextQueue, playbackHistory, and isPlaylistQueueActive intact.
      upNextQueue = upNextQueue.filter(t => {
        if (!t?.id) return false;
        return t.id !== safeTrack.id && (cleanTargetId ? cleanTrackId(t.id) !== cleanTargetId : true);
      });
    } else if (
      isFromQueue || 
      upNextQueue.some(t => t?.id === safeTrack.id || (cleanTargetId && cleanTrackId(t?.id) === cleanTargetId))
    ) {
      if (previousTrack && previousTrack.id && previousTrack.id !== safeTrack.id) {
        const alreadyInRecentHistory = playbackHistory.slice(-5).some(t => t.id === previousTrack.id);
        if (!alreadyInRecentHistory) {
          playbackHistory.push(previousTrack);
          if (playbackHistory.length > 30) playbackHistory.shift();
        }
      }

      const queueIndex = upNextQueue.findIndex(t => {
        if (!t?.id) return false;
        return t.id === safeTrack.id || (cleanTargetId && cleanTrackId(t.id) === cleanTargetId);
      });
      upNextQueue = queueIndex !== -1 ? upNextQueue.slice(queueIndex + 1) : [];
      if (upNextQueue.length === 0) {
        isPlaylistQueueActive = false;
      }
    } else {
      isPlaylistQueueActive = false;
      playbackHistory = [];
      upNextQueue = [];
    }

    // Ensure safeTrack itself is never present in upNextQueue
    upNextQueue = upNextQueue.filter(t => {
      if (!t?.id) return false;
      return t.id !== safeTrack.id && (cleanTargetId ? cleanTrackId(t.id) !== cleanTargetId : true);
    });
    upNextQueue.forEach(registerTrackMetadata);

    if (!isFromQueue && !isPrevious && !preserveQueue) {
      isShuffleActive = false;
      preShuffleUpNextQueue = [];
      notifyShuffleListeners();
    }

    playedTrackIds.add(currentTrack.id);
    if (cleanTargetId) {
      playedTrackIds.add(cleanTargetId);
      playedTrackIds.add(`yt_${cleanTargetId}`);
    }
    setLastPlayedTrack(currentTrack);
    saveListenHistory(currentTrack);
    updateAmbientColorForTrack(currentTrack);
    notifyQueueListeners();

    // Resolve playback URL: 1) permanent offline download, 2) AudioCacheService local file, 3) progressive stream URL
    currentResolvedStream = null;
    const resolvedStream = await resolveStreamInfo(currentTrack, {
      bypassCache,
      forceFallback,
      signal: playAbortController.signal,
    });
    if (playAbortController.signal.aborted || currentSession !== activeQueueSessionId) {
      return;
    }

    if (!resolvedStream?.url || (!resolvedStream.url.startsWith('http') && !resolvedStream.url.startsWith('file://'))) {
      showToast('Could not load audio stream. Check connection.', 'alert-circle');
      return;
    }

    currentResolvedStream = resolvedStream;

    const isLocalPlayback = resolvedStream.url.startsWith('file://');
    if (!isLocalPlayback) {
      startStallWatchdog(currentTrack.id);
    }

    if (AppState.currentState === 'active') {
      if (typeof (TrackPlayer as any).reset === 'function') {
        try { await (TrackPlayer as any).reset(); } catch {}
      }
      if (typeof (TrackPlayer as any).clear === 'function') {
        try { await (TrackPlayer as any).clear(); } catch {}
      }
    }

    // Only pre-seed next tracks into ExoPlayer if already available locally on disk
    // so the active track gets 100% of network bandwidth on slow connections.
    const readySeedNext: any[] = [];
    for (const t of upNextQueue
      .filter(item => item?.id && item.id !== safeTrack.id && (cleanTargetId ? cleanTrackId(item.id) !== cleanTargetId : true))
      .slice(0, 2)) {
      const localUri = (await getPermanentLocalUri(t)) || (await AudioCacheService.getCachedUri(t.id));
      if (localUri) {
        readySeedNext.push(formatForTrackPlayer(t, localUri));
      }
    }

    if (playAbortController.signal.aborted || currentSession !== activeQueueSessionId) {
      return;
    }

    const seed = [
      formatForTrackPlayer(currentTrack || safeTrack, resolvedStream),
      ...readySeedNext,
    ];

    suppressTransitionUntil = Date.now() + 600;

    if (typeof (TrackPlayer as any).setMediaItems === 'function') {
      await (TrackPlayer as any).setMediaItems(seed, 0);
    } else if (typeof setMediaItems === 'function') {
      await setMediaItems(seed, 0);
    } else if (typeof (TrackPlayer as any).add === 'function') {
      await (TrackPlayer as any).add(seed);
    } else {
      await addTracksToNativeQueue(seed);
    }

    if (resumePositionSec > 0.5) {
      try {
        await TrackPlayer.seekTo(resumePositionSec);
      } catch {}
    }

    resetSleepPaused();

    if (typeof TrackPlayer.play === 'function') {
      await TrackPlayer.play();
    } else if (typeof play === 'function') {
      await play();
    }

    // Mark actual playback start time so background prefetch waits ~1.5s from playback start
    AudioCacheService.notifyPlaybackStarted();
    notifyQueueListeners();

    // Schedule non-blocking background prefetch of next 2 tracks (waits ~1.5s from play start)
    triggerNextTracksPrefetch(currentSession);

    // Replenish queue slightly after playback begins so radio API doesn't compete with initial audio bytes
    if (!isPrevious) {
      setTimeout(() => {
        if (currentSession !== activeQueueSessionId) return;
        if (!isPlaylistQueueActive || upNextQueue.length <= 3) {
          fetchRadioQueue(safeTrack, currentSession).catch(() => {});
        } else {
          maintainMinimumQueue(10, currentSession).catch(() => {});
        }
      }, 450);
    }

    try {
      const { isPartyActive, isHandlingRemoteSync, broadcastPartyAction } = require('./partyService');
      if (isPartyActive() && !isHandlingRemoteSync()) {
        broadcastPartyAction('TRACK_CHANGE', { track: currentTrack, queue: upNextQueue });
      }
    } catch {}
    try {
      const syncService = require('./syncService');
      if (typeof syncService.isSyncActive === 'function' && syncService.isSyncActive() && !syncService.isHandlingRemoteSync()) {
        syncService.broadcastTrackChange(currentTrack, upNextQueue);
      }
    } catch {}
  } catch (error: any) {
    console.error('[TrackPlayerService] playTrack error:', error);
  } finally {
    if (activePlayAbortController === playAbortController) {
      activePlayAbortController = null;
    }
    if (activePlayAbortController === null) {
      isLoadingTrack = false;
      loadingStartedAt = 0;
    }
  }
}


export async function PlaybackService() {
  // Headless background playback service handler stub
}

export {
  initSleepTimer,
  setSleepTimer,
  setCustomSleepTimer,
  clearSleepTimer,
  cancelSleepTimer,
  getSleepTimerRemaining,
  getSleepTimerState,
  isSleepTimerActive,
  subscribeToSleepTimer,
  checkSleepTimerExpiration,
  handleTrackEndedForSleepTimer,
  resetSleepPaused,
} from './sleepTimerService';

