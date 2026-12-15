import { Alert, Platform } from 'react-native';
import { TrackMetadata, Playlist, getListenHistory } from '../utils/storage';

const API_BASE = 'https://sukoon-api.vercel.app';
const DEFAULT_REQUEST_TIMEOUT_MS = 8000;
const FAST_FALLBACK_THRESHOLD_MS = 2500;
const STREAM_CACHE_TTL_MS = 20 * 60 * 1000; // 20 minutes

const IOS_PLAYER_UA =
  'com.google.ios.youtube/20.11.6 (iPhone16,2; U; CPU iOS 18_1 like Mac OS X)';
const ANDROID_PLAYER_UA =
  'com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip';
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';
const MWEB_PLAYER_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Mobile Safari/537.36';
const PLAYER_CIPHER_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

export interface ResolvedAudioStream {
  url: string;
  headers?: Record<string, string>;
  bitrateKbps?: number;
  mimeType?: string;
  itag?: number;
  isAdaptive?: boolean;
  requiresBoundedChunks?: boolean;
  contentLength?: number;
  source: 'youtube_direct' | 'saavn' | 'backend' | 'fallback';
}

export interface StreamResolutionOptions {
  title?: string;
  artist?: string;
  duration?: number;
  preferLowBitrate?: boolean;
  forceFallback?: boolean;
  excludeAdaptive?: boolean;
  excludeItags?: number[];
  excludeSources?: Array<'youtube_direct' | 'saavn' | 'backend' | 'fallback'>;
  bypassCache?: boolean;
  signal?: AbortSignal;
}

interface StreamCacheEntry {
  stream: ResolvedAudioStream;
  expiresAt: number;
}

const streamUrlCache = new Map<string, StreamCacheEntry>();
const inFlightStreamRequests = new Map<string, Promise<ResolvedAudioStream | null>>();
const trackMetadataCache = new Map<string, TrackMetadata>();
const knownVideoDurationCache = new Map<string, number>();
const resolvedVirtualTrackCache = new Map<string, { track: TrackMetadata; expiresAt: number }>();

function normalizeCleanId(id?: string | null): string {
  return String(id || '').replace(/^yt_/i, '').trim();
}

export function registerTrackMetadata(track?: TrackMetadata | null): void {
  if (!track || !track.id) return;
  const cleanId = normalizeCleanId(track.id);
  if (cleanId) {
    trackMetadataCache.set(cleanId, track);
  }
  trackMetadataCache.set(track.id, track);
}

function registerTrackListMetadata(tracks?: TrackMetadata[] | null): void {
  if (!Array.isArray(tracks)) return;
  for (const t of tracks) {
    registerTrackMetadata(t);
  }
}

export function invalidateStreamCache(trackId?: string | null): void {
  if (!trackId) return;
  const cleanId = normalizeCleanId(trackId);
  for (const suffix of ['std', 'low']) {
    streamUrlCache.delete(`${trackId}:${suffix}`);
    if (cleanId) {
      streamUrlCache.delete(`${cleanId}:${suffix}`);
    }
  }
}

async function fetchWithTimeout(
  url: string,
  options: RequestInit = {},
  timeoutMs: number = DEFAULT_REQUEST_TIMEOUT_MS,
  externalSignal?: AbortSignal
): Promise<Response> {
  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => {
    controller.abort();
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const timerId = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal,
    });
  } catch (err: any) {
    if (timedOut) {
      throw new Error(`Request timeout after ${timeoutMs}ms`);
    }
    throw err;
  } finally {
    clearTimeout(timerId);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

const FALLBACK_RESULTS: TrackMetadata[] = [
  {
    id: 'i1o1p_DD6TU',
    title: 'Gehra Hua (From "Dhurandhar")',
    artist: 'Shashwat Sachdev, Arijit Singh',
    artwork: 'https://yt3.googleusercontent.com/B1p2-JcIuomNuey91o6bvshtrtw2gr0pH1bIviJxDqNZiT9et79lCgY4-pU-6FhVNWbi9FrnOtJ35t8=w500-h500-l90-rj',
    duration: 222,
  }
];

export const searchTracks = async (query: string): Promise<TrackMetadata[]> => {
  try {
    const res = await fetchWithTimeout(`${API_BASE}/search?q=${encodeURIComponent(query)}`, {}, DEFAULT_REQUEST_TIMEOUT_MS);
    if (!res.ok) return FALLBACK_RESULTS;
    const data = await res.json();
    const list = Array.isArray(data) ? data : [];
    registerTrackListMetadata(list);
    return list;
  } catch (err: any) {
    console.error('Search error:', err);
    return FALLBACK_RESULTS;
  }
};

export const getArtistTopTracks = async (artistName: string): Promise<TrackMetadata[]> => {
  try {
    const cleanArtist = artistName?.trim();
    if (!cleanArtist || cleanArtist === 'Unknown Artist') return [];

    const target = cleanArtist.toLowerCase();
    const filterStrict = (tracks: TrackMetadata[]) => {
      return tracks.filter((track) => {
        if (!track || !track.id) return false;
        const artistField = (track.artist || (track as any).subtitle || '').toLowerCase();
        const titleField = (track.title || '').toLowerCase();
        // Must explicitly contain the artist's name in the artist credits or title
        return artistField.includes(target) || titleField.includes(target);
      });
    };

    const collectedTracks: TrackMetadata[] = [];
    const seenIds = new Set<string>();

    const addUniqueTracks = (tracks: TrackMetadata[]) => {
      const filtered = filterStrict(tracks);
      for (const t of filtered) {
        if (!seenIds.has(t.id)) {
          seenIds.add(t.id);
          collectedTracks.push(t);
        }
      }
    };

    // Primary queries specifically targeting the artist's hits / catalog
    const primaryQueries = [
      `"${cleanArtist}" hits`,
      `"${cleanArtist}" original songs`,
    ];

    for (const q of primaryQueries) {
      try {
        const raw = await searchTracks(q);
        if (Array.isArray(raw)) {
          addUniqueTracks(raw);
        }
        if (collectedTracks.length >= 10) {
          break;
        }
      } catch (err) {
        console.warn(`[getArtistTopTracks] Primary query "${q}" failed:`, err);
      }
    }

    // If fewer than 10 tracks after filtering, trigger secondary fallback queries
    if (collectedTracks.length < 10) {
      const fallbackQueries = [
        `${cleanArtist} songs`,
        `${cleanArtist} top tracks`,
      ];
      for (const q of fallbackQueries) {
        try {
          const raw = await searchTracks(q);
          if (Array.isArray(raw)) {
            addUniqueTracks(raw);
          }
          if (collectedTracks.length >= 15) {
            break;
          }
        } catch (err) {
          console.warn(`[getArtistTopTracks] Fallback query "${q}" failed:`, err);
        }
      }
    }

    registerTrackListMetadata(collectedTracks);
    return collectedTracks;
  } catch (err) {
    console.error('[getArtistTopTracks] Error:', err);
    return [];
  }
};


interface StreamFormatCandidate {
  url: string;
  itag?: number;
  bitrateKbps?: number;
  mimeType?: string;
  isMuxed?: boolean;
  isAdaptive?: boolean;
}

export function isUrlNotExpired(url: string, minRemainingMs: number = 180_000): boolean {
  try {
    if (!url || !url.startsWith('http')) return true;
    const match = url.match(/[?&]expire=(\d+)/);
    if (match && match[1]) {
      const expireMs = Number(match[1]) * 1000;
      if (expireMs - Date.now() < minRemainingMs) {
        return false;
      }
    }
  } catch {}
  return true;
}

function pickOrderedAudioCandidates(
  adaptiveFormats: any[],
  formats: any[],
  preferLowBitrate: boolean,
  hlsManifestUrl?: string,
  preferContainerCompat: boolean = false,
  excludeAdaptive: boolean = false,
  excludeItags: number[] = []
): StreamFormatCandidate[] {
  const isAndroid = Platform.OS === 'android';
  const excludedSet = new Set(excludeItags);
  const seenUrls = new Set<string>();
  const ordered: StreamFormatCandidate[] = [];

  // 1. HLS manifest (iOS/Safari native segmented streaming without 403 unbounded byte-range blocks)
  if (typeof hlsManifestUrl === 'string' && hlsManifestUrl.startsWith('http') && !seenUrls.has(hlsManifestUrl)) {
    seenUrls.add(hlsManifestUrl);
    ordered.push({
      url: hlsManifestUrl,
      mimeType: 'application/x-mpegURL',
      isAdaptive: false,
    });
  }

  // 2. Progressive MP4 streams (itag 18 first) - full unbounded ExoPlayer compatibility when available
  const validMuxed = (Array.isArray(formats) ? formats : []).filter(
    (f: any) =>
      f &&
      typeof f.url === 'string' &&
      f.url.startsWith('http') &&
      (!f.itag || !excludedSet.has(Number(f.itag)))
  );
  const sortedMuxed = [...validMuxed].sort((a: any, b: any) => {
    if (a.itag === 18 && b.itag !== 18) return -1;
    if (b.itag === 18 && a.itag !== 18) return 1;
    return (Number(a.bitrate) || 999_999) - (Number(b.bitrate) || 999_999);
  });
  for (const mf of sortedMuxed) {
    if (mf?.url && !seenUrls.has(mf.url)) {
      seenUrls.add(mf.url);
      ordered.push({
        url: mf.url,
        itag: mf.itag,
        bitrateKbps: mf.bitrate ? Math.round(Number(mf.bitrate) / 1000) : undefined,
        mimeType: mf.mimeType?.split(';')[0] || 'video/mp4',
        isMuxed: true,
        isAdaptive: false,
      });
    }
  }

  if (excludeAdaptive) {
    return ordered;
  }

  // 3. Adaptive audio-only formats (skipped if caller explicitly excluded adaptive streams on retry)
  const validAdaptive = (Array.isArray(adaptiveFormats) ? adaptiveFormats : []).filter(
    (f: any) =>
      f &&
      typeof f.url === 'string' &&
      f.url.startsWith('http') &&
      typeof f.mimeType === 'string' &&
      f.mimeType.startsWith('audio/') &&
      (!f.itag || !excludedSet.has(Number(f.itag))) &&
      (isAndroid || !f.mimeType.includes('webm')) &&
      (!preferContainerCompat || !f.mimeType.includes('webm'))
  );

  const preferredItags = preferLowBitrate
    ? (isAndroid && !preferContainerCompat ? [139, 249, 250, 140, 251] : [139, 140])
    : (isAndroid && !preferContainerCompat ? [140, 251, 250, 249, 139] : [140, 139]);

  for (const itag of preferredItags) {
    const matches = validAdaptive.filter((f: any) => f.itag === itag);
    for (const match of matches) {
      if (match?.url && !seenUrls.has(match.url)) {
        seenUrls.add(match.url);
        ordered.push({
          url: match.url,
          itag: match.itag,
          bitrateKbps: match.bitrate ? Math.round(Number(match.bitrate) / 1000) : undefined,
          mimeType: match.mimeType?.split(';')[0],
          isAdaptive: true,
        });
      }
    }
  }

  const targetBps = preferLowBitrate ? 64_000 : 128_000;
  const remaining = [...validAdaptive]
    .filter((f: any) => !seenUrls.has(f.url))
    .sort((a: any, b: any) => {
      const ba = Number(a.bitrate) || 128_000;
      const bb = Number(b.bitrate) || 128_000;
      return Math.abs(ba - targetBps) - Math.abs(bb - targetBps);
    });

  for (const f of remaining) {
    if (f?.url && !seenUrls.has(f.url)) {
      seenUrls.add(f.url);
      ordered.push({
        url: f.url,
        itag: f.itag,
        bitrateKbps: f.bitrate ? Math.round(Number(f.bitrate) / 1000) : undefined,
        mimeType: f.mimeType?.split(';')[0],
        isAdaptive: true,
      });
    }
  }

  return ordered;
}

// Pure-JS Base64 + DES-ECB decoder for JioSaavn encrypted media URLs (zero native dependencies)
const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const DES_IP = [58,50,42,34,26,18,10,2,60,52,44,36,28,20,12,4,62,54,46,38,30,22,14,6,64,56,48,40,32,24,16,8,57,49,41,33,25,17,9,1,59,51,43,35,27,19,11,3,61,53,45,37,29,21,13,5,63,55,47,39,31,23,15,7];
const DES_FP = [40,8,48,16,56,24,64,32,39,7,47,15,55,23,63,31,38,6,46,14,54,22,62,30,37,5,45,13,53,21,61,29,36,4,44,12,52,20,60,28,35,3,43,11,51,19,59,27,34,2,42,10,50,18,58,26,33,1,41,9,49,17,57,25];
const DES_E = [32,1,2,3,4,5,4,5,6,7,8,9,8,9,10,11,12,13,12,13,14,15,16,17,16,17,18,19,20,21,20,21,22,23,24,25,24,25,26,27,28,29,28,29,30,31,32,1];
const DES_P = [16,7,20,21,29,12,28,17,1,15,23,26,5,18,31,10,2,8,24,14,32,27,3,9,19,13,30,6,22,11,4,25];
const DES_PC1 = [57,49,41,33,25,17,9,1,58,50,42,34,26,18,10,2,59,51,43,35,27,19,11,3,60,52,44,36,63,55,47,39,31,23,15,7,62,54,46,38,30,22,14,6,61,53,45,37,29,21,13,5,28,20,12,4];
const DES_PC2 = [14,17,11,24,1,5,3,28,15,6,21,10,23,19,12,4,26,8,16,7,27,20,13,2,41,52,31,37,47,55,30,40,51,45,33,48,44,49,39,56,34,53,46,42,50,36,29,32];
const DES_SHIFTS = [1,1,2,2,2,2,2,2,1,2,2,2,2,2,2,1];
const DES_S = [
  [[14,4,13,1,2,15,11,8,3,10,6,12,5,9,0,7],[0,15,7,4,14,2,13,1,10,6,12,11,9,5,3,8],[4,1,14,8,13,6,2,11,15,12,9,7,3,10,5,0],[15,12,8,2,4,9,1,7,5,11,3,14,10,0,6,13]],
  [[15,1,8,14,6,11,3,4,9,7,2,13,12,0,5,10],[3,13,4,7,15,2,8,14,12,0,1,10,6,9,11,5],[0,14,7,11,10,4,13,1,5,8,12,6,9,3,2,15],[13,8,10,1,3,15,4,2,11,6,7,12,0,5,14,9]],
  [[10,0,9,14,6,3,15,5,1,13,12,7,11,4,2,8],[13,7,0,9,3,4,6,10,2,8,5,14,12,11,15,1],[13,6,4,9,8,15,3,0,11,1,2,12,5,10,14,7],[1,10,13,0,6,9,8,7,4,15,14,3,11,5,2,12]],
  [[7,13,14,3,0,6,9,10,1,2,8,5,11,12,4,15],[13,8,11,5,6,15,0,3,4,7,2,12,1,10,14,9],[10,6,9,0,12,11,7,13,15,1,3,14,5,2,8,4],[3,15,0,6,10,1,13,8,9,4,5,11,12,7,2,14]],
  [[2,12,4,1,7,10,11,6,8,5,3,15,13,0,14,9],[14,11,2,12,4,7,13,1,5,0,15,10,3,9,8,6],[4,2,1,11,10,13,7,8,15,9,12,5,6,3,0,14],[11,8,12,7,1,14,2,13,6,15,0,9,10,4,5,3]],
  [[12,1,10,15,9,2,6,8,0,13,3,4,14,7,5,11],[10,15,4,2,7,12,9,5,6,1,13,14,0,11,3,8],[9,14,15,5,2,8,12,3,7,0,4,10,1,13,11,6],[4,3,2,12,9,5,15,10,11,14,1,7,6,0,8,13]],
  [[4,11,2,14,15,0,8,13,3,12,9,7,5,10,6,1],[13,0,11,7,4,9,1,10,14,3,5,12,2,15,8,6],[1,4,11,13,12,3,7,14,10,15,6,8,0,5,9,2],[6,11,13,8,1,4,10,7,9,5,0,15,14,2,3,12]],
  [[13,2,8,4,6,15,11,1,10,9,3,14,5,0,12,7],[1,15,13,8,10,3,7,4,12,5,6,11,0,14,9,2],[7,11,4,1,9,12,14,2,0,6,10,13,15,3,5,8],[2,1,14,7,4,10,8,13,15,12,9,0,3,5,6,11]],
];

function decodeBase64Bytes(b64: string): number[] {
  const clean = b64.replace(/[^A-Za-z0-9+/=]/g, '');
  const out: number[] = [];
  for (let i = 0; i < clean.length; i += 4) {
    const c1 = B64_ALPHABET.indexOf(clean[i]);
    const c2 = B64_ALPHABET.indexOf(clean[i + 1]);
    const c3 = clean[i + 2] === '=' ? -1 : B64_ALPHABET.indexOf(clean[i + 2]);
    const c4 = clean[i + 3] === '=' ? -1 : B64_ALPHABET.indexOf(clean[i + 3]);
    if (c1 < 0 || c2 < 0) break;
    out.push((c1 << 2) | (c2 >> 4));
    if (c3 >= 0) out.push(((c2 & 15) << 4) | (c3 >> 2));
    if (c4 >= 0) out.push(((c3 & 3) << 6) | c4);
  }
  return out;
}

const permuteBits = (bits: number[], table: number[]): number[] => table.map((p) => bits[p - 1]);
const toBitArray = (bytes: number[]): number[] => {
  const res: number[] = [];
  for (const b of bytes) for (let i = 7; i >= 0; i--) res.push((b >> i) & 1);
  return res;
};
const fromBitArray = (bits: number[]): number[] => {
  const res: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let val = 0;
    for (let j = 0; j < 8; j++) val = (val << 1) | bits[i + j];
    res.push(val);
  }
  return res;
};

let cachedDesSubkeys: number[][] | null = null;
function getSaavnDesSubkeys(): number[][] {
  if (cachedDesSubkeys) return cachedDesSubkeys;
  const keyBytes = Array.from('38346591', (c) => c.charCodeAt(0));
  const keyBits = permuteBits(toBitArray(keyBytes), DES_PC1);
  let kL = keyBits.slice(0, 28);
  let kR = keyBits.slice(28, 56);
  cachedDesSubkeys = DES_SHIFTS.map((shift) => {
    kL = kL.slice(shift).concat(kL.slice(0, shift));
    kR = kR.slice(shift).concat(kR.slice(0, shift));
    return permuteBits(kL.concat(kR), DES_PC2);
  });
  return cachedDesSubkeys;
}

function decryptSaavnMediaUrl(encryptedBase64: string): string {
  try {
    const bytes = decodeBase64Bytes(encryptedBase64);
    const subkeys = getSaavnDesSubkeys();
    const out: number[] = [];
    for (let i = 0; i < bytes.length; i += 8) {
      const block = bytes.slice(i, i + 8);
      if (block.length < 8) break;
      const bits = permuteBits(toBitArray(block), DES_IP);
      let L = bits.slice(0, 32);
      let R = bits.slice(32, 64);
      for (let round = 15; round >= 0; round--) {
        const expanded = permuteBits(R, DES_E);
        const xored = expanded.map((b, idx) => b ^ subkeys[round][idx]);
        const sOut: number[] = [];
        for (let box = 0; box < 8; box++) {
          const c = xored.slice(box * 6, box * 6 + 6);
          const row = (c[0] << 1) | c[5];
          const col = (c[1] << 3) | (c[2] << 2) | (c[3] << 1) | c[4];
          const val = DES_S[box][row][col];
          for (let b = 3; b >= 0; b--) sOut.push((val >> b) & 1);
        }
        const f = permuteBits(sOut, DES_P);
        const nextR = L.map((b, idx) => b ^ f[idx]);
        L = R;
        R = nextR;
      }
      out.push(...fromBitArray(permuteBits(R.concat(L), DES_FP)));
    }
    const pad = out[out.length - 1];
    const unpadded = pad > 0 && pad <= 8 ? out.slice(0, out.length - pad) : out;
    return String.fromCharCode(...unpadded).replace(/^http:/i, 'https:');
  } catch {
    return '';
  }
}

const SAAVN_VARIANT_KEYWORDS = [
  'cover',
  'female',
  'male',
  'version',
  'unplugged',
  'reprise',
  'acoustic',
  'karaoke',
  'instrumental',
  'lofi',
  'lo-fi',
  'slowed',
  'reverb',
  'remix',
  'tribute',
  'mashup',
  'piano',
  'guitar',
  'violin',
  'ringtone',
  'bgm',
  'nightcore',
  '8d',
  'sped up',
  'parody',
  'live',
  'concert',
  'coke studio',
];

const MUSIC_LABEL_NAMES = [
  't-series', 't series', 'zee music', 'zee music company', 'sony music', 'sony music india',
  'yrf', 'tips', 'tips official', 'saregama', 'speed records', 'desi music factory',
  'vevo', 'topic', 'various artists', 'eros now', 'shemaroo',
];

function decodeHtmlEntities(text: string): string {
  return (text || '')
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;/gi, "'")
    .replace(/&amp;/gi, '&');
}

function normalizeMatchText(text: string, stripTrailingPipe = true): string {
  let cleaned = decodeHtmlEntities(text || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[\(\[\{].*?[\)\]\}]/g, ' ');
  if (stripTrailingPipe) {
    cleaned = cleaned.replace(/\|.*$/g, ' ');
  }
  return cleaned
    .replace(/(?:\s*[-–—]\s*(?:official(?:\s+music)?\s*(?:video|audio)?|full\s*(?:song|video|audio)|lyrical?(?:\s+video)?|lyrics|hd|4k|from\s+["']?.*)).*$/i, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractVariantKeywordsPresent(rawText: string): Set<string> {
  const normalized = decodeHtmlEntities(rawText || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  const found = new Set<string>();
  for (const kw of SAAVN_VARIANT_KEYWORDS) {
    const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = kw === 'lo-fi'
      ? '\\blo[\\s-]?fi\\b'
      : `\\b${escaped.replace(/\\s+/g, '\\s+')}\\b`;
    if (new RegExp(pattern, 'i').test(normalized)) {
      found.add(kw === 'lo-fi' ? 'lofi' : kw);
    }
  }
  return found;
}

function parsePrimaryArtistUnits(artistStr?: string): string[][] {
  if (!artistStr) return [];
  const cleanedRaw = decodeHtmlEntities(artistStr)
    .replace(/\s*[-–—]\s*topic\b/gi, '')
    .replace(/\b(?:official|vevo)\b/gi, '')
    .trim();

  const segments = cleanedRaw
    .split(/[,&/;•+]|\b(?:feat\.?|ft\.?|featuring|with)\b/i)
    .map((s) => s.trim())
    .filter(Boolean);

  const units: string[][] = [];
  for (const seg of segments) {
    const norm = normalizeMatchText(seg, false);
    if (!norm || norm === 'unknown artist' || norm === 'unknown' || norm === 'artist') continue;
    if (MUSIC_LABEL_NAMES.some((lbl) => norm === lbl || norm.startsWith(`${lbl} `))) continue;
    const tokens = norm.split(' ').filter((t) => t.length >= 2);
    if (tokens.length > 0) {
      units.push(tokens);
    }
  }
  return units;
}

function extractSaavnCandidateArtists(item: any): string {
  const parts: string[] = [];
  if (Array.isArray(item?.more_info?.artistMap?.primary_artists)) {
    parts.push(...item.more_info.artistMap.primary_artists.map((a: any) => a?.name || ''));
  }
  if (Array.isArray(item?.more_info?.artistMap?.featured_artists)) {
    parts.push(...item.more_info.artistMap.featured_artists.map((a: any) => a?.name || ''));
  }
  if (Array.isArray(item?.artists?.primary)) {
    parts.push(...item.artists.primary.map((a: any) => a?.name || ''));
  } else if (Array.isArray(item?.artists)) {
    parts.push(...item.artists.map((a: any) => (typeof a === 'string' ? a : a?.name || '')));
  } else if (typeof item?.artists === 'string') {
    parts.push(item.artists);
  }
  parts.push(
    String(item?.more_info?.singers || ''),
    String(item?.more_info?.primary_artists || ''),
    String(item?.primaryArtists || ''),
    String(item?.featuredArtists || ''),
    String(item?.singers || '')
  );
  return normalizeMatchText(parts.filter(Boolean).join(' '), false);
}

export function verifyStrictJioSaavnCandidate(
  item: any,
  reqTitle: string,
  reqArtist?: string,
  expectedDurationSec?: number,
  isVirtualChartId: boolean = false
): boolean {
  if (!item) return false;

  const cTitleRaw = decodeHtmlEntities(String(item?.title || item?.song || item?.name || ''));
  const cAlbumRaw = decodeHtmlEntities(
    typeof item?.album === 'string'
      ? item.album
      : String(item?.album?.name || item?.more_info?.album || '')
  );
  const cSubtitleRaw = decodeHtmlEntities(String(item?.subtitle || item?.more_info?.subtitle || ''));
  if (!cTitleRaw) return false;

  // Gate 1: Strict Cover / Variant Rejection across candidate title, album, and subtitle
  const reqVariants = extractVariantKeywordsPresent(reqTitle);
  const candVariants = extractVariantKeywordsPresent(`${cTitleRaw} ${cAlbumRaw} ${cSubtitleRaw}`);
  for (const v of candVariants) {
    if (!reqVariants.has(v)) return false;
  }
  for (const v of reqVariants) {
    if (!candVariants.has(v)) return false;
  }

  // Gate 2: Clean Core Title Verification
  let adjustedReqTitle = decodeHtmlEntities(reqTitle);
  const artistUnits = parsePrimaryArtistUnits(reqArtist);
  if (artistUnits.length > 0) {
    const firstArtistJoined = artistUnits[0].join(' ');
    const dashParts = adjustedReqTitle.split(/\s*[-–—]\s*/);
    if (dashParts.length >= 2) {
      const leftNorm = normalizeMatchText(dashParts[0], false);
      if (leftNorm === firstArtistJoined) {
        adjustedReqTitle = dashParts.slice(1).join(' - ');
      }
    }
  }

  const reqCoreTitle = normalizeMatchText(adjustedReqTitle);
  const candCoreTitle = normalizeMatchText(cTitleRaw);
  if (!reqCoreTitle || reqCoreTitle.length < 2 || !candCoreTitle) return false;

  // Reject mashups ("x" / "vs") when not requested
  const reqHasMashupConnector = /\b(?:x|vs)\b/i.test(reqCoreTitle);
  const candHasMashupConnector = /\b(?:x|vs)\b/i.test(candCoreTitle);
  if (candHasMashupConnector && !reqHasMashupConnector) return false;

  if (candCoreTitle !== reqCoreTitle) {
    const reqTokens = reqCoreTitle.split(' ').filter((t) => t.length >= 2);
    const candTokens = candCoreTitle.split(' ').filter((t) => t.length >= 2);
    if (reqTokens.length === 0 || candTokens.length === 0) return false;

    const matchedReq = reqTokens.filter((t) => candTokens.includes(t)).length;
    const matchedCand = candTokens.filter((t) => reqTokens.includes(t)).length;
    const fwdCoverage = matchedReq / reqTokens.length;
    const revCoverage = matchedCand / candTokens.length;

    // Also allow stripping movie/show tag suffix after '-' or '|' (e.g., "Kesariya - Brahmastra", "Arz Kiya Hai | Coke Studio Bharat")
    const reqBeforeTag = normalizeMatchText(adjustedReqTitle.replace(/\s*[-–—|].*$/, ''));
    const candBeforeTag = normalizeMatchText(cTitleRaw.replace(/\s*[-–—|].*$/, ''));
    const exactBeforeDash =
      reqBeforeTag.length >= 3 &&
      (candCoreTitle === reqBeforeTag || candBeforeTag === reqCoreTitle || candBeforeTag === reqBeforeTag);

    if (!exactBeforeDash && (fwdCoverage < 0.8 || revCoverage < 0.75)) {
      return false;
    }
  }

  // Gate 3: Mandatory Strict Artist Credit Verification (NEVER allow title-only bypass)
  if (artistUnits.length === 0) {
    return false;
  }
  const candArtistsStr = extractSaavnCandidateArtists(item);
  if (!candArtistsStr) return false;
  const candArtistTokens = new Set(candArtistsStr.split(' ').filter(Boolean));

  const artistVerified = artistUnits.some((unitTokens) => {
    if (unitTokens.length === 0) return false;
    const phrase = unitTokens.join(' ');
    if (` ${candArtistsStr} `.includes(` ${phrase} `)) return true;
    return unitTokens.every((tok) => candArtistTokens.has(tok));
  });
  if (!artistVerified) {
    return false;
  }

  // Gate 4: Strict Duration Match Gate (+-10s or +-8% tolerance)
  const cDur = Number(item?.more_info?.duration || item?.duration || 0);
  const isSyntheticChartPlaceholder = isVirtualChartId && expectedDurationSec === 210;
  if (expectedDurationSec && expectedDurationSec > 30 && !isSyntheticChartPlaceholder) {
    if (cDur <= 0) return false;
    const maxAllowedDiff = Math.max(10, Math.round(expectedDurationSec * 0.08));
    if (cDur < 45 || Math.abs(cDur - expectedDurationSec) > maxAllowedDiff) {
      return false;
    }
  }

  return true;
}

export async function findStrictJioSaavnMatch(
  title: string,
  artist?: string,
  expectedDurationSec?: number,
  preferLowBitrate: boolean = false,
  signal?: AbortSignal,
  isVirtualChartId: boolean = false,
  trackIdHint?: string
): Promise<ResolvedAudioStream | null> {
  try {
    const cleanHint = normalizeCleanId(trackIdHint);
    const metaDur = cleanHint ? (knownVideoDurationCache.get(cleanHint) || trackMetadataCache.get(cleanHint)?.duration) : undefined;
    const effectiveDuration = expectedDurationSec && expectedDurationSec > 0 ? expectedDurationSec : metaDur;
    const artistUnits = parsePrimaryArtistUnits(artist);
    if (artistUnits.length === 0) return null;

    const cleanTitle = normalizeMatchText(title);
    if (!cleanTitle || cleanTitle.length < 2) return null;

    const primaryArtistQuery = artistUnits[0].slice(0, 3).join(' ');
    const queries = [`${cleanTitle} ${primaryArtistQuery}`.trim()];
    if (cleanTitle !== queries[0]) {
      queries.push(cleanTitle);
    }

    const fetchSaavnResultsForQuery = async (
      q: string,
      timeoutMs: number
    ): Promise<{ results: any[]; isMirror: boolean }> => {
      const officialPromise = (async () => {
        const sr = await fetchWithTimeout(
          `https://www.jiosaavn.com/api.php?__call=search.getResults&_format=json&_marker=0&api_version=4&ctx=web6dot0&n=8&p=1&q=${encodeURIComponent(q)}`,
          { headers: { 'User-Agent': BROWSER_UA } },
          timeoutMs,
          signal
        );
        if (!sr.ok) throw new Error('Saavn official non-ok');
        const sj = await sr.json();
        const arr = Array.isArray(sj?.results) ? sj.results : [];
        if (arr.length === 0) throw new Error('Saavn official empty');
        return { arr, isMirror: false };
      })();

      const mirrorPromise = (async () => {
        const mr = await fetchWithTimeout(
          `https://jiosaavn-api-privatecvc2.vercel.app/search/songs?query=${encodeURIComponent(q)}&limit=8`,
          {},
          timeoutMs + 200,
          signal
        );
        if (!mr.ok) throw new Error('Saavn mirror non-ok');
        const mj = await mr.json();
        const arr = Array.isArray(mj?.data?.results) ? mj.data.results : [];
        if (arr.length === 0) throw new Error('Saavn mirror empty');
        return { arr, isMirror: true };
      })();

      try {
        const winner = await Promise.any([officialPromise, mirrorPromise]);
        return { results: winner.arr, isMirror: winner.isMirror };
      } catch {
        return { results: [], isMirror: false };
      }
    };

    for (let qi = 0; qi < queries.length; qi++) {
      if (signal?.aborted) return null;
      const { results, isMirror: isMirrorPayload } = await fetchSaavnResultsForQuery(
        queries[qi],
        qi === 0 ? 2600 : 2000
      );
      if (results.length === 0) continue;

      for (const item of results) {
        if (!verifyStrictJioSaavnCandidate(item, title, artist, effectiveDuration, isVirtualChartId)) {
          continue;
        }

        let resolvedUrl = '';
        let bitrateKbps = preferLowBitrate ? 96 : 160;

        if (isMirrorPayload && Array.isArray(item?.downloadUrl)) {
          const dl: any[] = item.downloadUrl;
          const pick = preferLowBitrate
            ? (dl.find((x) => x?.quality === '96kbps') ||
               dl.find((x) => x?.quality === '48kbps') ||
               dl.find((x) => x?.quality === '160kbps'))
            : (dl.find((x) => x?.quality === '160kbps') ||
               dl.find((x) => x?.quality === '96kbps') ||
               dl.find((x) => x?.quality === '320kbps'));
          resolvedUrl = pick?.link || pick?.url || '';
          if (pick?.quality) {
            bitrateKbps = parseInt(String(pick.quality), 10) || bitrateKbps;
          }
        } else {
          const enc = item?.more_info?.encrypted_media_url;
          if (!enc) continue;
          const base96 = decryptSaavnMediaUrl(enc);
          if (!base96.startsWith('http')) continue;
          resolvedUrl = preferLowBitrate ? base96 : base96.replace('_96.mp4', '_160.mp4');
        }

        if (resolvedUrl.startsWith('http')) {
          return {
            url: resolvedUrl,
            headers: { 'User-Agent': BROWSER_UA, Accept: '*/*' },
            bitrateKbps,
            mimeType: 'audio/mp4',
            source: 'saavn',
          };
        }
      }
    }
  } catch (err) {
    if (!signal?.aborted) {
      console.warn('[musicApi] Saavn strict audio resolution error:', err);
    }
  }
  return null;
}

const resolveSaavnStrictStream = findStrictJioSaavnMatch;

function parseTotalBytesFromHeaders(res: Response, url: string): number {
  try {
    const cr = res.headers?.get('content-range') || '';
    const crMatch = cr.match(/\/(\d+)\s*$/);
    if (crMatch && crMatch[1]) {
      return Number(crMatch[1]) || 0;
    }
    if (res.status === 200) {
      const cl = Number(res.headers?.get('content-length') || 0);
      if (cl > 0) return cl;
    }
    const uMatch = url.match(/[?&]clen=(\d+)/);
    if (uMatch && uMatch[1]) {
      return Number(uMatch[1]) || 0;
    }
  } catch {}
  return 0;
}

function extractFirstHlsEntryUri(manifestText: string, manifestUrl: string): string | null {
  try {
    const lines = (manifestText || '').split(/\r?\n/);
    // Prefer dedicated audio rendition URI in master playlist if present
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (line.startsWith('#EXT-X-MEDIA:') && /TYPE=AUDIO/i.test(line)) {
        const uriMatch = line.match(/URI="([^"]+)"/i);
        if (uriMatch?.[1]) {
          return new URL(uriMatch[1], manifestUrl).href;
        }
      }
    }
    // Otherwise pick first non-comment URI line (variant playlist or first media segment)
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      return new URL(line, manifestUrl).href;
    }
  } catch {}
  return null;
}

async function probeHlsManifest(
  manifestUrl: string,
  headers?: Record<string, string>,
  timeoutMs: number = 2800,
  externalSignal?: AbortSignal
): Promise<'ok' | 'blocked' | 'unknown'> {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) return 'unknown';
    externalSignal.addEventListener('abort', onAbort, { once: true });
  }
  const timerId = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(manifestUrl, {
      method: 'GET',
      headers: { ...(headers || {}) },
      signal: controller.signal,
    });
    if (res.status === 401 || res.status === 403 || res.status === 404 || res.status === 410) {
      return 'blocked';
    }
    if (res.status < 200 || res.status >= 300) {
      return 'unknown';
    }
    const text = await res.text();
    if (!text.includes('#EXTM3U')) {
      return 'blocked';
    }

    let nextUri = extractFirstHlsEntryUri(text, res.url || manifestUrl);
    if (!nextUri) {
      return 'ok';
    }

    // If master playlist points to a variant playlist, traverse one hop to its first media segment
    if (text.includes('#EXT-X-STREAM-INF') || text.includes('#EXT-X-MEDIA:') || nextUri.includes('.m3u8')) {
      const varRes = await fetch(nextUri, {
        method: 'GET',
        headers: { ...(headers || {}) },
        signal: controller.signal,
      });
      if (varRes.status === 401 || varRes.status === 403 || varRes.status === 404 || varRes.status === 410) {
        return 'blocked';
      }
      if (varRes.ok) {
        const varText = await varRes.text();
        if (!varText.includes('#EXTM3U')) return 'blocked';
        const segUri = extractFirstHlsEntryUri(varText, varRes.url || nextUri);
        if (!segUri) return 'ok';
        nextUri = segUri;
      } else {
        return 'unknown';
      }
    }

    // Probe the first media segment (.ts/.m4s) directly without hitting 2MB range limits
    const segRes = await fetch(nextUri, {
      method: 'GET',
      headers: { ...(headers || {}), Range: 'bytes=0-65535' },
      signal: controller.signal,
    });
    const segStatus = segRes.status;
    try { segRes.body?.cancel?.().catch(() => {}); } catch {}
    if (segStatus === 401 || segStatus === 403 || segStatus === 404 || segStatus === 410) {
      return 'blocked';
    }
    if (segStatus === 200 || segStatus === 206) {
      return 'ok';
    }
    return 'unknown';
  } catch {
    return 'unknown';
  } finally {
    clearTimeout(timerId);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onAbort);
    }
  }
}

interface DetailedProbeResult {
  state: 'ok' | 'blocked' | 'unknown';
  finalUrl?: string;
  totalBytes?: number;
}

async function probeStreamDetailed(
  url: string,
  headers?: Record<string, string>,
  timeoutMs: number = 2800,
  externalSignal?: AbortSignal
): Promise<DetailedProbeResult> {
  if (!url || !url.startsWith('http')) return { state: 'blocked' };
  if (externalSignal?.aborted) return { state: 'unknown' };

  if (url.toLowerCase().includes('.m3u8') || url.includes('/api/manifest/')) {
    const hlsState = await probeHlsManifest(url, headers, timeoutMs, externalSignal);
    return { state: hlsState };
  }

  const headController = new AbortController();
  const midController = new AbortController();
  const onExternalAbort = () => {
    try { headController.abort(); } catch {}
    try { midController.abort(); } catch {}
  };
  if (externalSignal) {
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const headTimer = setTimeout(() => headController.abort(), timeoutMs);
  const midTimer = setTimeout(() => midController.abort(), timeoutMs);

  const probeHeadUnbounded = async (): Promise<{
    state: 'ok' | 'blocked' | 'unknown';
    totalBytes: number;
    isHls: boolean;
    finalUrl?: string;
  }> => {
    try {
      const res = await fetch(url, {
        method: 'GET',
        headers: {
          ...(headers || {}),
          Range: 'bytes=0-',
        },
        signal: headController.signal,
      });
      const status = res.status;
      const contentType = (res.headers?.get('content-type') || '').toLowerCase();
      const finalUrl = typeof res.url === 'string' && res.url.startsWith('http') ? res.url : undefined;

      if (status === 401 || status === 403 || status === 404 || status === 410) {
        try { res.body?.cancel?.().catch(() => {}); } catch {}
        try { headController.abort(); } catch {}
        try { midController.abort(); } catch {}
        return { state: 'blocked', totalBytes: 0, isHls: false };
      }

      if (status !== 200 && status !== 206) {
        try { res.body?.cancel?.().catch(() => {}); } catch {}
        try { headController.abort(); } catch {}
        return { state: 'unknown', totalBytes: 0, isHls: false };
      }

      const validType =
        !contentType ||
        contentType.startsWith('audio/') ||
        contentType.includes('video/mp4') ||
        contentType.includes('application/octet-stream') ||
        contentType.includes('mpegurl');
      if (!validType) {
        try { res.body?.cancel?.().catch(() => {}); } catch {}
        try { headController.abort(); } catch {}
        try { midController.abort(); } catch {}
        return { state: 'blocked', totalBytes: 0, isHls: false };
      }

      const isHls = contentType.includes('mpegurl') || url.includes('.m3u8');
      const totalBytes = parseTotalBytesFromHeaders(res, finalUrl || url);

      // Stream up to ~16 KB as ExoPlayer does from byte 0 before aborting cleanly
      const reader = (res.body as any)?.getReader?.();
      if (reader) {
        let bytesRead = 0;
        while (bytesRead < 16384) {
          const { done, value } = await reader.read();
          if (done) break;
          bytesRead += value?.byteLength || value?.length || 0;
        }
        try { await reader.cancel(); } catch {}
      }
      try { headController.abort(); } catch {}

      return { state: 'ok', totalBytes, isHls, finalUrl };
    } catch {
      return { state: 'unknown', totalBytes: 0, isHls: false };
    } finally {
      clearTimeout(headTimer);
    }
  };

  const probeMidOffset = async (): Promise<{ state: 'ok' | 'blocked' | 'unknown'; finalUrl?: string; totalBytes?: number }> => {
    try {
      const res = await fetch(url, {
        method: 'GET',
        headers: {
          ...(headers || {}),
          Range: 'bytes=2621440-2622463',
        },
        signal: midController.signal,
      });
      const status = res.status;
      const finalUrl = typeof res.url === 'string' && res.url.startsWith('http') ? res.url : undefined;
      const totalBytes = parseTotalBytesFromHeaders(res, finalUrl || url);
      try { res.body?.cancel?.().catch(() => {}); } catch {}
      try { midController.abort(); } catch {}

      if (status === 401 || status === 403 || status === 404 || status === 410) {
        try { headController.abort(); } catch {}
        return { state: 'blocked' };
      }
      // 416 means total stream is legitimately smaller than 2.5 MB (e.g. short track / low bitrate)
      if (status === 200 || status === 206 || status === 416) {
        return { state: 'ok', finalUrl, totalBytes };
      }
      return { state: 'unknown' };
    } catch {
      return { state: 'unknown' };
    } finally {
      clearTimeout(midTimer);
    }
  };

  try {
    const midPromise = probeMidOffset();
    const headResult = await probeHeadUnbounded();

    if (headResult.state === 'blocked') {
      try { midController.abort(); } catch {}
      return { state: 'blocked' };
    }

    if (headResult.state === 'ok' && (headResult.isHls || (headResult.totalBytes > 0 && headResult.totalBytes <= 2_621_440))) {
      try { midController.abort(); } catch {}
      return {
        state: 'ok',
        finalUrl: headResult.finalUrl || url,
        totalBytes: headResult.totalBytes > 0 ? headResult.totalBytes : undefined,
      };
    }

    const midResult = await midPromise;
    if (midResult.state === 'blocked') {
      return { state: 'blocked' };
    }
    if (headResult.state !== 'ok') {
      return { state: headResult.state };
    }

    const bestBytes = headResult.totalBytes || midResult.totalBytes || 0;
    return {
      state: midResult.state,
      finalUrl: headResult.finalUrl || midResult.finalUrl || url,
      totalBytes: bestBytes > 0 ? bestBytes : undefined,
    };
  } finally {
    clearTimeout(headTimer);
    clearTimeout(midTimer);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

export async function probeStreamPlayable(
  url: string,
  headers?: Record<string, string>,
  timeoutMs: number = 2800,
  externalSignal?: AbortSignal
): Promise<'ok' | 'blocked' | 'unknown'> {
  const res = await probeStreamDetailed(url, headers, timeoutMs, externalSignal);
  return res.state;
}

interface InnerTubeClientProfile {
  name: string;
  ua: string;
  extraHeaders?: Record<string, string>;
  clientContext: Record<string, any>;
  extraBody?: Record<string, any>;
}

const ANDROID_VR_PLAYER_UA =
  'com.google.android.apps.youtube.vr.oculus/1.61.48 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip';

function getInnerTubeProfiles(forceFallback: boolean): InnerTubeClientProfile[] {
  const androidVr: InnerTubeClientProfile = {
    name: 'ANDROID_VR',
    ua: ANDROID_VR_PLAYER_UA,
    clientContext: {
      hl: 'en',
      gl: 'IN',
      clientName: 'ANDROID_VR',
      clientVersion: '1.61.48',
      deviceMake: 'Oculus',
      deviceModel: 'Quest 3',
      osName: 'Android',
      osVersion: '12L',
      androidSdkVersion: 32,
      userAgent: ANDROID_VR_PLAYER_UA,
    },
  };

  const tvEmbed: InnerTubeClientProfile = {
    name: 'TVHTML5_SIMPLY_EMBEDDED_PLAYER',
    ua: BROWSER_UA,
    clientContext: {
      hl: 'en',
      gl: 'IN',
      clientName: 'TVHTML5_SIMPLY_EMBEDDED_PLAYER',
      clientVersion: '2.0',
    },
    extraBody: {
      thirdParty: { embedUrl: 'https://www.youtube.com/' },
    },
  };

  const webEmbed: InnerTubeClientProfile = {
    name: 'WEB_EMBEDDED_PLAYER',
    ua: BROWSER_UA,
    extraHeaders: { Referer: 'https://www.youtube.com/' },
    clientContext: {
      hl: 'en',
      gl: 'IN',
      clientName: 'WEB_EMBEDDED_PLAYER',
      clientVersion: '1.20260101.01.00',
    },
    extraBody: {
      thirdParty: { embedUrl: 'https://www.youtube.com/' },
    },
  };

  const iosLegacyUa =
    'com.google.ios.youtube/20.11.6 (iPhone10,4; U; CPU iOS 16_7_7 like Mac OS X)';
  const iosProfile: InnerTubeClientProfile = {
    name: 'IOS',
    ua: IOS_PLAYER_UA,
    extraHeaders: {
      'X-YouTube-Client-Name': '5',
      'X-YouTube-Client-Version': '20.11.6',
    },
    clientContext: {
      hl: 'en',
      gl: 'IN',
      clientName: 'IOS',
      clientVersion: '20.11.6',
      deviceMake: 'Apple',
      deviceModel: 'iPhone16,2',
      osName: 'iOS',
      osVersion: '18.1.22B83',
    },
  };

  const iosPreRegProfile: InnerTubeClientProfile = {
    name: 'iOS_LEGACY',
    ua: iosLegacyUa,
    extraHeaders: {
      'X-YouTube-Client-Name': '5',
      'X-YouTube-Client-Version': '20.11.6',
    },
    clientContext: {
      hl: 'en',
      gl: 'IN',
      clientName: 'iOS',
      clientVersion: '20.11.6',
      deviceMake: 'Apple',
      deviceModel: 'iPhone10,4',
      osName: 'iOS',
      osVersion: '16.7.7.20H330',
    },
  };

  const android20: InnerTubeClientProfile = {
    name: 'ANDROID_20',
    ua: ANDROID_PLAYER_UA,
    clientContext: {
      hl: 'en',
      gl: 'IN',
      clientName: 'ANDROID',
      clientVersion: '20.10.38',
      osName: 'Android',
      osVersion: '14',
      userAgent: ANDROID_PLAYER_UA,
      platform: 'MOBILE',
      clientFormFactor: 'SMALL_FORM_FACTOR',
      androidSdkVersion: 34,
    },
  };

  const android21Ua =
    'com.google.android.youtube/21.03.36(Linux; U; Android 16; en_US; SM-S908E Build/TP1A.220624.014) gzip';
  const android21: InnerTubeClientProfile = {
    name: 'ANDROID_21',
    ua: android21Ua,
    clientContext: {
      hl: 'en',
      gl: 'IN',
      clientName: 'ANDROID',
      clientVersion: '21.03.36',
      osName: 'Android',
      osVersion: '13',
      userAgent: android21Ua,
      platform: 'MOBILE',
      clientFormFactor: 'SMALL_FORM_FACTOR',
      androidSdkVersion: 36,
    },
  };

  return forceFallback
    ? [androidVr, tvEmbed, webEmbed, android21, android20, iosPreRegProfile, iosProfile]
    : [androidVr, android21, iosProfile, android20, tvEmbed, webEmbed, iosPreRegProfile];
}

interface YouTubeDetailedResult {
  verifiedAudio: ResolvedAudioStream | null;
  unverifiedAudio: ResolvedAudioStream | null;
  durationSec?: number;
}

function safeHostname(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

async function resolveYouTubeDirectDetailed(
  videoId: string,
  preferLowBitrate: boolean = false,
  signal?: AbortSignal,
  forceFallback: boolean = false,
  excludeAdaptive: boolean = false,
  excludeItags: number[] = []
): Promise<YouTubeDetailedResult> {
  const cleanId = normalizeCleanId(videoId);
  if (!cleanId) {
    return { verifiedAudio: null, unverifiedAudio: null };
  }

  const profiles = getInnerTubeProfiles(forceFallback);
  const timedOutHosts = new Set<string>();
  let unverifiedAudio: ResolvedAudioStream | null = null;
  let durationSec: number | undefined;

  for (const profile of profiles) {
    if (signal?.aborted) break;
    try {
      const res = await fetchWithTimeout(
        'https://www.youtube.com/youtubei/v1/player?prettyPrint=false&alt=json',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': profile.ua,
            ...(profile.extraHeaders || {}),
          },
          body: JSON.stringify({
            videoId: cleanId,
            context: {
              client: profile.clientContext,
              ...(profile.extraBody || {}),
            },
          }),
        },
        3000,
        signal
      );

      if (!res.ok) continue;
      const data = await res.json();

      if (!durationSec) {
        const parsedDur = Number(data?.videoDetails?.lengthSeconds || 0);
        if (parsedDur > 0) {
          durationSec = parsedDur;
          knownVideoDurationCache.set(cleanId, parsedDur);
          const existingMeta = trackMetadataCache.get(cleanId);
          if (existingMeta && (!existingMeta.duration || existingMeta.duration <= 0)) {
            trackMetadataCache.set(cleanId, { ...existingMeta, duration: parsedDur });
          }
        }
      }

      const playability = data?.playabilityStatus?.status;
      if (playability && playability !== 'OK' && !data?.streamingData) {
        continue;
      }

      const matchedHeaders: Record<string, string> = {
        'User-Agent': profile.ua,
        Accept: '*/*',
      };

      const candidates = pickOrderedAudioCandidates(
        data?.streamingData?.adaptiveFormats || [],
        data?.streamingData?.formats || [],
        preferLowBitrate,
        data?.streamingData?.hlsManifestUrl,
        forceFallback,
        excludeAdaptive,
        excludeItags
      );

      for (const cand of candidates) {
        if (signal?.aborted) break;
        const host = safeHostname(cand.url);
        if (host && timedOutHosts.has(host)) {
          continue;
        }
        const probe = await probeStreamPlayable(cand.url, matchedHeaders, 2500, signal);
        if (probe === 'ok') {
          return {
            verifiedAudio: {
              url: cand.url,
              headers: matchedHeaders,
              bitrateKbps: cand.bitrateKbps,
              mimeType: cand.mimeType,
              itag: cand.itag,
              isAdaptive: cand.isAdaptive,
              source: 'youtube_direct',
            },
            unverifiedAudio,
            durationSec,
          };
        }
        if (probe === 'unknown') {
          if (host) timedOutHosts.add(host);
          if (!unverifiedAudio && !cand.isAdaptive) {
            unverifiedAudio = {
              url: cand.url,
              headers: matchedHeaders,
              bitrateKbps: cand.bitrateKbps,
              mimeType: cand.mimeType,
              itag: cand.itag,
              isAdaptive: cand.isAdaptive,
              source: 'youtube_direct',
            };
          }
        }
        // When probe === 'blocked' (403 on bytes=0- or >2MB), immediately reject candidate
      }
    } catch (err) {
      if (!signal?.aborted) {
        console.warn(`[musicApi] ${profile.name} player resolution failed:`, err);
      }
    }
  }

  return { verifiedAudio: null, unverifiedAudio, durationSec };
}

async function resolveYouTubeAudioDirect(
  videoId: string,
  preferLowBitrate: boolean = false,
  signal?: AbortSignal
): Promise<ResolvedAudioStream | null> {
  const detailed = await resolveYouTubeDirectDetailed(videoId, preferLowBitrate, signal, false);
  return detailed.verifiedAudio || detailed.unverifiedAudio || null;
}

export const resolveAudioStreamDirect = async (
  videoId: string,
  preferLowBitrate: boolean = false
): Promise<string | null> => {
  const res = await resolveYouTubeAudioDirect(videoId, preferLowBitrate);
  return res?.url || null;
};

/**
 * Resolves a YouTube audio stream whose first 512 KB chunk (`Range: bytes=0-524287`) is probe-verified HTTP 200/206,
 * used by AudioCacheService when unbounded `Range: bytes=0-` is blocked (`403`) on non-JioSaavn tracks.
 */
export async function resolveYouTubeBoundedStream(
  videoId: string,
  preferLowBitrate: boolean = false,
  signal?: AbortSignal,
  skipClientName?: string
): Promise<ResolvedAudioStream | null> {
  const cleanId = normalizeCleanId(videoId);
  if (!cleanId) return null;

  const profiles = getInnerTubeProfiles(false).filter(
    (p) =>
      (p.name === 'IOS' || p.name === 'ANDROID_20' || p.name === 'iOS_LEGACY') &&
      p.name !== skipClientName
  );
  const mp4Itags = preferLowBitrate ? [139, 140] : [140, 139];
  const webmItags = preferLowBitrate ? [249, 250, 251] : [251, 250, 249];
  const timedOutHosts = new Set<string>();
  const webmFallbacks: Array<{ fmt: any; matchedHeaders: Record<string, string> }> = [];

  const tryProbeBoundedFormat = async (
    fmt: any,
    matchedHeaders: Record<string, string>
  ): Promise<ResolvedAudioStream | null> => {
    const host = safeHostname(fmt.url);
    if (host && timedOutHosts.has(host)) return null;

    const cController = new AbortController();
    const onAbort = () => cController.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    const timerId = setTimeout(() => cController.abort(), 2500);
    try {
      const probe = await fetch(fmt.url, {
        method: 'GET',
        headers: { ...matchedHeaders, Range: 'bytes=0-524287' },
        signal: cController.signal,
      });
      const status = probe.status;
      const ct = (probe.headers?.get('content-type') || '').toLowerCase();
      const cr = probe.headers?.get('content-range') || '';
      const crLen = Number((cr.match(/\/(\d+)\s*$/) || [])[1] || fmt.contentLength || 0);
      try { probe.body?.cancel?.().catch(() => {}); } catch {}
      try { cController.abort(); } catch {}

      if (
        (status === 200 || status === 206) &&
        (!ct || ct.startsWith('audio/') || ct.includes('video/mp4') || ct.includes('application/octet-stream'))
      ) {
        return {
          url: fmt.url,
          headers: matchedHeaders,
          bitrateKbps: fmt.bitrate ? Math.round(Number(fmt.bitrate) / 1000) : undefined,
          mimeType: fmt.mimeType?.split(';')[0] || 'audio/mp4',
          itag: fmt.itag,
          isAdaptive: fmt.itag !== 18,
          requiresBoundedChunks: true,
          contentLength: crLen > 0 ? crLen : undefined,
          source: 'youtube_direct',
        };
      }
    } catch {
      if (host && !signal?.aborted) timedOutHosts.add(host);
    } finally {
      clearTimeout(timerId);
      signal?.removeEventListener('abort', onAbort);
    }
    return null;
  };

  for (const profile of profiles) {
    if (signal?.aborted) break;
    try {
      const res = await fetchWithTimeout(
        'https://www.youtube.com/youtubei/v1/player?prettyPrint=false&alt=json',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': profile.ua,
            ...(profile.extraHeaders || {}),
          },
          body: JSON.stringify({
            videoId: cleanId,
            context: { client: profile.clientContext },
          }),
        },
        3000,
        signal
      );
      if (!res.ok) continue;
      const data = await res.json();

      const parsedDur = Number(data?.videoDetails?.lengthSeconds || 0);
      if (parsedDur > 0) {
        knownVideoDurationCache.set(cleanId, parsedDur);
      }

      const adaptive = Array.isArray(data?.streamingData?.adaptiveFormats)
        ? data.streamingData.adaptiveFormats
        : [];
      const formats = Array.isArray(data?.streamingData?.formats)
        ? data.streamingData.formats
        : [];

      const matchedHeaders: Record<string, string> = {
        'User-Agent': profile.ua,
        Accept: '*/*',
      };

      const mp4Formats = [
        ...formats.filter((f: any) => f?.itag === 18 && typeof f.url === 'string' && f.url.startsWith('http')),
        ...mp4Itags
          .map((it) => adaptive.find((f: any) => f?.itag === it && typeof f.url === 'string' && f.url.startsWith('http')))
          .filter(Boolean),
      ];

      for (const fmt of mp4Formats) {
        if (signal?.aborted) break;
        const hit = await tryProbeBoundedFormat(fmt, matchedHeaders);
        if (hit) return hit;
      }

      for (const it of webmItags) {
        const wFmt = adaptive.find((f: any) => f?.itag === it && typeof f.url === 'string' && f.url.startsWith('http'));
        if (wFmt) webmFallbacks.push({ fmt: wFmt, matchedHeaders });
      }
    } catch {}
  }

  // Fallback to WebM adaptive audio only if no M4A/MP4 candidate succeeded across profiles
  for (const { fmt, matchedHeaders } of webmFallbacks) {
    if (signal?.aborted) break;
    const hit = await tryProbeBoundedFormat(fmt, matchedHeaders);
    if (hit) return hit;
  }
  return null;
}

interface CachedPlayerCipherContext {
  playerHash: string;
  sts: number;
  visitorData: string;
  decipherSig: (inputSig: string) => string;
  decipherN: (inputN: string) => string;
  expiresAt: number;
}

let cachedPlayerCipher: CachedPlayerCipherContext | null = null;
let inFlightPlayerCipher: Promise<CachedPlayerCipherContext | null> | null = null;

function generateRandomCpn(length: number = 16): string {
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_';
  let out = '';
  for (let i = 0; i < length; i++) {
    out += chars[Math.floor(Math.random() * chars.length)];
  }
  return out;
}

function parseFormEncodedParams(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  for (const part of raw.split('&')) {
    if (!part) continue;
    const eqIdx = part.indexOf('=');
    const kRaw = eqIdx >= 0 ? part.slice(0, eqIdx) : part;
    const vRaw = eqIdx >= 0 ? part.slice(eqIdx + 1) : '';
    try {
      const k = decodeURIComponent(kRaw.replace(/\+/g, ' '));
      const v = decodeURIComponent(vRaw.replace(/\+/g, ' '));
      out[k] = v;
    } catch {
      out[kRaw] = vRaw;
    }
  }
  return out;
}

function getUrlQueryParam(rawUrl: string, key: string): string | null {
  const qIdx = rawUrl.indexOf('?');
  if (qIdx === -1) return null;
  const hashIdx = rawUrl.indexOf('#', qIdx);
  const query = hashIdx >= 0 ? rawUrl.slice(qIdx + 1, hashIdx) : rawUrl.slice(qIdx + 1);
  for (const part of query.split('&')) {
    const eqIdx = part.indexOf('=');
    const k = eqIdx >= 0 ? part.slice(0, eqIdx) : part;
    if (k === key) {
      const vRaw = eqIdx >= 0 ? part.slice(eqIdx + 1) : '';
      try {
        return decodeURIComponent(vRaw.replace(/\+/g, ' '));
      } catch {
        return vRaw;
      }
    }
  }
  return null;
}

function setUrlQueryParam(rawUrl: string, key: string, value: string): string {
  const hashIdx = rawUrl.indexOf('#');
  const baseAndQuery = hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl;
  const fragment = hashIdx >= 0 ? rawUrl.slice(hashIdx) : '';
  const qIdx = baseAndQuery.indexOf('?');
  const base = qIdx >= 0 ? baseAndQuery.slice(0, qIdx) : baseAndQuery;
  const query = qIdx >= 0 ? baseAndQuery.slice(qIdx + 1) : '';
  const encodedPair = `${encodeURIComponent(key)}=${encodeURIComponent(value)}`;

  if (!query) {
    return `${base}?${encodedPair}${fragment}`;
  }

  let replaced = false;
  const parts = query.split('&').filter(Boolean).map((part) => {
    const eqIdx = part.indexOf('=');
    const k = eqIdx >= 0 ? part.slice(0, eqIdx) : part;
    if (k === key) {
      replaced = true;
      return encodedPair;
    }
    return part;
  });

  if (!replaced) {
    parts.push(encodedPair);
  }
  return `${base}?${parts.join('&')}${fragment}`;
}

function indexBaseJsTopLevelDefs(js: string): Map<string, string> {
  const defs = new Map<string, string>();
  const iifeIdx = js.indexOf('(function(');
  const bodyStart = js.indexOf('{', iifeIdx >= 0 ? iifeIdx : 0) + 1;
  if (bodyStart <= 0) return defs;

  let i = bodyStart;
  const n = js.length;
  let brace = 0;
  let paren = 0;
  let brack = 0;
  let inStr: string | null = null;
  let esc = false;
  let inLineComment = false;
  let inBlockComment = false;
  let stmtStart = i;

  const processPart = (part: string) => {
    const trimmed = part.trim();
    const m = trimmed.match(/^([a-zA-Z_$][a-zA-Z0-9_$]*)\s*=\s*([\s\S]+)$/);
    if (m) defs.set(m[1], m[2]);
  };

  const recordDecl = (stmt: string) => {
    let s = stmt.trim();
    if (!s) return;
    if (s.startsWith('var ')) s = s.slice(4).trim();
    else if (s.startsWith('let ')) s = s.slice(4).trim();
    else if (s.startsWith('const ')) s = s.slice(6).trim();

    let dB = 0;
    let dP = 0;
    let dK = 0;
    let q: string | null = null;
    let e = false;
    let partStart = 0;

    for (let k = 0; k < s.length; k++) {
      const ch = s[k];
      if (e) { e = false; continue; }
      if (q) { if (ch === '\\') e = true; else if (ch === q) q = null; continue; }
      if (ch === '/' && s[k + 1] === '*') {
        const endC = s.indexOf('*/', k + 2);
        if (endC === -1) break;
        k = endC + 1;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') { q = ch; continue; }
      if (ch === '{') dB++;
      else if (ch === '}') dB--;
      else if (ch === '(') dP++;
      else if (ch === ')') dP--;
      else if (ch === '[') dK++;
      else if (ch === ']') dK--;
      else if (ch === ',' && dB === 0 && dP === 0 && dK === 0) {
        processPart(s.slice(partStart, k));
        partStart = k + 1;
      }
    }
    processPart(s.slice(partStart));
  };

  while (i < n) {
    const ch = js[i];
    if (inLineComment) { if (ch === '\n') inLineComment = false; i++; continue; }
    if (inBlockComment) { if (ch === '*' && js[i + 1] === '/') { inBlockComment = false; i += 2; continue; } i++; continue; }
    if (esc) { esc = false; i++; continue; }
    if (inStr) { if (ch === '\\') esc = true; else if (ch === inStr) inStr = null; i++; continue; }
    if (ch === '/' && js[i + 1] === '*') { inBlockComment = true; i += 2; continue; }
    if (ch === '/' && js[i + 1] === '/') { inLineComment = true; i += 2; continue; }

    if (ch === '/' && brace >= 0) {
      let prev = '';
      for (let p = i - 1; p >= stmtStart; p--) {
        if (!/\s/.test(js[p])) { prev = js[p]; break; }
      }
      if ('=(,:?!&|;{[+-*%~<>'.includes(prev) || js.slice(Math.max(0, i - 6), i) === 'return') {
        i++;
        let inClass = false;
        while (i < n) {
          const rc = js[i];
          if (rc === '\\') { i += 2; continue; }
          if (rc === '[') inClass = true;
          else if (rc === ']') inClass = false;
          else if (rc === '/' && !inClass) { i++; break; }
          i++;
        }
        continue;
      }
    }

    if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; i++; continue; }
    if (ch === '{') brace++;
    else if (ch === '}') {
      brace--;
      if (brace < 0) break;
    } else if (ch === '(') paren++;
    else if (ch === ')') paren--;
    else if (ch === '[') brack++;
    else if (ch === ']') brack--;

    if ((ch === ';' || ch === '\n') && brace === 0 && paren === 0 && brack === 0) {
      recordDecl(js.slice(stmtStart, i));
      stmtStart = i + 1;
    }
    i++;
  }
  return defs;
}

function buildBaseJsCipherSolver(js: string): {
  sts: number;
  decipherSig: (inputSig: string) => string;
  decipherN: (inputN: string) => string;
} | null {
  try {
    const sts = Number(js.match(/signatureTimestamp\s*:\s*(\d+)/)?.[1] || 0);
    if (!sts) return null;

    const defs = indexBaseJsTopLevelDefs(js);
    if (defs.size === 0) return null;

    let arrName: string | null = null;
    for (const [k, v] of defs.entries()) {
      if (v.includes('signatureCipher') && v.includes('.split(";")')) {
        arrName = k;
        break;
      }
    }
    if (!arrName) return null;

    const spMatch = js.match(
      /c&&\(c=([a-zA-Z0-9_$]+\(\d+,\d+,[a-zA-Z0-9_$]+\(\d+,\d+,c\)\)),a\[[^\]]+(?:\[[^\]]+\])?\]\(b,([a-zA-Z0-9_$]+\(\d+,\d+,c\))\)/
    );
    const hsMatch = !spMatch
      ? js.match(
          /if\(([a-zA-Z0-9_$]+)\.s\)\{var [^;]+?([a-zA-Z0-9_$]+\(\d+,\d+,[a-zA-Z0-9_$]+\(\d+,\d+,\1\.s\)\));[a-zA-Z0-9_$]+\[[^\]]+(?:\[[^\]]+\])?\]\([^,]+,([a-zA-Z0-9_$]+\(\d+,\d+,[a-zA-Z0-9_$]+\))\)/
        )
      : null;

    let sigStep1 = '';
    let sigStep2 = '';
    if (spMatch) {
      sigStep1 = spMatch[1].replace(/,c\)\)$/, ',inputSig))');
      sigStep2 = spMatch[2].replace(/,c\)$/, ',p)');
    } else if (hsMatch) {
      const sv = hsMatch[1];
      sigStep1 = hsMatch[2].replace(new RegExp(`,${sv}\\.s\\)\\)$`), ',inputSig))');
      sigStep2 = hsMatch[3].replace(/,[a-zA-Z0-9_$]+\)$/, ',p)');
    }
    if (!sigStep1 || !sigStep2) return null;

    let nMainFn: string | null = null;
    let nVmFn: string | null = null;
    for (const [k, v] of defs.entries()) {
      if (v.includes("/(),'([,(,])/") || v.includes("('([,(,])")) nMainFn = k;
      if (v.includes(`new Date(${arrName}[`)) nVmFn = k;
    }

    let nEntryExpr = '';
    if (nMainFn && nVmFn) {
      const tableLiteral = defs.get(arrName) || '[]';
      const table: string[] = new Function(`return (${tableLiteral});`)();
      const nTokenIdx = Array.isArray(table) ? table.indexOf('n') : -1;
      const nVmBody = defs.get(nVmFn) || '';
      const xorMatch = nVmBody.match(
        new RegExp(
          `var [a-zA-Z0-9_$]+=${nMainFn}\\((e(?:\\^(\\d+))?),(e(?:\\^(\\d+))?),c\\);[a-zA-Z0-9_$]+\\[${arrName}\\[e(?:\\^\\d+)?\\]\\]\\(${arrName}\\[(e(?:\\^(\\d+))?)\\]`
        )
      );
      if (xorMatch && nTokenIdx >= 0) {
        const k1 = xorMatch[2] ? Number(xorMatch[2]) : 0;
        const k2 = xorMatch[4] ? Number(xorMatch[4]) : 0;
        const kN = xorMatch[6] ? Number(xorMatch[6]) : 0;
        const eVal = kN ^ nTokenIdx;
        nEntryExpr = `${nMainFn}(${eVal ^ k1},${eVal ^ k2},inputN)`;
      }
    }

    if (!nEntryExpr) {
      const classicMatch = js.match(/\.get\("n"\)\)&&\(b=([a-zA-Z0-9_$]+)(?:\[(\d+)\])?\([a-zA-Z0-9_$]+\)/);
      if (classicMatch) {
        nEntryExpr = classicMatch[2] ? `${classicMatch[1]}[${classicMatch[2]}](inputN)` : `${classicMatch[1]}(inputN)`;
        nMainFn = classicMatch[1];
      }
    }
    if (!nEntryExpr) return null;

    const isPureSolverExpr = (expr: string): boolean => {
      const t = (expr || '').trim();
      return (
        /^function\s*\(/.test(t) ||
        /^-?\d+(\.\d+)?(e[+-]?\d+)?$/i.test(t) ||
        /^["'][^]*["']\.split\(";"\)$/.test(t) ||
        /^["'][^"']*["']$/.test(t) ||
        /^\{[a-zA-Z0-9_$]+\s*:\s*function\s*\(/.test(t) ||
        (/^\[/.test(t) && !t.includes('new g.') && !t.includes('document') && !t.includes('g.')) ||
        /^(?:true|false|null|void 0)$/.test(t)
      );
    };

    const extractRefs = (code: string): string[] => {
      const cleaned = code
        .replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""')
        .replace(/\.[a-zA-Z_$][a-zA-Z0-9_$]*/g, '');
      const out: string[] = [];
      for (const m of cleaned.matchAll(/(?:^|[^a-zA-Z0-9_$])([a-zA-Z_$][a-zA-Z0-9_$]*)(?![a-zA-Z0-9_$])/g)) {
        out.push(m[1]);
      }
      return out;
    };

    const needed = new Set<string>([arrName, nMainFn, nVmFn].filter(Boolean) as string[]);
    const queue = [...needed];
    for (const r of extractRefs(`${sigStep1};${sigStep2};${nEntryExpr}`)) {
      if (defs.has(r) && !needed.has(r)) {
        needed.add(r);
        queue.push(r);
      }
    }

    const visited = new Set<string>();
    const skipped = new Set<string>();
    while (queue.length > 0) {
      const sym = queue.shift()!;
      if (visited.has(sym)) continue;
      visited.add(sym);
      const expr = defs.get(sym);
      if (!expr) continue;
      for (const ref of extractRefs(expr)) {
        if (ref === 'g' || ref === 'window' || ref === 'document' || ref === 'self' || visited.has(ref)) continue;
        if (defs.has(ref)) {
          if (isPureSolverExpr(defs.get(ref)!)) {
            needed.add(ref);
            queue.push(ref);
          } else {
            skipped.add(ref);
          }
        }
      }
    }

    const safeDecl = [
      ...[...skipped].map((s) => `var ${s}=undefined;`),
      ...[...needed]
        .filter((s) => s !== 'window' && s !== 'document' && s !== 'self')
        .map((s) => `var ${s}=${defs.get(s)};`),
    ].join('\n');

    const factoryBody = `
      var g = {};
      var window = typeof globalThis !== 'undefined' ? globalThis : {};
      var self = window;
      var document = {};
      ${safeDecl}
      return {
        decipherSig: function(inputSig) {
          var p = ${sigStep1};
          return ${sigStep2};
        },
        decipherN: function(inputN) {
          return ${nEntryExpr};
        }
      };
    `;

    const solver = new Function(factoryBody)() as {
      decipherSig: (s: string) => string;
      decipherN: (n: string) => string;
    };

    // Quick sanity check so broken solvers never get cached
    const nCheck = solver.decipherN('AbCdEfGhIjKlMnOp');
    if (!nCheck || typeof nCheck !== 'string' || nCheck.startsWith('enhanced_except_')) {
      return null;
    }

    return { sts, decipherSig: solver.decipherSig, decipherN: solver.decipherN };
  } catch (err) {
    console.warn('[musicApi] buildBaseJsCipherSolver failed:', err);
    return null;
  }
}

async function getCachedPlayerCipherContext(
  videoId: string,
  signal?: AbortSignal
): Promise<CachedPlayerCipherContext | null> {
  if (cachedPlayerCipher && cachedPlayerCipher.expiresAt > Date.now()) {
    return cachedPlayerCipher;
  }
  if (inFlightPlayerCipher) {
    return inFlightPlayerCipher;
  }

  const work = (async (): Promise<CachedPlayerCipherContext | null> => {
    try {
      let html = '';
      for (const pageUrl of [
        `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`,
        `https://www.youtube.com/embed/${encodeURIComponent(videoId)}`,
      ]) {
        if (signal?.aborted) return null;
        try {
          const res = await fetchWithTimeout(
            pageUrl,
            {
              headers: {
                'User-Agent': BROWSER_UA,
                'Accept-Language': 'en-US,en;q=0.9',
                Referer: 'https://www.youtube.com/',
              },
            },
            5000,
            signal
          );
          if (res.ok) {
            const text = await res.text();
            if (text.includes('/s/player/')) {
              html = text;
              break;
            }
          }
        } catch {}
      }

      if (!html || signal?.aborted) return null;
      const hashMatch = html.match(/\/s\/player\/([a-zA-Z0-9_-]+)\//);
      const playerHash = hashMatch?.[1];
      if (!playerHash) return null;

      const visitorData =
        (html.match(/"VISITOR_DATA":"([^"]+)"/) || html.match(/"visitorData":"([^"]+)"/))?.[1] || '';

      if (
        cachedPlayerCipher &&
        cachedPlayerCipher.playerHash === playerHash &&
        cachedPlayerCipher.expiresAt > Date.now()
      ) {
        return cachedPlayerCipher;
      }

      const iasUrl = `https://www.youtube.com/s/player/${playerHash}/player_ias.vflset/en_US/base.js`;
      const jsRes = await fetchWithTimeout(iasUrl, { headers: { 'User-Agent': BROWSER_UA } }, 10000, signal);
      if (!jsRes.ok || signal?.aborted) return null;
      const jsText = await jsRes.text();
      if (!jsText || jsText.length < 100000) return null;

      const built = buildBaseJsCipherSolver(jsText);
      if (!built) return null;

      cachedPlayerCipher = {
        playerHash,
        sts: built.sts,
        visitorData,
        decipherSig: built.decipherSig,
        decipherN: built.decipherN,
        expiresAt: Date.now() + PLAYER_CIPHER_TTL_MS,
      };
      return cachedPlayerCipher;
    } catch (err) {
      console.warn('[musicApi] getCachedPlayerCipherContext failed:', err);
      return null;
    } finally {
      inFlightPlayerCipher = null;
    }
  })();

  inFlightPlayerCipher = work;
  return work;
}

function resolveCipherFormatUrl(
  fmt: any,
  cipherCtx: CachedPlayerCipherContext,
  cpn: string
): string | null {
  try {
    let resolvedUrl = typeof fmt?.url === 'string' ? fmt.url : '';
    const rawCipher = fmt?.signatureCipher || fmt?.cipher;
    if (!resolvedUrl && typeof rawCipher === 'string' && rawCipher.length > 0) {
      const parsed = parseFormEncodedParams(rawCipher);
      const baseUrl = parsed.url;
      if (!baseUrl || !baseUrl.startsWith('http')) return null;
      resolvedUrl = baseUrl;
      if (parsed.s) {
        const spKey = parsed.sp || 'sig';
        const deciphered = decodeURIComponent(cipherCtx.decipherSig(encodeURIComponent(parsed.s)));
        resolvedUrl = setUrlQueryParam(resolvedUrl, spKey, deciphered);
      }
    }
    if (!resolvedUrl || !resolvedUrl.startsWith('http')) return null;

    resolvedUrl = setUrlQueryParam(resolvedUrl, 'cpn', cpn);
    const nVal = getUrlQueryParam(resolvedUrl, 'n');
    if (nVal) {
      const transformedN = cipherCtx.decipherN(nVal);
      if (transformedN && !transformedN.startsWith('enhanced_except_')) {
        resolvedUrl = setUrlQueryParam(resolvedUrl, 'n', transformedN);
      }
    }
    return resolvedUrl;
  } catch {
    return null;
  }
}

/**
 * Resolves a full-length YouTube audio/MP4 stream verified past the 2.5 MB threshold (no 1 MB cutoff)
 * using base.js sig + n decryption, signatureTimestamp, visitorData, and cpn across WEB_REMIX and MWEB.
 */
export async function resolveFullYouTubeAudioStream(
  videoId: string,
  preferLowBitrate: boolean = false,
  signal?: AbortSignal,
  excludeAdaptive: boolean = false,
  excludeItags: number[] = []
): Promise<ResolvedAudioStream | null> {
  const cleanId = normalizeCleanId(videoId);
  if (!cleanId || signal?.aborted) return null;

  const cipherCtx = await getCachedPlayerCipherContext(cleanId, signal);
  if (!cipherCtx || signal?.aborted) return null;

  const excludedItagSet = new Set(excludeItags);
  const timedOutHosts = new Set<string>();

  const webProfiles = [
    {
      name: 'WEB_REMIX',
      ua: BROWSER_UA,
      origin: 'https://music.youtube.com',
      referer: 'https://music.youtube.com/',
      clientContext: {
        hl: 'en',
        gl: 'IN',
        clientName: 'WEB_REMIX',
        clientVersion: '1.20261209.03.00',
        ...(cipherCtx.visitorData ? { visitorData: cipherCtx.visitorData } : {}),
      },
    },
    {
      name: 'MWEB',
      ua: MWEB_PLAYER_UA,
      origin: 'https://m.youtube.com',
      referer: 'https://m.youtube.com/',
      clientContext: {
        hl: 'en',
        gl: 'IN',
        clientName: 'MWEB',
        clientVersion: '2.20261209.00.00',
        ...(cipherCtx.visitorData ? { visitorData: cipherCtx.visitorData } : {}),
      },
    },
  ];

  const retryProfiles: typeof webProfiles = [];
  let sawUnknown18 = false;

  const tryProfile = async (wp: (typeof webProfiles)[number]): Promise<ResolvedAudioStream | null> => {
    try {
      const cpn = generateRandomCpn(16);
      const res = await fetchWithTimeout(
        'https://www.youtube.com/youtubei/v1/player?prettyPrint=false&alt=json',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': wp.ua,
            Origin: wp.origin,
            Referer: wp.referer,
          },
          body: JSON.stringify({
            videoId: cleanId,
            cpn,
            context: { client: wp.clientContext },
            playbackContext: {
              contentPlaybackContext: {
                signatureTimestamp: cipherCtx.sts,
                html5Preference: 'HTML5_PREF_WANTS',
              },
            },
          }),
        },
        3500,
        signal
      );
      if (!res.ok) return null;
      const data = await res.json();

      const parsedDur = Number(data?.videoDetails?.lengthSeconds || 0);
      if (parsedDur > 0) {
        knownVideoDurationCache.set(cleanId, parsedDur);
      }

      const playability = data?.playabilityStatus?.status;
      if (playability && playability !== 'OK' && !data?.streamingData) {
        return null;
      }

      const formats = Array.isArray(data?.streamingData?.formats) ? data.streamingData.formats : [];
      const adaptive = Array.isArray(data?.streamingData?.adaptiveFormats)
        ? data.streamingData.adaptiveFormats
        : [];

      // Candidate priority: test lightweight audio (140/251) first unless excluded; always fall back to progressive 18
      // which bypasses YouTube's adaptive PO-token cutoff past 1 MB and streams 100% of the song cleanly.
      const desiredFormats: any[] = [];
      if (!excludeAdaptive) {
        const audioItags = preferLowBitrate ? [139, 140, 249, 250, 251] : [140, 251, 139, 250, 249];
        for (const it of audioItags.slice(0, 2)) {
          if (excludedItagSet.has(it)) continue;
          const match = adaptive.find((f: any) => f?.itag === it && (f?.url || f?.signatureCipher || f?.cipher));
          if (match) desiredFormats.push(match);
        }
      }

      if (!excludedItagSet.has(18)) {
        const f18 = formats.find((f: any) => f?.itag === 18 && (f?.url || f?.signatureCipher || f?.cipher));
        if (f18) desiredFormats.push(f18);
      }

      const matchedHeaders: Record<string, string> = {
        'User-Agent': wp.ua,
        Origin: wp.origin,
        Referer: wp.referer,
        Accept: '*/*',
      };

      for (const fmt of desiredFormats) {
        if (signal?.aborted) break;
        const solvedUrl = resolveCipherFormatUrl(fmt, cipherCtx, cpn);
        if (!solvedUrl) continue;

        const host = safeHostname(solvedUrl);
        if (fmt.itag !== 18 && host && timedOutHosts.has(host)) continue;

        const probe = await probeStreamDetailed(solvedUrl, matchedHeaders, 3200, signal);
        if (probe.state === 'ok') {
          const finalStreamUrl = probe.finalUrl || solvedUrl;
          const parsedLen = Number(fmt.contentLength || getUrlQueryParam(finalStreamUrl, 'clen') || probe.totalBytes || 0);
          return {
            url: finalStreamUrl,
            headers: matchedHeaders,
            bitrateKbps: fmt.bitrate ? Math.round(Number(fmt.bitrate) / 1000) : undefined,
            mimeType: fmt.mimeType?.split(';')[0] || (fmt.itag === 18 ? 'video/mp4' : 'audio/mp4'),
            itag: fmt.itag,
            isAdaptive: fmt.itag !== 18,
            requiresBoundedChunks: false,
            contentLength: parsedLen > 0 ? parsedLen : undefined,
            source: 'youtube_direct',
          };
        }
        if (probe.state === 'unknown') {
          if (host) timedOutHosts.add(host);
          if (fmt.itag === 18) sawUnknown18 = true;
        }
      }
    } catch (err) {
      if (!signal?.aborted) {
        console.warn(`[musicApi] ${wp.name} full decipher failed:`, err);
      }
    }
    return null;
  };

  for (const wp of webProfiles) {
    if (signal?.aborted) break;
    const hit = await tryProfile(wp);
    if (hit) return hit;
    if (sawUnknown18) retryProfiles.push(wp);
  }

  for (const wp of retryProfiles.slice(0, 1)) {
    if (signal?.aborted) break;
    const hit = await tryProfile(wp);
    if (hit) return hit;
  }

  return null;
}

async function fetchBackendStream(
  cleanId: string,
  signal?: AbortSignal
): Promise<ResolvedAudioStream | null> {
  try {
    const res = await fetchWithTimeout(
      `${API_BASE}/stream?id=${encodeURIComponent(cleanId)}`,
      {},
      4000,
      signal
    );
    if (res.ok) {
      const data = await res.json();
      const directUrl = typeof data === 'string' ? data : data?.url;
      if (typeof directUrl === 'string' && directUrl.startsWith('http')) {
        return {
          url: directUrl,
          headers: { 'User-Agent': ANDROID_PLAYER_UA, Accept: '*/*' },
          source: 'backend',
        };
      }
    }
  } catch (err) {
    if (!signal?.aborted) {
      console.warn('[musicApi] Backend stream fetch failed:', err);
    }
  }
  return null;
}

async function resolveStreamUncached(
  id: string,
  options: StreamResolutionOptions = {}
): Promise<ResolvedAudioStream | null> {
  const cleanId = normalizeCleanId(id);
  if (!cleanId) return null;

  const meta = trackMetadataCache.get(cleanId) || trackMetadataCache.get(id);
  const title = options.title || meta?.title || '';
  const artist = options.artist || meta?.artist || '';
  const duration = options.duration || meta?.duration || knownVideoDurationCache.get(cleanId);
  const preferLowBitrate = options.preferLowBitrate === true;
  const forceFallback = options.forceFallback === true;
  const excludeAdaptive = options.excludeAdaptive === true;
  const excludeItags = Array.isArray(options.excludeItags) ? options.excludeItags : [];
  const excludedSources = new Set(options.excludeSources || []);
  const signal = options.signal;

  const isVirtualChartId = id.startsWith('chart_') || id.startsWith('new_release_');

  if (isVirtualChartId) {
    if (title && !excludedSources.has('saavn')) {
      const saavnChartStream = await findStrictJioSaavnMatch(
        title,
        artist,
        duration,
        preferLowBitrate,
        signal,
        true
      );
      if (saavnChartStream) {
        const probe = await probeStreamPlayable(saavnChartStream.url, saavnChartStream.headers, 2800, signal);
        if (probe === 'ok' || probe === 'unknown') return saavnChartStream;
      }
    }
    if (meta) {
      const resolvedMeta = await resolveTrackForPlayback(meta);
      if (resolvedMeta?.id && resolvedMeta.id !== id) {
        return resolveStreamUncached(resolvedMeta.id, {
          ...options,
          title: resolvedMeta.title,
          artist: resolvedMeta.artist,
          duration: resolvedMeta.duration,
        });
      }
    }
    return null;
  }

  let unverifiedFallback: ResolvedAudioStream | null = null;

  // Priority 1: Strictly verified JioSaavn studio catalog (passes unbounded ExoPlayer bytes=0- & 2MB cleanly)
  if (title && !excludedSources.has('saavn')) {
    const saavnStream = await findStrictJioSaavnMatch(
      title,
      artist,
      duration,
      preferLowBitrate,
      signal,
      false,
      cleanId
    );
    if (signal?.aborted) return null;

    if (saavnStream) {
      const saavnProbe = await probeStreamPlayable(saavnStream.url, saavnStream.headers, 2800, signal);
      if (signal?.aborted) return null;
      if (saavnProbe === 'ok') {
        return saavnStream;
      }
      if (saavnProbe === 'unknown') {
        unverifiedFallback = saavnStream;
      }
      if (!preferLowBitrate && saavnStream.url.includes('_160.mp4')) {
        const url96 = saavnStream.url.replace('_160.mp4', '_96.mp4');
        const probe96 = await probeStreamPlayable(url96, saavnStream.headers, 2800, signal);
        if (signal?.aborted) return null;
        if (probe96 === 'ok') {
          return { ...saavnStream, url: url96, bitrateKbps: 96 };
        }
        if (probe96 === 'unknown' && !unverifiedFallback) {
          unverifiedFallback = { ...saavnStream, url: url96, bitrateKbps: 96 };
        }
      }
    }
  }

  if (signal?.aborted) return null;

  // Priority 2: Full-song YouTube cipher resolver (WEB_REMIX + MWEB with base.js sig/n + cpn, verified past 2.5 MB)
  if (!excludedSources.has('youtube_direct')) {
    const fullStream = await resolveFullYouTubeAudioStream(
      cleanId,
      preferLowBitrate,
      signal,
      excludeAdaptive,
      excludeItags
    );
    if (signal?.aborted) return null;
    if (fullStream?.url) {
      return fullStream;
    }

    // Priority 3: Multi-client InnerTube fallback (HLS / unencrypted clients, verified past 2.5 MB)
    const detailed = await resolveYouTubeDirectDetailed(
      cleanId,
      preferLowBitrate,
      signal,
      forceFallback,
      excludeAdaptive,
      excludeItags
    );
    if (signal?.aborted) return null;
    if (detailed.verifiedAudio) {
      return detailed.verifiedAudio;
    }
    if (!unverifiedFallback && detailed.unverifiedAudio) {
      unverifiedFallback = detailed.unverifiedAudio;
    }
  }

  if (signal?.aborted) return null;

  // Priority 3: Vercel backend fallback verified with unbounded ExoPlayer probe
  if (!excludedSources.has('backend')) {
    const backendStream = await fetchBackendStream(cleanId, signal);
    if (signal?.aborted) return null;
    if (backendStream) {
      const backendProbe = await probeStreamPlayable(backendStream.url, backendStream.headers, 2800, signal);
      if (signal?.aborted) return null;
      if (backendProbe === 'ok') {
        return backendStream;
      }
      if (backendProbe === 'unknown' && !unverifiedFallback) {
        unverifiedFallback = backendStream;
      }
    }
  }

  return unverifiedFallback;
}

export async function getResolvedStreamInfo(
  id: string,
  options: StreamResolutionOptions = {}
): Promise<ResolvedAudioStream | null> {
  if (!id) return null;
  const cleanId = normalizeCleanId(id);
  const tier = options.preferLowBitrate ? 'low' : 'std';
  const cacheKey = `${cleanId || id}:${tier}`;

  if (options.bypassCache) {
    invalidateStreamCache(id);
  } else {
    const cached = streamUrlCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now() && isUrlNotExpired(cached.stream.url)) {
      return cached.stream;
    }
  }

  if (options.signal?.aborted) return null;

  // Deduplicate concurrent calls ONLY when callers aren't passing an already-cancelled signal
  const existingInFlight = !options.signal ? inFlightStreamRequests.get(cacheKey) : undefined;
  if (existingInFlight) {
    return existingInFlight;
  }

  const workPromise = (async (): Promise<ResolvedAudioStream | null> => {
    try {
      const resolved = await resolveStreamUncached(id, options);
      if (resolved?.url && resolved.url.startsWith('http') && isUrlNotExpired(resolved.url)) {
        streamUrlCache.set(cacheKey, {
          stream: resolved,
          expiresAt: Date.now() + STREAM_CACHE_TTL_MS,
        });
      }
      return resolved;
    } catch (err) {
      console.warn('[musicApi] getResolvedStreamInfo error:', err);
      return null;
    } finally {
      if (!options.signal) {
        inFlightStreamRequests.delete(cacheKey);
      }
    }
  })();

  if (!options.signal) {
    inFlightStreamRequests.set(cacheKey, workPromise);
  }

  return workPromise;
}

export const getAudioStream = async (
  id: string,
  options?: StreamResolutionOptions
): Promise<string | null> => {
  const info = await getResolvedStreamInfo(id, options);
  return info?.url || null;
};

export async function getSearchSuggestions(query: string, signal?: AbortSignal): Promise<string[]> {
  if (!query || query.trim().length < 2) return [];
  try {
    const res = await fetch(`https://suggestqueries.google.com/complete/search?client=firefox&ds=yt&q=${encodeURIComponent(query.trim())}`, { signal });
    if (!res.ok) return [];
    const json = await res.json();
    if (Array.isArray(json) && Array.isArray(json[1])) {
      return (json[1] as any[]).filter(item => typeof item === 'string');
    }
  } catch (e: any) {
    if (e.name !== 'AbortError') console.error('Suggestion failed', e);
  }
  return [];
}

export async function getRecommendedTracks(seedTrackId?: string): Promise<TrackMetadata[]> {
  try {
    if (seedTrackId) {
      const cleanSeedId = String(seedTrackId).replace(/^yt_/i, '').trim();
      const radioTracks = await fetchYouTubeMusicRadio(cleanSeedId);
      if (Array.isArray(radioTracks) && radioTracks.length > 0) {
        return radioTracks;
      }
    }

    const history = getListenHistory();
    if (history && history.length > 0) {
      const firstTrack = history[0];
      if (firstTrack?.id) {
        const cleanSeedId = String(firstTrack.id).replace(/^yt_/i, '').trim();
        const radioTracks = await fetchYouTubeMusicRadio(cleanSeedId);
        if (Array.isArray(radioTracks) && radioTracks.length > 0) {
          return radioTracks;
        }
      }

      // Pick up to 2 unique recent artists
      const uniqueArtists: string[] = [];
      for (const track of history) {
        const artist = track.artist?.trim();
        if (artist && artist !== 'Unknown Artist' && !uniqueArtists.includes(artist)) {
          uniqueArtists.push(artist);
        }
        if (uniqueArtists.length >= 2) break;
      }

      if (uniqueArtists.length > 0) {
        const collectedTracks: TrackMetadata[] = [];
        for (const artist of uniqueArtists) {
          const songs = await searchTracks(`${artist} top songs`);
          if (Array.isArray(songs) && songs.length > 0) {
            collectedTracks.push(...songs.slice(0, 10));
          }
        }

        if (collectedTracks.length > 0) {
          // Deduplicate by ID
          const seen = new Set<string>();
          const deduped: TrackMetadata[] = [];
          for (const track of collectedTracks) {
            if (track?.id && !seen.has(track.id)) {
              seen.add(track.id);
              deduped.push(track);
            }
          }
          if (deduped.length > 0) {
            return deduped;
          }
        }
      }
    }

    // Default recommendations for fresh installs or when no history matches
    const fallbackResults = await searchTracks('Bollywood acoustic hits');
    if (Array.isArray(fallbackResults) && fallbackResults.length > 0) {
      return fallbackResults;
    }
  } catch (error) {
    console.error('Error fetching recommended tracks:', error);
  }
  return FALLBACK_RESULTS;
}

/**
 * Strategy A: Fetch native YouTube Music Automix Radio queue (Innertube v1/next / RDAMVM)
 */
export async function fetchYouTubeMusicRadio(videoId: string): Promise<TrackMetadata[]> {
  try {
    const response = await fetch('https://music.youtube.com/youtubei/v1/next', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'X-YouTube-Client-Name': '67', // WEB_REMIX (YouTube Music)
        'X-YouTube-Client-Version': '1.20240101.01.00',
        'Origin': 'https://music.youtube.com',
      },
      body: JSON.stringify({
        enablePersistentPlaylistPanel: true,
        isAudioOnly: true,
        tunerSettingValue: 'AUTOMIX_SETTING_NORMAL',
        playlistId: `RDAMVM${videoId}`, // YouTube Music Radio Station ID
        videoId: videoId,
        context: {
          client: {
            clientName: 'WEB_REMIX',
            clientVersion: '1.20240101.01.00',
            hl: 'en',
            gl: 'IN',
          },
        },
      }),
    });

    if (!response.ok) {
      console.warn(`[YTM Radio] HTTP ${response.status} from Innertube next endpoint`);
      return [];
    }

    const data = await response.json();
    
    // Parse playlistPanelVideoRenderer items from the tabs/musicQueueRenderer
    const tabs = data?.contents?.singleColumnMusicWatchNextResultsRenderer?.tabbedRenderer?.watchNextTabbedResultsRenderer?.tabs ||
                 data?.contents?.singleColumnMusicWatchNextResultsRenderer?.tabRenderer?.tabs || [];
    const queueTab = tabs.find((t: any) => t.tabRenderer?.content?.musicQueueRenderer) || tabs[0];
    const items = queueTab?.tabRenderer?.content?.musicQueueRenderer?.content?.playlistPanelRenderer?.contents ||
                  data?.continuationContents?.playlistPanelContinuation?.contents || [];

    const tracks: TrackMetadata[] = [];
    for (const item of items) {
      const renderer = item.playlistPanelVideoRenderer;
      if (!renderer || !renderer.videoId) continue;
      
      // Avoid adding the active track itself
      if (renderer.videoId === videoId) continue;

      const title = renderer.title?.runs?.[0]?.text || 'Unknown Title';
      const artist = renderer.longBylineText?.runs?.[0]?.text || renderer.shortBylineText?.runs?.[0]?.text || 'Unknown Artist';
      const durationText = renderer.lengthText?.runs?.[0]?.text || '';
      const thumbnails = renderer.thumbnail?.thumbnails || [];
      const artwork = thumbnails[thumbnails.length - 1]?.url;

      tracks.push({
        id: renderer.videoId,
        url: '',
        title,
        artist,
        artwork,
        duration: parseDurationToSeconds(durationText),
      });
    }

    registerTrackListMetadata(tracks);
    return tracks;
  } catch (err) {
    console.warn('[YTM Radio] Failed to fetch Innertube radio queue:', err);
    return [];
  }
}

/**
 * Strategy B: Query JioSaavn's song recommendation endpoint (reco.getreco)
 */
export async function fetchSaavnReco(songId: string): Promise<TrackMetadata[]> {
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 4500);
    const url = `https://www.jiosaavn.com/api.php?__call=reco.getreco&api_version=4&_format=json&_marker=0&ctx=android&songid=${encodeURIComponent(songId)}&pid=${encodeURIComponent(songId)}`;
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      },
    });
    clearTimeout(timeoutId);

    if (!response.ok) return [];
    const data = await response.json();
    if (!Array.isArray(data)) return [];

    const tracks: TrackMetadata[] = [];
    for (const item of data) {
      const id = item.id || item.song_id;
      if (!id || String(id) === String(songId)) continue;

      const title = item.title || item.song || 'Unknown Title';
      const artist = item.more_info?.singers || item.more_info?.music || item.primary_artists || 'Unknown Artist';
      let artwork = item.image;
      if (typeof artwork === 'string') {
        artwork = artwork.replace('150x150', '500x500').replace('http:', 'https:');
      }

      const encUrl = item.more_info?.encrypted_media_url;
      const decodedUrl = encUrl ? decryptSaavnMediaUrl(encUrl).replace('_96.mp4', '_160.mp4') : '';

      tracks.push({
        id: String(id),
        title,
        artist,
        artwork,
        duration: parseDurationToSeconds(item.duration || item.more_info?.duration),
        url: decodedUrl.startsWith('http') ? decodedUrl : '',
      });
    }
    registerTrackListMetadata(tracks);
    return tracks;
  } catch (err) {
    console.warn('[Saavn Reco] Failed to fetch Saavn recommendations:', err);
    return [];
  }
}

/**
 * Strategy C: Unified Algorithmic Recommendations
 * Evaluates track source and retrieves authentic radio/recommendation queue.
 */
export async function getAlgorithmicRecommendations(track: TrackMetadata): Promise<TrackMetadata[]> {
  if (!track) return [];

  const trackId = (track.id || '').trim();
  const isYouTubeId = /^[a-zA-Z0-9_-]{11}$/.test(trackId);
  const isSaavnId = /^\d+$/.test(trackId);

  // 1. YouTube video ID
  if (isYouTubeId) {
    const ytmTracks = await fetchYouTubeMusicRadio(trackId);
    if (ytmTracks.length > 0) return ytmTracks;
  }

  // 2. JioSaavn numeric ID
  if (isSaavnId) {
    const saavnTracks = await fetchSaavnReco(trackId);
    if (saavnTracks.length > 0) return saavnTracks;
  }

  // 3. Resolve YouTube video ID once and query native YTM radio
  try {
    const query = `${track.title || ''} ${track.artist || ''}`.trim();
    if (query) {
      const searchResults = await searchTracks(query);
      const matched = searchResults.find(t => t.id && /^[a-zA-Z0-9_-]{11}$/.test(t.id));
      if (matched?.id) {
        const radioTracks = await fetchYouTubeMusicRadio(matched.id);
        if (radioTracks.length > 0) return radioTracks;
      }
    }
  } catch (err) {
    console.warn('[AlgorithmicReco] Failed to resolve videoId for radio:', err);
  }

  return [];
}

export const fetchRelatedRadioTracks = getAlgorithmicRecommendations;

export async function getRelatedTracks(videoId: string): Promise<TrackMetadata[]> {
  if (/^[a-zA-Z0-9_-]{11}$/.test(videoId)) {
    const radio = await fetchYouTubeMusicRadio(videoId);
    if (radio.length > 0) return radio;
  }
  return getRecommendedTracks();
}

interface ChartCacheEntry {
  data: TrackMetadata[];
  timestamp: number;
}

const chartCache: Record<'india' | 'global', ChartCacheEntry | null> = {
  india: null,
  global: null,
};

const CHART_CACHE_TTL = 10 * 60 * 1000; // 10 minutes cache TTL

// In-memory cache for New Releases
const NEW_RELEASES_CACHE_TTL = 30 * 60 * 1000; // 30 minutes
const newReleasesCache: Record<string, { data: TrackMetadata[]; timestamp: number }> = {};

// Comprehensive keyword blacklists to ensure authentic, clean music
const UNIVERSAL_EXCLUDED_KEYWORDS = [
  'jukebox', 'non stop', 'non-stop', 'mashup', 'audio only', 'trailer', 'teaser',
  'full album', 'dj remix', 'remix by', 'slowed', 'reverb', 'bass boosted',
  'mixtape', 'megamix', 'hour loop', 'lumivox', 'best of', 'compilation',
  'party mashup', 'love mashup', 'romantic mashup', 'sad mashup', 'instrumental',
  'karaoke version', 'backing track', 'ringtone', 'status video'
];

const NON_HINDI_REGIONAL_KEYWORDS = [
  'tamil', 'telugu', 'malayalam', 'kannada', 'bhojpuri', 'haryanvi', 'bengali',
  'marathi', 'gujarati', 'punjabi', 'odia', 'assamese', 'rajasthani'
];

const LEGACY_YEAR_KEYWORDS = [
  '2024', '2023', '2022', '2021', '2020', '2019', '2018', '2017', '2016', '2015',
  '2014', '2013', '2012', '2011', '2010', '2000s', '90s', '80s', '70s', 'old songs',
  'retro', 'evergreen', 'classic', 'purane gaane', 'lofi remake', 'unplugged remake'
];

const KNOWN_OLD_HINDI_HITS = [
  'kesariya', 'tum hi ho', 'channa mereya', 'kal ho naa ho', 'zaalima', 'raabta',
  'gerua', 'ae dil hai mushkil', 'dil diyan gallan', 'tera ban jaunga', 'shayad',
  'kabira', 'ilahi', 'agar tum saath ho', 'phir le aya dil', 'samjhawan',
  'hamari adhuri kahani', 'khairiyat', 'tujhe kitna chahne lage', 'apna bana le'
];

const KNOWN_OLD_ENGLISH_HITS = [
  'shape of you', 'blinding lights', 'starboy', 'infinity', 'nothin\' on you',
  'someone you loved', 'dance monkey', 'stay with me', 'bad guy', 'believer',
  'thunder', 'counting stars', 'demons', 'closer', 'faded', 'cheap thrills',
  'perfect', 'thinking out loud', 'senorita', 'havana', 'love me like you do'
];

function cleanTrackTitle(rawTitle: string): string {
  return rawTitle
    .replace(/[\(\[\{]?(official\s*(music\s*)?(video|audio|lyric\s*video|track|remix)?)[\)\]\}]?/gi, '')
    .replace(/[\(\[\{]?(full\s*(song|video|audio))[\)\]\}]?/gi, '')
    .replace(/[\(\[\{]?(4k|hd|1080p|uhd)[\)\]\}]?/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function parseDurationToSeconds(dur: any): number | undefined {
  if (typeof dur === 'number') return dur;
  if (typeof dur === 'string') {
    const parts = dur.trim().split(':').map(Number);
    if (parts.length === 2 && !isNaN(parts[0]) && !isNaN(parts[1])) {
      return parts[0] * 60 + parts[1];
    }
    if (parts.length === 3 && !isNaN(parts[0]) && !isNaN(parts[1]) && !isNaN(parts[2])) {
      return parts[0] * 3600 + parts[1] * 60 + parts[2];
    }
    const num = Number(dur);
    if (!isNaN(num)) return num;
  }
  return undefined;
}

/**
 * PART 1: Real-time Trending Charts via Official Apple Music RSS API
 * Endpoint: https://rss.applemarketingtools.com/api/v2/${countryCode}/music/most-played/50/songs.json
 * India: 'in', Global: 'us'
 * Returns top 25 chart entries with clean metadata and 600x600 artwork.
 */
export async function fetchTrendingCharts(
  region: 'india' | 'global' = 'india',
  forceRefresh = false
): Promise<TrackMetadata[]> {
  const cached = chartCache[region];
  const now = Date.now();
  if (!forceRefresh && cached && cached.data.length > 0 && now - cached.timestamp < CHART_CACHE_TTL) {
    return cached.data;
  }

  const countryCode = region === 'india' ? 'in' : 'us';
  const endpoint = `https://rss.applemarketingtools.com/api/v2/${countryCode}/music/most-played/50/songs.json`;

  try {
    const res = await fetch(endpoint, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'application/json'
      }
    });

    if (!res.ok) {
      throw new Error(`Apple Music RSS returned HTTP ${res.status}`);
    }

    const data = await res.json();
    const items: any[] = data.feed?.results || [];
    const collected: TrackMetadata[] = [];
    const seenIds = new Set<string>();

    for (const item of items) {
      if (!item || !item.id || !item.name) continue;
      if (seenIds.has(item.id)) continue;

      const title = cleanTrackTitle(item.name);
      const artist = item.artistName || 'Unknown Artist';
      const text = `${title} ${artist}`.toLowerCase();

      if (UNIVERSAL_EXCLUDED_KEYWORDS.some(kw => text.includes(kw))) continue;

      // For India: filter non-Hindi regional tracks unless they are Hindi releases
      if (region === 'india') {
        const isRegionalGenre = Array.isArray(item.genres) && item.genres.some((g: any) => {
          const gName = (g?.name || '').toLowerCase();
          return NON_HINDI_REGIONAL_KEYWORDS.some(k => gName.includes(k)) && !gName.includes('bollywood') && !gName.includes('hindi');
        });

        const hasHindiTag = text.includes('(hindi)') || text.includes('[hindi]');
        const hasRegionalText = !hasHindiTag && NON_HINDI_REGIONAL_KEYWORDS.some(k => text.includes(k));

        if (isRegionalGenre || hasRegionalText) {
          continue;
        }
      }

      seenIds.add(item.id);
      const artwork = item.artworkUrl100
        ? item.artworkUrl100.replace('100x100bb.jpg', '600x600bb.jpg')
        : 'https://images.unsplash.com/photo-1511671782779-c97d3d27a1d4?w=600&auto=format&fit=crop&q=80';

      collected.push({
        id: `chart_${region}_${item.id}`,
        title,
        artist,
        artwork,
        duration: 210,
        releaseDate: item.releaseDate,
        query: `${item.name} ${item.artistName}`,
      });

      if (collected.length >= 25) break;
    }

    if (collected.length > 0) {
      registerTrackListMetadata(collected);
      chartCache[region] = {
        data: collected,
        timestamp: now,
      };
      return collected;
    }
  } catch (err) {
    console.warn(`[musicApi] Apple Music RSS failed for ${region}:`, err);
  }

  // If cache exists, use stale cache
  if (cached && cached.data.length > 0) {
    return cached.data;
  }

  return [];
}

/**
 * PART 2: Real-time New Releases (Strict Last 90 Days) via Official Apple Music APIs
 * Strict 90-day cutoff: Date.now() - (90 * 24 * 60 * 60 * 1000)
 * Sorted descending (newest first).
 * Language pure: Hindi (Bollywood & Hindi indie) and English (International pop/hits).
 */
export async function fetchNewReleases(
  language: 'hindi' | 'english' = 'hindi',
  forceRefresh = false
): Promise<TrackMetadata[]> {
  const cached = newReleasesCache[language];
  const now = Date.now();
  if (!forceRefresh && cached && cached.data.length > 0 && now - cached.timestamp < NEW_RELEASES_CACHE_TTL) {
    return cached.data;
  }

  const ninetyDaysAgo = Date.now() - (90 * 24 * 60 * 60 * 1000);
  const collectedTracks: TrackMetadata[] = [];
  const seenIds = new Set<string>();

  // 1. Ingest freshly released tracks from Apple Music RSS Feed
  const rssCountry = language === 'hindi' ? 'in' : 'us';
  try {
    const rssRes = await fetch(`https://rss.applemarketingtools.com/api/v2/${rssCountry}/music/most-played/50/songs.json`, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'application/json'
      }
    });
    if (rssRes.ok) {
      const rssData = await rssRes.json();
      for (const item of (rssData.feed?.results || [])) {
        if (!item || !item.id || !item.releaseDate) continue;
        const relTime = new Date(item.releaseDate).getTime();
        if (isNaN(relTime) || relTime < ninetyDaysAgo) continue;

        const title = cleanTrackTitle(item.name);
        const artist = item.artistName || 'Unknown Artist';
        const text = `${title} ${artist}`.toLowerCase();

        if (UNIVERSAL_EXCLUDED_KEYWORDS.some(kw => text.includes(kw))) continue;

        if (language === 'hindi') {
          const isRegionalGenre = Array.isArray(item.genres) && item.genres.some((g: any) => {
            const gName = (g?.name || '').toLowerCase();
            return NON_HINDI_REGIONAL_KEYWORDS.some(k => gName.includes(k)) && !gName.includes('bollywood') && !gName.includes('hindi');
          });
          const hasHindiTag = text.includes('(hindi)') || text.includes('[hindi]');
          const hasRegionalText = !hasHindiTag && NON_HINDI_REGIONAL_KEYWORDS.some(k => text.includes(k));
          if (isRegionalGenre || hasRegionalText) continue;
        }

        const trackKey = `${title.toLowerCase()}_${artist.toLowerCase()}`;
        if (seenIds.has(String(item.id)) || seenIds.has(trackKey)) continue;
        seenIds.add(String(item.id));
        seenIds.add(trackKey);

        const artwork = item.artworkUrl100
          ? item.artworkUrl100.replace('100x100bb.jpg', '600x600bb.jpg')
          : 'https://images.unsplash.com/photo-1511671782779-c97d3d27a1d4?w=600&auto=format&fit=crop&q=80';

        collectedTracks.push({
          id: `new_release_${language}_${item.id}`,
          title,
          artist,
          artwork,
          duration: 210,
          releaseDate: item.releaseDate,
          query: `${item.name} ${item.artistName}`,
        });
      }
    }
  } catch (err) {
    console.warn(`[musicApi] RSS new release pass for ${language} failed:`, err);
  }

  // 2. Query Apple iTunes Search API endpoints
  const itunesEndpoints = language === 'hindi'
    ? [
        'https://itunes.apple.com/search?term=bollywood+hindi+2026&country=in&media=music&entity=song&limit=100',
        'https://itunes.apple.com/search?term=hindi+latest+2026&country=in&media=music&entity=song&limit=100',
        'https://itunes.apple.com/search?term=arijit+singh&country=in&media=music&entity=song&limit=50',
        'https://itunes.apple.com/search?term=pritam&country=in&media=music&entity=song&limit=50',
        'https://itunes.apple.com/search?term=vishal+mishra&country=in&media=music&entity=song&limit=50',
        'https://itunes.apple.com/search?term=sachin-jigar&country=in&media=music&entity=song&limit=50',
        'https://itunes.apple.com/search?term=tanishk+bagchi&country=in&media=music&entity=song&limit=50',
        'https://itunes.apple.com/search?term=shashwat+sachdev&country=in&media=music&entity=song&limit=50'
      ]
    : [
        'https://itunes.apple.com/search?term=pop+hits+2026&country=us&media=music&entity=song&limit=100',
        'https://itunes.apple.com/search?term=new+music+friday&country=us&media=music&entity=song&limit=100',
        'https://itunes.apple.com/search?term=sabrina+carpenter&country=us&media=music&entity=song&limit=50',
        'https://itunes.apple.com/search?term=billie+eilish&country=us&media=music&entity=song&limit=50',
        'https://itunes.apple.com/search?term=lady+gaga&country=us&media=music&entity=song&limit=50',
        'https://itunes.apple.com/search?term=the+weeknd&country=us&media=music&entity=song&limit=50',
        'https://itunes.apple.com/search?term=charli+xcx&country=us&media=music&entity=song&limit=50',
        'https://itunes.apple.com/search?term=chappell+roan&country=us&media=music&entity=song&limit=50'
      ];

  for (const url of itunesEndpoints) {
    if (collectedTracks.length >= 40) break;
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          'Accept': 'application/json'
        }
      });
      if (!res.ok) continue;
      const data = await res.json();
      const results: any[] = data.results || [];

      for (const item of results) {
        if (!item || !item.trackId || !item.trackName || !item.releaseDate) continue;
        const relTime = new Date(item.releaseDate).getTime();
        // STRICT 90-DAY RULE
        if (isNaN(relTime) || relTime < ninetyDaysAgo) continue;

        const title = cleanTrackTitle(item.trackName);
        const artist = item.artistName || 'Unknown Artist';
        const text = `${title} ${artist}`.toLowerCase();

        if (UNIVERSAL_EXCLUDED_KEYWORDS.some(kw => text.includes(kw))) continue;

        if (language === 'hindi') {
          const hasHindiTag = text.includes('(hindi)') || text.includes('[hindi]');
          const isRegional = !hasHindiTag && NON_HINDI_REGIONAL_KEYWORDS.some(k => text.includes(k));
          if (isRegional) continue;
        }

        const trackKey = `${title.toLowerCase()}_${artist.toLowerCase()}`;
        if (seenIds.has(String(item.trackId)) || seenIds.has(trackKey)) continue;
        seenIds.add(String(item.trackId));
        seenIds.add(trackKey);

        const artwork = item.artworkUrl100
          ? item.artworkUrl100.replace('100x100bb.jpg', '600x600bb.jpg')
          : 'https://images.unsplash.com/photo-1511671782779-c97d3d27a1d4?w=600&auto=format&fit=crop&q=80';

        const durSec = item.trackTimeMillis ? Math.round(item.trackTimeMillis / 1000) : 210;

        collectedTracks.push({
          id: `new_release_${language}_${item.trackId}`,
          title,
          artist,
          artwork,
          duration: durSec,
          releaseDate: item.releaseDate,
          query: `${item.trackName} ${item.artistName}`,
        });
      }
    } catch (err) {
      console.warn(`[musicApi] iTunes query failed for ${url}:`, err);
    }
  }

  // Sort strictly descending: newest release date first
  collectedTracks.sort((a, b) => {
    const timeA = a.releaseDate ? new Date(a.releaseDate).getTime() : 0;
    const timeB = b.releaseDate ? new Date(b.releaseDate).getTime() : 0;
    return timeB - timeA;
  });

  const finalTracks = collectedTracks.slice(0, 25);
  if (finalTracks.length > 0) {
    registerTrackListMetadata(finalTracks);
    newReleasesCache[language] = {
      data: finalTracks,
      timestamp: now,
    };
  }

  return finalTracks.length > 0 ? finalTracks : (cached?.data || []);
}

/**
 * PART 3: Seamless on-the-fly audio stream resolution for Apple Music tracks.
 * Resolves apple chart/new release tracks to playable YouTube audio streams via search.
 */
export async function resolveTrackForPlayback(track: TrackMetadata): Promise<TrackMetadata> {
  if (!track) return track;
  registerTrackMetadata(track);
  if (track.id && (track.id.startsWith('chart_') || track.id.startsWith('new_release_'))) {
    const cachedResolved = resolvedVirtualTrackCache.get(track.id);
    if (cachedResolved && cachedResolved.expiresAt > Date.now()) {
      return cachedResolved.track;
    }

    const searchQuery = track.query || `${track.title} ${track.artist}`;
    try {
      const searchResults = await searchTracks(searchQuery);
      if (searchResults && searchResults.length > 0) {
        const topResult = searchResults[0];
        const genuineId = (topResult.id || '').replace(/^yt_/i, '').trim();
        const resolved: TrackMetadata = {
          ...track,
          id: genuineId,
          url: topResult.url && topResult.url.startsWith('http') ? topResult.url : '',
          duration: topResult.duration || track.duration,
          streamUrl: (topResult as any).streamUrl,
        };
        registerTrackMetadata(resolved);
        resolvedVirtualTrackCache.set(track.id, {
          track: resolved,
          expiresAt: Date.now() + STREAM_CACHE_TTL_MS,
        });
        return resolved;
      }
    } catch (err) {
      console.warn('[musicApi] resolveTrackForPlayback search error:', err);
    }
  }
  return track;
}

interface MoodPlaylistDefinition {
  title: string;
  description: string;
  query: string;
  coverImage: string;
}

const MOOD_PLAYLIST_DEFINITIONS: Record<string, MoodPlaylistDefinition[]> = {
  chill: [
    {
      title: 'Bollywood Acoustic Chill',
      description: 'Mellow acoustic guitar & soothing Bollywood unplugged hits',
      query: 'Bollywood Acoustic Chill unplugged songs',
      coverImage: 'https://images.unsplash.com/photo-1510915361894-db8b60106cb1?w=500&auto=format&fit=crop&q=80',
    },
    {
      title: 'Indie India Sukoon Hits',
      description: 'Soulful indie acoustic tracks from India’s best singer-songwriters',
      query: 'Indie India Sukoon Hits songs',
      coverImage: 'https://images.unsplash.com/photo-1465847899084-d164df4dedc6?w=500&auto=format&fit=crop&q=80',
    },
    {
      title: 'Hindi Lofi Chill Mix',
      description: 'Calm lo-fi beats blended with timeless Hindi melodies',
      query: 'Hindi Lofi Chill Mix songs',
      coverImage: 'https://images.unsplash.com/photo-1518609878373-06d740f60d8b?w=500&auto=format&fit=crop&q=80',
    },
    {
      title: 'Coke Studio Unplugged Melodies',
      description: 'Raw unplugged live recordings and studio sessions',
      query: 'Coke Studio Unplugged Melodies songs',
      coverImage: 'https://images.unsplash.com/photo-1511671782779-c97d3d27a1d4?w=500&auto=format&fit=crop&q=80',
    },
  ],
  romance: [
    {
      title: 'Bollywood Romantic Essentials',
      description: 'Heart-melting love songs that defined romance in Bollywood',
      query: 'Bollywood Romantic Essentials love songs',
      coverImage: 'https://images.unsplash.com/photo-1516450360452-9312f5e86fc7?w=500&auto=format&fit=crop&q=80',
    },
    {
      title: 'Heartfelt Hindi Love Songs',
      description: 'Contemporary romantic ballads and soulful melodies',
      query: 'Heartfelt Hindi Love Songs latest',
      coverImage: 'https://images.unsplash.com/photo-1518895949257-7621c3c786d7?w=500&auto=format&fit=crop&q=80',
    },
    {
      title: 'Indie Romance Anuv & Prateek',
      description: 'Gentle acoustic love serenades and modern indie ballads',
      query: 'Indie Romance Anuv Prateek songs',
      coverImage: 'https://images.unsplash.com/photo-1514525253161-7a46d19cd819?w=500&auto=format&fit=crop&q=80',
    },
    {
      title: 'Soulful Bollywood Duets',
      description: 'Harmonious classic and modern Bollywood vocal duets',
      query: 'Soulful Bollywood Duets romantic hits',
      coverImage: 'https://images.unsplash.com/photo-1508700115892-45ecd05ae2ad?w=500&auto=format&fit=crop&q=80',
    },
  ],
  energy: [
    {
      title: 'Punjabi Gym Workout Hits',
      description: 'High-octane Punjabi beats designed to push your limits',
      query: 'Punjabi Gym Workout Hits songs',
      coverImage: 'https://images.unsplash.com/photo-1534438327276-14e5300c3a48?w=500&auto=format&fit=crop&q=80',
    },
    {
      title: 'Bollywood High Voltage Dance',
      description: 'High tempo, pulse-pounding Bollywood dance tracks',
      query: 'Bollywood High Voltage Dance songs',
      coverImage: 'https://images.unsplash.com/photo-1492684223066-81342ee5ff30?w=500&auto=format&fit=crop&q=80',
    },
    {
      title: 'Desi Hip Hop Workout Beats',
      description: 'Hard-hitting Indian hip-hop and rap pump-up anthems',
      query: 'Desi Hip Hop Workout Beats songs',
      coverImage: 'https://images.unsplash.com/photo-1508700115892-45ecd05ae2ad?w=500&auto=format&fit=crop&q=80',
    },
    {
      title: 'Bhangra Energy Gym',
      description: 'Relentless dhol grooves and explosive bhangra rhythms',
      query: 'Bhangra Energy Gym workout songs',
      coverImage: 'https://images.unsplash.com/photo-1470225620780-dba8ba36b745?w=500&auto=format&fit=crop&q=80',
    },
  ],
  heartbreak: [
    {
      title: 'Soulful Sad Hindi Songs',
      description: 'Deep emotional melodies for contemplative solitude',
      query: 'Soulful Sad Hindi Songs emotional',
      coverImage: 'https://images.unsplash.com/photo-1518609878373-06d740f60d8b?w=500&auto=format&fit=crop&q=80',
    },
    {
      title: 'Arijit Singh Heartbreak Essentials',
      description: 'The defining voice of soulful and poignant Bollywood ballads',
      query: 'Arijit Singh Heartbreak Essentials songs',
      coverImage: 'https://images.unsplash.com/photo-1511671782779-c97d3d27a1d4?w=500&auto=format&fit=crop&q=80',
    },
    {
      title: 'Slowed Broken Heart Melodies',
      description: 'Slowed and reverb sorrowful tunes for late night healing',
      query: 'Slowed Broken Heart Melodies hindi',
      coverImage: 'https://images.unsplash.com/photo-1509198397868-475647b2a1e5?w=500&auto=format&fit=crop&q=80',
    },
    {
      title: 'Dard Bhare Geet',
      description: 'Timeless grief and nostalgia from the golden ages of Hindi music',
      query: 'Dard Bhare Geet hindi songs',
      coverImage: 'https://images.unsplash.com/photo-1445985543470-41f30c08f107?w=500&auto=format&fit=crop&q=80',
    },
  ],
  desi_indie: [
    {
      title: 'Best of Indian Indie Pop',
      description: 'The fresh, vibrant sounds shaping independent Indian music',
      query: 'Best of Indian Indie Pop songs',
      coverImage: 'https://images.unsplash.com/photo-1465847899084-d164df4dedc6?w=500&auto=format&fit=crop&q=80',
    },
    {
      title: 'Pakistani Indie & Pop Hits',
      description: 'Enchanting compositions and breakthrough tracks across the border',
      query: 'Pakistani Indie Pop Hits songs',
      coverImage: 'https://images.unsplash.com/photo-1514525253161-7a46d19cd819?w=500&auto=format&fit=crop&q=80',
    },
    {
      title: 'Desi Singer-Songwriters',
      description: 'Intimate storytelling and acoustic guitar from indie artists',
      query: 'Desi Singer Songwriters indie hindi songs',
      coverImage: 'https://images.unsplash.com/photo-1510915361894-db8b60106cb1?w=500&auto=format&fit=crop&q=80',
    },
    {
      title: 'Underground Indie India',
      description: 'Hidden gems and experimental indie sounds of the subcontinent',
      query: 'Underground Indie India songs',
      coverImage: 'https://images.unsplash.com/photo-1470225620780-dba8ba36b745?w=500&auto=format&fit=crop&q=80',
    },
  ],
  nostalgia: [
    {
      title: '90s Golden Era Bollywood',
      description: 'Nostalgic chartbusters from the golden 1990s decade',
      query: '90s Golden Era Bollywood hits',
      coverImage: 'https://images.unsplash.com/photo-1485579149621-3123dd979885?w=500&auto=format&fit=crop&q=80',
    },
    {
      title: '2000s Nostalgia Hindi Hits',
      description: 'The iconic childhood soundtracks and college anthems of the 2000s',
      query: '2000s Nostalgia Hindi Hits songs',
      coverImage: 'https://images.unsplash.com/photo-1511671782779-c97d3d27a1d4?w=500&auto=format&fit=crop&q=80',
    },
    {
      title: 'KK & Emraan Hashmi Era',
      description: 'The legendary combination that ruled every heart with passion',
      query: 'KK Emraan Hashmi era songs hits',
      coverImage: 'https://images.unsplash.com/photo-1508700115892-45ecd05ae2ad?w=500&auto=format&fit=crop&q=80',
    },
    {
      title: 'Evergreen Kishore & Rafi',
      description: 'Immortal classics by the greatest musical legends of all time',
      query: 'Evergreen Kishore Rafi songs classic',
      coverImage: 'https://images.unsplash.com/photo-1445985543470-41f30c08f107?w=500&auto=format&fit=crop&q=80',
    },
  ],
  late_night: [
    {
      title: 'Late Night Drive Hindi',
      description: 'Atmospheric moody music for quiet midnight journeys',
      query: 'Late Night Drive Hindi songs',
      coverImage: 'https://images.unsplash.com/photo-1509198397868-475647b2a1e5?w=500&auto=format&fit=crop&q=80',
    },
    {
      title: 'Midnight Desi Hip Hop & RnB',
      description: 'Smooth, nocturnal cadence and urban desi vibrations',
      query: 'Midnight Desi Hip Hop RnB songs',
      coverImage: 'https://images.unsplash.com/photo-1516450360452-9312f5e86fc7?w=500&auto=format&fit=crop&q=80',
    },
    {
      title: 'Slowed & Reverb Hindi Midnight',
      description: 'Immersive echoing vocals and hazy atmospheric reverbs',
      query: 'Slowed Reverb Hindi Midnight songs',
      coverImage: 'https://images.unsplash.com/photo-1518609878373-06d740f60d8b?w=500&auto=format&fit=crop&q=80',
    },
    {
      title: 'Quiet Night Sukoon',
      description: 'Peaceful acoustic serenades to wind down your day',
      query: 'Quiet Night Sukoon peaceful songs',
      coverImage: 'https://images.unsplash.com/photo-1510915361894-db8b60106cb1?w=500&auto=format&fit=crop&q=80',
    },
  ],
  party: [
    {
      title: 'Bollywood Club & Wedding Dance',
      description: 'The definitive desi wedding & party dancefloor anthems',
      query: 'Bollywood Club Wedding Dance songs',
      coverImage: 'https://images.unsplash.com/photo-1492684223066-81342ee5ff30?w=500&auto=format&fit=crop&q=80',
    },
    {
      title: 'All Time Punjabi Party Hits',
      description: 'Bhangra bangers and high-energy Punjabi club smashes',
      query: 'All Time Punjabi Party Hits songs',
      coverImage: 'https://images.unsplash.com/photo-1470225620780-dba8ba36b745?w=500&auto=format&fit=crop&q=80',
    },
    {
      title: 'Desi Dancefloor Bangers',
      description: 'Electrifying beats crafted for non-stop celebrations',
      query: 'Desi Dancefloor Bangers songs',
      coverImage: 'https://images.unsplash.com/photo-1514525253161-7a46d19cd819?w=500&auto=format&fit=crop&q=80',
    },
    {
      title: 'High Bass Bollywood Party',
      description: 'Bass-heavy club remixes and high energy party starters',
      query: 'High Bass Bollywood Party songs',
      coverImage: 'https://images.unsplash.com/photo-1508700115892-45ecd05ae2ad?w=500&auto=format&fit=crop&q=80',
    },
  ],
  focus: [
    {
      title: 'Indian Classical Sitar & Flute Instrumental',
      description: 'Meditative rāgas, sitar strings, and bamboo flute resonance',
      query: 'Indian Classical Sitar Flute Instrumental meditation',
      coverImage: 'https://images.unsplash.com/photo-1511671782779-c97d3d27a1d4?w=500&auto=format&fit=crop&q=80',
    },
    {
      title: 'Hindi Acoustic Instrumental Study',
      description: 'Gentle guitar and piano arrangements of beloved melodies',
      query: 'Hindi Acoustic Instrumental Study music',
      coverImage: 'https://images.unsplash.com/photo-1510915361894-db8b60106cb1?w=500&auto=format&fit=crop&q=80',
    },
    {
      title: 'Lofi Hindi Study Beats',
      description: 'Lo-fi chill beats with subtle Hindi vocal chops to stay in flow',
      query: 'Lofi Hindi Study Beats songs',
      coverImage: 'https://images.unsplash.com/photo-1518609878373-06d740f60d8b?w=500&auto=format&fit=crop&q=80',
    },
    {
      title: 'Deep Focus Soundscapes',
      description: 'Ambient drone, peaceful textures, and uninterrupted clarity',
      query: 'Deep Focus Soundscapes ambient instrumental',
      coverImage: 'https://images.unsplash.com/photo-1465847899084-d164df4dedc6?w=500&auto=format&fit=crop&q=80',
    },
  ],
  sufi: [
    {
      title: 'Coke Studio Sufi Classics',
      description: 'Transcendent spiritual journeys and legendary studio renditions',
      query: 'Coke Studio Sufi Classics songs',
      coverImage: 'https://images.unsplash.com/photo-1470225620780-dba8ba36b745?w=500&auto=format&fit=crop&q=80',
    },
    {
      title: 'Nusrat & Rahat Fateh Ali Khan Essentials',
      description: 'Masterworks of ecstasy and qawwali devotion',
      query: 'Nusrat Rahat Fateh Ali Khan Essentials qawwali',
      coverImage: 'https://images.unsplash.com/photo-1508700115892-45ecd05ae2ad?w=500&auto=format&fit=crop&q=80',
    },
    {
      title: 'Soulful Qawwali & Sufi Rock',
      description: 'Fusion of driving rock guitars with eternal mystic poetry',
      query: 'Soulful Qawwali Sufi Rock songs',
      coverImage: 'https://images.unsplash.com/photo-1516450360452-9312f5e86fc7?w=500&auto=format&fit=crop&q=80',
    },
    {
      title: 'Spiritual Sukoon Melodies',
      description: 'Inner peace through divine harmonies and acoustic devotion',
      query: 'Spiritual Sukoon Melodies sufi songs',
      coverImage: 'https://images.unsplash.com/photo-1518895949257-7621c3c786d7?w=500&auto=format&fit=crop&q=80',
    },
  ],
  global: [
    {
      title: "Today's Top Global Hits",
      description: 'The biggest songs around the globe right now',
      query: "Today's Top Global Hits songs",
      coverImage: 'https://images.unsplash.com/photo-1514525253161-7a46d19cd819?w=500&auto=format&fit=crop&q=80',
    },
    {
      title: 'Billboard Hot 100 English',
      description: 'Chart-dominating western pop, hip-hop, and hits',
      query: 'Billboard Hot 100 English songs',
      coverImage: 'https://images.unsplash.com/photo-1492684223066-81342ee5ff30?w=500&auto=format&fit=crop&q=80',
    },
    {
      title: 'Viral Pop & RnB Essentials',
      description: 'Trending anthems making waves worldwide',
      query: 'Viral Pop RnB Essentials songs',
      coverImage: 'https://images.unsplash.com/photo-1516450360452-9312f5e86fc7?w=500&auto=format&fit=crop&q=80',
    },
    {
      title: 'Global Acoustic Hits',
      description: 'Stripped back global melodies and acoustic interpretations',
      query: 'Global Acoustic Hits unplugged pop',
      coverImage: 'https://images.unsplash.com/photo-1510915361894-db8b60106cb1?w=500&auto=format&fit=crop&q=80',
    },
  ],
  acoustic: [
    {
      title: 'MTV Unplugged India',
      description: 'Iconic raw live acoustic performances from India’s greatest',
      query: 'MTV Unplugged India songs live',
      coverImage: 'https://images.unsplash.com/photo-1511671782779-c97d3d27a1d4?w=500&auto=format&fit=crop&q=80',
    },
    {
      title: 'Raw Acoustic Bollywood Covers',
      description: 'Intimate guitar & vocal interpretations of timeless tracks',
      query: 'Raw Acoustic Bollywood Covers songs',
      coverImage: 'https://images.unsplash.com/photo-1510915361894-db8b60106cb1?w=500&auto=format&fit=crop&q=80',
    },
    {
      title: 'Stripped Studio Sessions',
      description: 'Intimate studio microphone takes with pure acoustic warmth',
      query: 'Stripped Studio Sessions acoustic hindi',
      coverImage: 'https://images.unsplash.com/photo-1465847899084-d164df4dedc6?w=500&auto=format&fit=crop&q=80',
    },
    {
      title: 'Guitar & Piano Acoustic Hindi',
      description: 'Delicate piano keys and fingerstyle acoustic guitar arrangements',
      query: 'Guitar Piano Acoustic Hindi songs',
      coverImage: 'https://images.unsplash.com/photo-1518609878373-06d740f60d8b?w=500&auto=format&fit=crop&q=80',
    },
  ],
};

const moodPlaylistCache: Record<string, Playlist[]> = {};

/**
 * Strategy E: 12-Mood Curated Playlists with YouTube Music mapping.
 * Pre-fetches, sanitizes, and caches 4 rich curated playlists per mood.
 */
export async function fetchMoodPlaylists(
  moodId: string,
  forceRefresh = false
): Promise<Playlist[]> {
  const normalizedMood = (moodId || 'chill').toLowerCase().trim();
  const defs = MOOD_PLAYLIST_DEFINITIONS[normalizedMood] || MOOD_PLAYLIST_DEFINITIONS.chill;

  if (!forceRefresh && moodPlaylistCache[normalizedMood]?.length) {
    return moodPlaylistCache[normalizedMood];
  }

  try {
    const playlists: Playlist[] = await Promise.all(
      defs.map(async (def, idx) => {
        let rawTracks = await searchTracks(def.query);
        if (!Array.isArray(rawTracks) || rawTracks.length === 0) {
          rawTracks = await searchTracks(def.title);
        }

        const seenIds = new Set<string>();
        const cleanedTracks: TrackMetadata[] = [];

        for (const t of rawTracks || []) {
          if (!t || !t.id) continue;
          const cleanId = String(t.id).replace(/^yt_/i, '').trim();
          if (!cleanId || seenIds.has(cleanId)) continue;
          seenIds.add(cleanId);

          const title = (t.title || 'Unknown Title')
            .replace(/[\(\[\{]?(official\s*(music\s*)?(video|audio|lyric\s*video|track|remix)?)[\)\]\}]?/gi, '')
            .trim();
          const artist = (t.artist || 'Artist').trim();

          let artwork = t.artwork || (t as any)?.artworkUrl || (t as any)?.thumbnail;
          if (artwork && typeof artwork === 'string') {
            if (artwork.includes('w120-h120') || artwork.includes('w60-h60')) {
              artwork = artwork.replace(/w\d+-h\d+/, 'w500-h500');
            }
          } else {
            artwork = `https://i.ytimg.com/vi/${cleanId}/hqdefault.jpg`;
          }

          cleanedTracks.push({
            id: cleanId,
            url: t.url && t.url.startsWith('http') ? t.url : '',
            title: title || t.title,
            artist: artist || 'Artist',
            artwork,
            duration: t.duration,
          });

          if (cleanedTracks.length >= 25) break;
        }

        const coverImage =
          cleanedTracks[0]?.artwork && !cleanedTracks[0].artwork.includes('placeholder')
            ? cleanedTracks[0].artwork
            : def.coverImage;

        registerTrackListMetadata(cleanedTracks);
        const playlist: Playlist = {
          id: `curated_${normalizedMood}_${idx + 1}`,
          shareCode: `MOOD-${normalizedMood.toUpperCase().slice(0, 4)}-${idx + 1}`,
          name: def.title,
          description: def.description,
          createdAt: Date.now(),
          coverImage,
          tracks: cleanedTracks.length > 0 ? cleanedTracks : FALLBACK_RESULTS,
          isImported: true,
        };

        return playlist;
      })
    );

    if (playlists.length > 0) {
      moodPlaylistCache[normalizedMood] = playlists;
      return playlists;
    }
  } catch (err) {
    console.error(`[musicApi] Error fetching mood playlists for ${normalizedMood}:`, err);
  }

  if (moodPlaylistCache[normalizedMood]?.length) {
    return moodPlaylistCache[normalizedMood];
  }

  return defs.map((def, idx) => ({
    id: `curated_${normalizedMood}_${idx + 1}`,
    shareCode: `MOOD-${normalizedMood.toUpperCase().slice(0, 4)}-${idx + 1}`,
    name: def.title,
    description: def.description,
    createdAt: Date.now(),
    coverImage: def.coverImage,
    tracks: FALLBACK_RESULTS,
    isImported: true,
  }));
}




