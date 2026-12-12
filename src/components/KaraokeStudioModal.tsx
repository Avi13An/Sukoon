import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import {
  View,
  Text,
  StyleSheet,
  Modal,
  TouchableOpacity,
  FlatList,
  ScrollView,
  ActivityIndicator,
  Alert,
  Image,
  PanResponder,
} from 'react-native';
import { SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import TrackPlayer, { useIsPlaying, useProgress } from '@rntp/player';
import { createAudioPlayer } from 'expo-audio';
import { TrackMetadata, StudioRecording } from '../utils/storage';
import { getLyricsWithSource, ParsedLyrics, LyricLine } from '../services/lyricsService';
import {
  startRecording,
  pauseRecording,
  resumeRecording,
  finishVocalTake,
  saveRecording,
  discardRecording,
  shareRecording,
} from '../services/recordingService';
import { showToast } from './ToastNotification';

interface Props {
  visible: boolean;
  onClose: () => void;
  track: TrackMetadata | null;
  currentPosition: number;
  duration?: number;
  onSeek?: (seconds: number) => void | Promise<void>;
}

type StudioState = 'idle' | 'recording' | 'paused' | 'stopped' | 'saved';

const LINE_HEIGHT = 76;

function KaraokeStudioContent({
  visible,
  onClose,
  track,
  currentPosition,
  duration,
  onSeek,
}: Props) {
  const insets = useSafeAreaInsets();
  const isPlaying = useIsPlaying();
  const liveProgress = useProgress(200);

  const [lyricsData, setLyricsData] = useState<ParsedLyrics | null>(null);
  const [containerHeight, setContainerHeight] = useState(260);
  const verticalPadding = Math.max(12, (containerHeight - LINE_HEIGHT) / 2);
  const [isLoadingLyrics, setIsLoadingLyrics] = useState(false);
  const [studioState, setStudioState] = useState<StudioState>('idle');
  const [elapsedSeconds, setElapsedSeconds] = useState<number>(0);
  const [vocalTake, setVocalTake] = useState<{ localUri: string; durationSeconds: number } | null>(null);
  const [lastSavedRecording, setLastSavedRecording] = useState<StudioRecording | null>(null);
  const [isPreviewPlaying, setIsPreviewPlaying] = useState<boolean>(false);

  // Interactive Backing-Track Scrubber State
  const [isScrubbing, setIsScrubbing] = useState(false);
  const [scrubPosition, setScrubPosition] = useState(0);
  const [optimisticSeekPos, setOptimisticSeekPos] = useState<number | null>(null);

  const flatListRef = useRef<FlatList<LyricLine>>(null);
  const timerIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const previewPlayerRef = useRef<any>(null);
  const optimisticTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const studioStateRef = useRef<StudioState>(studioState);
  studioStateRef.current = studioState;

  const sliderWidthRef = useRef<number>(1);
  const grantXRef = useRef<number>(0);
  const scrubPosRef = useRef<number>(0);

  const safeDuration = Math.max(
    duration && duration > 0 ? duration : 0,
    liveProgress.duration > 0 ? liveProgress.duration : 0,
    typeof track?.duration === 'number' && track.duration > 0 ? track.duration : 0,
    1
  );
  const rawTrackPos = currentPosition > 0 ? currentPosition : liveProgress.position;
  const clampedTrackPos = Math.max(0, Math.min(safeDuration, rawTrackPos || 0));

  const effectivePosition = isScrubbing
    ? scrubPosition
    : optimisticSeekPos !== null
      ? optimisticSeekPos
      : clampedTrackPos;

  const progressPercent = safeDuration > 0
    ? Math.max(0, Math.min(100, (effectivePosition / safeDuration) * 100))
    : 0;

  const safeDurationRef = useRef(safeDuration);
  safeDurationRef.current = safeDuration;
  const onSeekRef = useRef(onSeek);
  onSeekRef.current = onSeek;

  const clearOptimisticHold = () => {
    if (optimisticTimerRef.current) {
      clearTimeout(optimisticTimerRef.current);
      optimisticTimerRef.current = null;
    }
  };

  const performSeek = useCallback(async (targetSeconds: number) => {
    const dur = safeDurationRef.current;
    const clamped = Math.max(0, Math.min(dur, targetSeconds));
    clearOptimisticHold();
    scrubPosRef.current = clamped;
    setScrubPosition(clamped);
    setOptimisticSeekPos(clamped);

    try {
      if (onSeekRef.current) {
        await onSeekRef.current(clamped);
      } else {
        await TrackPlayer.seekTo(clamped);
      }
    } catch (e) {
      console.warn('[KaraokeStudio] Error seeking backing track:', e);
    }

    optimisticTimerRef.current = setTimeout(() => {
      setOptimisticSeekPos(null);
      optimisticTimerRef.current = null;
    }, 450);
  }, []);

  const performSeekRef = useRef(performSeek);
  performSeekRef.current = performSeek;

  const panResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onMoveShouldSetPanResponder: () => true,
        onPanResponderTerminationRequest: () => false,
        onPanResponderGrant: (evt) => {
          const width = Math.max(1, sliderWidthRef.current);
          const dur = safeDurationRef.current;
          const touchX = Math.max(0, Math.min(width, evt.nativeEvent.locationX));
          grantXRef.current = touchX;
          const pos = (touchX / width) * dur;
          scrubPosRef.current = pos;
          setIsScrubbing(true);
          setScrubPosition(pos);
        },
        onPanResponderMove: (_evt, gestureState) => {
          const width = Math.max(1, sliderWidthRef.current);
          const dur = safeDurationRef.current;
          const nextX = Math.max(0, Math.min(width, grantXRef.current + gestureState.dx));
          const pos = (nextX / width) * dur;
          scrubPosRef.current = pos;
          setScrubPosition(pos);
        },
        onPanResponderRelease: async () => {
          const target = scrubPosRef.current;
          setIsScrubbing(false);
          await performSeekRef.current(target);
        },
        onPanResponderTerminate: () => {
          setIsScrubbing(false);
        },
      }),
    []
  );

  const toggleBgmPlayback = async () => {
    try {
      if (isPlaying) {
        await TrackPlayer.pause();
      } else {
        await TrackPlayer.play();
      }
    } catch (e) {
      console.warn('[KaraokeStudio] Error toggling playback:', e);
    }
  };

  // Load lyrics when modal opens
  useEffect(() => {
    if (visible && track) {
      loadLyrics();
    } else {
      cleanupStudio();
    }
    return () => {
      clearOptimisticHold();
    };
  }, [visible, track?.id]);

  // Recording Timer
  useEffect(() => {
    if (studioState === 'recording') {
      timerIntervalRef.current = setInterval(() => {
        setElapsedSeconds((prev) => prev + 1);
      }, 1000);
    } else {
      if (timerIntervalRef.current) {
        clearInterval(timerIntervalRef.current);
        timerIntervalRef.current = null;
      }
    }
    return () => {
      if (timerIntervalRef.current) {
        clearInterval(timerIntervalRef.current);
        timerIntervalRef.current = null;
      }
    };
  }, [studioState]);

  const loadLyrics = async () => {
    if (!track) return;
    setIsLoadingLyrics(true);
    try {
      const res = await getLyricsWithSource(track.title, track.artist, duration, 'LRCLIB (Synced)');
      if (res) {
        setLyricsData({
          trackName: track.title,
          artistName: track.artist,
          synced: res.synced,
          syncedLyrics: null,
          plainLyrics: res.plainLyrics || null,
          lines: res.lines,
          source: res.source,
        });
      } else {
        setLyricsData(null);
      }
    } catch (e) {
      console.warn('[KaraokeStudio] Error loading lyrics:', e);
      setLyricsData(null);
    } finally {
      setIsLoadingLyrics(false);
    }
  };

  const stopPreviewPlayer = () => {
    if (previewPlayerRef.current) {
      try {
        previewPlayerRef.current.pause();
        previewPlayerRef.current.release?.();
      } catch {}
      previewPlayerRef.current = null;
    }
    setIsPreviewPlaying(false);
  };

  const cleanupStudio = () => {
    stopPreviewPlayer();
    clearOptimisticHold();
    setIsScrubbing(false);
    setOptimisticSeekPos(null);
    if (studioStateRef.current === 'recording' || studioStateRef.current === 'paused') {
      discardRecording().catch(() => {});
    }
    setStudioState('idle');
    setElapsedSeconds(0);
    setVocalTake(null);
    setLastSavedRecording(null);
  };

  // Synced Lyrics active line calculation (reflects scrubbed position in real time)
  let activeLineIndex = -1;
  if (lyricsData?.lines && lyricsData.lines.length > 0) {
    const idx = lyricsData.lines.findIndex((line) => line.time > effectivePosition) - 1;
    if (idx === -2) {
      activeLineIndex = lyricsData.lines.length - 1;
    } else {
      activeLineIndex = Math.max(0, idx);
    }
  }

  useEffect(() => {
    if (activeLineIndex < 0 || !lyricsData?.lines || lyricsData.lines.length === 0) return;

    const targetOffset = Math.max(0, activeLineIndex * LINE_HEIGHT);
    flatListRef.current?.scrollToOffset({
      offset: targetOffset,
      animated: !isScrubbing,
    });
  }, [activeLineIndex, containerHeight, isScrubbing]);

  // Recording Controls
  const handleStartRecord = async () => {
    try {
      try {
        await TrackPlayer.play();
      } catch {}

      await startRecording();
      setElapsedSeconds(0);
      setStudioState('recording');
      setVocalTake(null);
      setLastSavedRecording(null);
    } catch (err: any) {
      showToast(err?.message || 'Recording requires standalone native microphone module', 'mic-off-outline');
    }
  };

  const handlePauseResume = async () => {
    if (studioState === 'recording') {
      await pauseRecording();
      setStudioState('paused');
    } else if (studioState === 'paused') {
      await resumeRecording();
      setStudioState('recording');
    }
  };

  const handleStopRecording = async () => {
    try {
      try {
        await TrackPlayer.pause();
      } catch {}

      const take = await finishVocalTake(elapsedSeconds);
      if (take) {
        setVocalTake(take);
        setStudioState('stopped');
      } else {
        setStudioState('idle');
      }
    } catch (err: any) {
      showToast(err?.message || 'Could not finalize recording', 'alert-circle');
      setStudioState('idle');
    }
  };

  // Preview Player Toggle
  const togglePreviewPlayback = () => {
    if (!vocalTake?.localUri) return;
    try {
      if (!previewPlayerRef.current) {
        const player = createAudioPlayer({ uri: vocalTake.localUri });
        player.addListener('playbackStatusUpdate', (status: any) => {
          if (status?.didJustFinish) {
            setIsPreviewPlaying(false);
          }
        });
        previewPlayerRef.current = player;
      }

      if (isPreviewPlaying) {
        previewPlayerRef.current.pause();
        setIsPreviewPlaying(false);
      } else {
        previewPlayerRef.current.play();
        setIsPreviewPlaying(true);
      }
    } catch (err) {
      console.warn('Preview playback error:', err);
    }
  };

  const handleSaveTake = () => {
    if (!vocalTake || !track) return;
    stopPreviewPlayer();
    const saved = saveRecording(
      track.title,
      track.artist,
      vocalTake.localUri,
      vocalTake.durationSeconds,
      track.artwork
    );
    setLastSavedRecording(saved);
    setStudioState('saved');
  };

  const handleDiscardTake = () => {
    Alert.alert(
      'Discard Recording Take',
      'Are you sure you want to discard this vocal take?',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Discard',
          style: 'destructive',
          onPress: async () => {
            stopPreviewPlayer();
            if (vocalTake?.localUri) {
              await discardRecording(vocalTake.localUri);
            } else {
              await discardRecording();
            }
            setVocalTake(null);
            setStudioState('idle');
            setElapsedSeconds(0);
          },
        },
      ]
    );
  };

  const handleClose = () => {
    if (studioState === 'recording' || studioState === 'paused') {
      Alert.alert(
        'Recording in Progress',
        'Stop and discard active recording before leaving the studio?',
        [
          { text: 'Keep Recording', style: 'cancel' },
          {
            text: 'Leave Studio',
            style: 'destructive',
            onPress: () => {
              cleanupStudio();
              onClose();
            },
          },
        ]
      );
    } else {
      cleanupStudio();
      onClose();
    }
  };

  const handleShare = async () => {
    const target = lastSavedRecording?.localUri || vocalTake?.localUri;
    if (!target) return;
    try {
      await shareRecording(target, track?.title);
    } catch (err: any) {
      Alert.alert('Share Error', err?.message || 'Unable to share audio file.');
    }
  };

  const formatTimer = (totalSeconds: number) => {
    const safe = Math.max(0, Math.floor(totalSeconds || 0));
    const mins = Math.floor(safe / 60);
    const secs = safe % 60;
    return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  };

  const formatTrackTime = (seconds: number) => {
    if (!seconds || isNaN(seconds) || seconds < 0) return '0:00';
    const totalSecs = Math.floor(seconds);
    const hours = Math.floor(totalSecs / 3600);
    const mins = Math.floor((totalSecs % 3600) / 60);
    const secs = totalSecs % 60;
    const formattedSecs = secs < 10 ? `0${secs}` : `${secs}`;
    if (hours > 0) {
      const formattedMins = mins < 10 ? `0${mins}` : `${mins}`;
      return `${hours}:${formattedMins}:${formattedSecs}`;
    }
    return `${mins}:${formattedSecs}`;
  };

  const topSafePadding = Math.max(insets.top, 12);
  const bottomSafePadding = Math.max(insets.bottom, 12);

  return (
    <View style={styles.container}>
      {/* 1. Fixed Top Header */}
      <View style={[styles.header, { paddingTop: topSafePadding + 4 }]}>
        <TouchableOpacity
          style={styles.closeBtn}
          onPress={handleClose}
          activeOpacity={0.7}
          hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
        >
          <Ionicons name="close" size={22} color="#ffffff" />
        </TouchableOpacity>

        <View style={styles.headerTitleContainer}>
          <View style={styles.badgeRow}>
            <View style={styles.studioBadge}>
              <Ionicons name="mic" size={11} color="#ff3b30" />
              <Text style={styles.studioBadgeText}>STUDIO MODE</Text>
            </View>
            <View style={styles.liveHifiBadge}>
              <Ionicons name="sparkles" size={10} color="#00ffcc" />
              <Text style={styles.liveHifiBadgeText}>RAW 44.1kHz</Text>
            </View>
            {studioState === 'recording' && (
              <View style={styles.liveBadge}>
                <View style={styles.redDot} />
                <Text style={styles.liveBadgeText}>REC {formatTimer(elapsedSeconds)}</Text>
              </View>
            )}
            {studioState === 'paused' && (
              <View style={[styles.liveBadge, { backgroundColor: 'rgba(255, 179, 0, 0.2)' }]}>
                <Text style={[styles.liveBadgeText, { color: '#ffb300' }]}>PAUSED</Text>
              </View>
            )}
          </View>
          <Text style={styles.trackTitle} numberOfLines={1}>
            {track?.title || 'Sing Along Studio'}
          </Text>
          <Text style={styles.trackArtist} numberOfLines={1}>
            {track?.artist || 'Sukoon Voice Recording'}
          </Text>
        </View>
      </View>

      {/* 2. Flexible Lyrics / Teleprompter Container (zero collision on any screen height) */}
      <View
        style={styles.teleprompterContainer}
        onLayout={(e) => {
          const { height: h } = e.nativeEvent.layout;
          if (h > 40) {
            setContainerHeight(h);
          }
        }}
      >
        {isLoadingLyrics ? (
          <View style={styles.centerContainer}>
            <ActivityIndicator size="large" color="#00ffcc" />
            <Text style={styles.loadingText}>Loading synced karaoke lyrics...</Text>
          </View>
        ) : lyricsData?.lines && lyricsData.lines.length > 0 ? (
          <FlatList
            ref={flatListRef}
            data={lyricsData.lines}
            keyExtractor={(_, index) => index.toString()}
            contentContainerStyle={{
              paddingTop: verticalPadding,
              paddingBottom: verticalPadding,
              paddingHorizontal: 16,
            }}
            getItemLayout={(_, index) => ({
              length: LINE_HEIGHT,
              offset: LINE_HEIGHT * index,
              index,
            })}
            showsVerticalScrollIndicator={false}
            renderItem={({ item, index }) => {
              const isActive = index === activeLineIndex;
              return (
                <TouchableOpacity
                  activeOpacity={0.75}
                  onPress={() => performSeek(item.time)}
                  style={[
                    styles.lyricRow,
                    { height: LINE_HEIGHT },
                    isActive && styles.activeLyricRow,
                  ]}
                >
                  <Text
                    numberOfLines={2}
                    style={[
                      styles.lyricText,
                      isActive && styles.activeLyricText,
                      {
                        fontSize: isActive ? 20 : 15,
                        lineHeight: isActive ? 26 : 21,
                      },
                    ]}
                  >
                    {item.text}
                  </Text>
                </TouchableOpacity>
              );
            }}
          />
        ) : lyricsData?.plainLyrics ? (
          <ScrollView
            style={{ flex: 1 }}
            contentContainerStyle={styles.plainLyricsContainer}
            showsVerticalScrollIndicator={false}
          >
            <Text style={styles.plainLyricsText}>{lyricsData.plainLyrics}</Text>
          </ScrollView>
        ) : (
          <View style={styles.centerContainer}>
            <Ionicons name="mic-outline" size={40} color="#444444" />
            <Text style={styles.noLyricsText}>No synced lyrics found for this track.</Text>
            <Text style={styles.noLyricsSubtext}>You can still cue the backing track and capture your studio vocal take!</Text>
          </View>
        )}
      </View>

      {/* 3. Seamless Backing-Track Transport Strip (Scrubber + -5s / Play-Pause / +5s) */}
      <View style={styles.backingControlCard}>
        <View style={styles.backingHeaderRow}>
          <View style={styles.backingStatusLeft}>
            <View
              style={[
                styles.backingStatusDot,
                { backgroundColor: isPlaying ? '#00ffcc' : '#555560' },
              ]}
            />
            <Text style={styles.backingLabel}>BACKING TRACK</Text>
          </View>
          <Text style={[styles.backingStateText, isPlaying && { color: '#00ffcc' }]}>
            {isScrubbing ? 'Scrubbing' : isPlaying ? 'Playing' : 'Paused'}
          </Text>
        </View>

        {/* Interactive Tap & Drag Scrubber */}
        <View
          collapsable={false}
          style={styles.scrubberInteractiveArea}
          hitSlop={{ top: 12, bottom: 12, left: 10, right: 10 }}
          onLayout={(e) => {
            const w = e.nativeEvent.layout.width;
            if (w > 0) sliderWidthRef.current = w;
          }}
          {...panResponder.panHandlers}
        >
          <View pointerEvents="none" style={styles.scrubberTrackBg}>
            <View style={[styles.scrubberTrackFill, { width: `${progressPercent}%` }]} />
          </View>
          <View
            pointerEvents="none"
            style={[
              styles.scrubberThumb,
              { left: `${progressPercent}%` },
              isScrubbing && styles.scrubberThumbActive,
            ]}
          />
        </View>

        <View style={styles.timeRow}>
          <Text style={styles.timeText}>{formatTrackTime(effectivePosition)}</Text>
          <Text style={styles.timeText}>{formatTrackTime(safeDuration)}</Text>
        </View>

        {/* Quick Precision Jump & Play/Pause Row */}
        <View style={styles.transportButtonsRow}>
          <TouchableOpacity
            style={styles.skipPillBtn}
            onPress={() => performSeek(effectivePosition - 5)}
            activeOpacity={0.75}
            hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
          >
            <Ionicons name="play-back" size={14} color="#ffffff" />
            <Text style={styles.skipPillText}>-5s</Text>
          </TouchableOpacity>

          <TouchableOpacity
            style={[
              styles.bgmPlayPauseBtn,
              isPlaying ? styles.bgmPlayPauseBtnActive : styles.bgmPlayPauseBtnPaused,
            ]}
            onPress={toggleBgmPlayback}
            activeOpacity={0.8}
          >
            <Ionicons
              name={isPlaying ? 'pause' : 'play'}
              size={17}
              color={isPlaying ? '#00ffcc' : '#000000'}
            />
            <Text
              style={isPlaying ? styles.bgmPlayPauseTextActive : styles.bgmPlayPauseTextPaused}
              numberOfLines={1}
            >
              {isPlaying ? 'Pause Track' : 'Play Track'}
            </Text>
          </TouchableOpacity>

          <TouchableOpacity
            style={styles.skipPillBtn}
            onPress={() => performSeek(effectivePosition + 5)}
            activeOpacity={0.75}
            hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
          >
            <Text style={styles.skipPillText}>+5s</Text>
            <Ionicons name="play-forward" size={14} color="#ffffff" />
          </TouchableOpacity>
        </View>
      </View>

      {/* 4. Vocal Recording Controls Dock (safe-area anchored) */}
      <View style={[styles.recordingConsole, { paddingBottom: bottomSafePadding }]}>
        {studioState === 'saved' ? (
          <View style={styles.savedCard}>
            <View style={styles.savedHeaderRow}>
              {track?.artwork ? (
                <Image source={{ uri: track.artwork }} style={styles.savedCoverImg} />
              ) : (
                <View style={styles.savedIconBox}>
                  <Ionicons name="mic" size={24} color="#00ffcc" />
                </View>
              )}
              <View style={{ flex: 1, marginLeft: 12 }}>
                <Text style={styles.savedTitle}>Vocal Take Saved!</Text>
                <Text style={styles.savedSubtitle} numberOfLines={1}>
                  {track?.title} ({formatTimer(lastSavedRecording?.durationSeconds || elapsedSeconds)})
                </Text>
              </View>
            </View>

            <View style={styles.savedActionsRow}>
              <TouchableOpacity style={styles.shareTakeBtn} onPress={handleShare} activeOpacity={0.8}>
                <Ionicons name="share-social-outline" size={16} color="#ffffff" />
                <Text style={styles.shareTakeBtnText}>Share Audio</Text>
              </TouchableOpacity>

              <TouchableOpacity
                style={styles.newTakeBtn}
                onPress={() => {
                  stopPreviewPlayer();
                  setStudioState('idle');
                  setElapsedSeconds(0);
                  setVocalTake(null);
                  setLastSavedRecording(null);
                }}
                activeOpacity={0.8}
              >
                <Ionicons name="refresh" size={15} color="#00ffcc" />
                <Text style={[styles.newTakeBtnText, { color: '#00ffcc' }]}>New Take</Text>
              </TouchableOpacity>

              <TouchableOpacity
                style={styles.doneBtn}
                onPress={handleClose}
                activeOpacity={0.8}
              >
                <Text style={styles.doneBtnText}>Done</Text>
              </TouchableOpacity>
            </View>
          </View>
        ) : studioState === 'stopped' ? (
          <View style={styles.previewCard}>
            <View style={styles.previewHeaderRow}>
              <TouchableOpacity
                style={styles.previewPlayBtn}
                onPress={togglePreviewPlayback}
                activeOpacity={0.8}
              >
                <Ionicons
                  name={isPreviewPlaying ? 'pause' : 'play'}
                  size={22}
                  color="#000000"
                />
              </TouchableOpacity>
              <View style={{ flex: 1, marginLeft: 12 }}>
                <Text style={styles.previewTitle}>Preview Vocal Take</Text>
                <Text style={styles.previewSubtitle}>
                  Duration: {formatTimer(vocalTake?.durationSeconds || elapsedSeconds)} • Raw Studio Mic Take
                </Text>
              </View>
              <View style={styles.waveformSimulation}>
                <View style={[styles.waveBar, { height: 14 }]} />
                <View style={[styles.waveBar, { height: 22 }]} />
                <View style={[styles.waveBar, { height: 18 }]} />
                <View style={[styles.waveBar, { height: 26 }]} />
                <View style={[styles.waveBar, { height: 12 }]} />
              </View>
            </View>

            <View style={styles.previewActionsRow}>
              <TouchableOpacity
                style={styles.discardBtn}
                onPress={handleDiscardTake}
                activeOpacity={0.8}
              >
                <Ionicons name="trash-outline" size={16} color="#ff3b30" />
                <Text style={styles.discardBtnText}>Discard</Text>
              </TouchableOpacity>

              <TouchableOpacity
                style={styles.saveTakeMainBtn}
                onPress={handleSaveTake}
                activeOpacity={0.85}
              >
                <Ionicons name="checkmark-circle" size={18} color="#000000" />
                <Text style={styles.saveTakeMainBtnText}>Save Take</Text>
              </TouchableOpacity>
            </View>
          </View>
        ) : (
          <View style={styles.controlsRow}>
            {/* Left secondary button: Discard (visible during record/pause) */}
            <View style={styles.sideBtnSlot}>
              {(studioState === 'recording' || studioState === 'paused') && (
                <TouchableOpacity style={styles.secondaryCircleBtn} onPress={handleDiscardTake} activeOpacity={0.7}>
                  <Ionicons name="trash-outline" size={20} color="#ff3b30" />
                </TouchableOpacity>
              )}
            </View>

            {/* Center Main Record / Stop Button */}
            <View style={styles.centerBtnSlot}>
              {studioState === 'idle' ? (
                <TouchableOpacity style={styles.recordMainBtn} onPress={handleStartRecord} activeOpacity={0.85}>
                  <View style={styles.recordInnerCircle}>
                    <Ionicons name="mic" size={30} color="#ffffff" />
                  </View>
                </TouchableOpacity>
              ) : (
                <TouchableOpacity style={styles.stopMainBtn} onPress={handleStopRecording} activeOpacity={0.85}>
                  <View style={styles.stopInnerSquare} />
                </TouchableOpacity>
              )}
              <Text style={styles.recordPromptText}>
                {studioState === 'idle'
                  ? 'Tap to Record'
                  : studioState === 'recording'
                    ? 'Tap to Finish Take'
                    : 'Take Paused'}
              </Text>
            </View>

            {/* Right secondary button: Pause / Resume vocal take */}
            <View style={styles.sideBtnSlot}>
              {(studioState === 'recording' || studioState === 'paused') && (
                <TouchableOpacity style={styles.secondaryCircleBtn} onPress={handlePauseResume} activeOpacity={0.7}>
                  <Ionicons
                    name={studioState === 'recording' ? 'pause' : 'play'}
                    size={20}
                    color="#00ffcc"
                  />
                </TouchableOpacity>
              )}
            </View>
          </View>
        )}
      </View>
    </View>
  );
}

export function KaraokeStudioModal(props: Props) {
  return (
    <Modal visible={props.visible} animationType="slide" transparent={false} onRequestClose={props.onClose}>
      <SafeAreaProvider>
        <KaraokeStudioContent {...props} />
      </SafeAreaProvider>
    </Modal>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#000000',
  },
  header: {
    flexShrink: 0,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingBottom: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: '#222226',
    backgroundColor: '#0a0a0c',
  },
  closeBtn: {
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: '#18181c',
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerTitleContainer: {
    flex: 1,
    marginLeft: 12,
  },
  badgeRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 6,
    marginBottom: 4,
  },
  studioBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    backgroundColor: 'rgba(255, 59, 48, 0.15)',
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 4,
    borderWidth: 1,
    borderColor: 'rgba(255, 59, 48, 0.3)',
  },
  studioBadgeText: {
    color: '#ff3b30',
    fontSize: 10,
    fontWeight: '800',
    letterSpacing: 0.5,
  },
  liveHifiBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    backgroundColor: 'rgba(0, 255, 204, 0.1)',
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 4,
    borderWidth: 1,
    borderColor: 'rgba(0, 255, 204, 0.2)',
  },
  liveHifiBadgeText: {
    color: '#00ffcc',
    fontSize: 10,
    fontWeight: '800',
  },
  liveBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    backgroundColor: 'rgba(255, 59, 48, 0.2)',
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 4,
  },
  redDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: '#ff3b30',
  },
  liveBadgeText: {
    color: '#ff3b30',
    fontSize: 10,
    fontWeight: '700',
    fontVariant: ['tabular-nums'],
  },
  trackTitle: {
    color: '#ffffff',
    fontSize: 15,
    fontWeight: 'bold',
  },
  trackArtist: {
    color: '#888896',
    fontSize: 12,
  },
  teleprompterContainer: {
    flex: 1,
    minHeight: 0,
    width: '100%',
    overflow: 'hidden',
    paddingHorizontal: 16,
  },
  centerContainer: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 24,
  },
  loadingText: {
    color: '#aaaaaa',
    fontSize: 14,
    marginTop: 14,
  },
  noLyricsText: {
    color: '#ffffff',
    fontSize: 15,
    fontWeight: '600',
    marginTop: 12,
    textAlign: 'center',
  },
  noLyricsSubtext: {
    color: '#777777',
    fontSize: 13,
    textAlign: 'center',
    marginTop: 6,
    lineHeight: 18,
  },
  plainLyricsContainer: {
    paddingVertical: 18,
    paddingHorizontal: 8,
  },
  plainLyricsText: {
    color: '#dddddd',
    fontSize: 15,
    lineHeight: 26,
    textAlign: 'center',
  },
  lyricRow: {
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 12,
  },
  activeLyricRow: {
    transform: [{ scale: 1.04 }],
  },
  lyricText: {
    color: '#55555c',
    fontWeight: '500',
    textAlign: 'center',
    includeFontPadding: false,
  },
  activeLyricText: {
    color: '#00ffcc',
    fontWeight: '800',
    textShadowColor: 'rgba(0, 255, 204, 0.4)',
    textShadowOffset: { width: 0, height: 1 },
    textShadowRadius: 8,
  },
  backingControlCard: {
    flexShrink: 0,
    marginHorizontal: 16,
    marginTop: 6,
    marginBottom: 8,
    paddingHorizontal: 14,
    paddingVertical: 10,
    backgroundColor: '#0e0e14',
    borderRadius: 16,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.08)',
  },
  backingHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 4,
  },
  backingStatusLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  backingStatusDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  backingLabel: {
    color: '#888896',
    fontSize: 10,
    fontWeight: '800',
    letterSpacing: 0.8,
  },
  backingStateText: {
    color: '#666672',
    fontSize: 11,
    fontWeight: '600',
  },
  scrubberInteractiveArea: {
    width: '100%',
    minHeight: 32,
    justifyContent: 'center',
    position: 'relative',
  },
  scrubberTrackBg: {
    height: 4,
    backgroundColor: 'rgba(255, 255, 255, 0.14)',
    borderRadius: 2,
    overflow: 'hidden',
  },
  scrubberTrackFill: {
    height: '100%',
    backgroundColor: '#00ffcc',
    borderRadius: 2,
  },
  scrubberThumb: {
    position: 'absolute',
    width: 14,
    height: 14,
    borderRadius: 7,
    backgroundColor: '#ffffff',
    borderWidth: 2,
    borderColor: '#00ffcc',
    marginLeft: -7,
    top: 9,
  },
  scrubberThumbActive: {
    transform: [{ scale: 1.25 }],
  },
  timeRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginTop: -2,
    marginBottom: 8,
  },
  timeText: {
    color: '#9999a6',
    fontSize: 11,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
  transportButtonsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  skipPillBtn: {
    minWidth: 74,
    minHeight: 40,
    paddingHorizontal: 14,
    borderRadius: 20,
    backgroundColor: '#181822',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.08)',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
  },
  skipPillText: {
    color: '#ffffff',
    fontSize: 13,
    fontWeight: '700',
    fontVariant: ['tabular-nums'],
  },
  bgmPlayPauseBtn: {
    flex: 1,
    maxWidth: 180,
    minHeight: 42,
    paddingHorizontal: 16,
    borderRadius: 21,
    borderWidth: 1.5,
    borderColor: '#00ffcc',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  bgmPlayPauseBtnActive: {
    backgroundColor: 'rgba(0, 255, 204, 0.12)',
  },
  bgmPlayPauseBtnPaused: {
    backgroundColor: '#00ffcc',
  },
  bgmPlayPauseTextActive: {
    color: '#00ffcc',
    fontSize: 13,
    fontWeight: '700',
  },
  bgmPlayPauseTextPaused: {
    color: '#000000',
    fontSize: 13,
    fontWeight: '800',
  },
  recordingConsole: {
    flexShrink: 0,
    paddingHorizontal: 16,
    paddingTop: 12,
    backgroundColor: '#0a0a0e',
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: '#222228',
  },
  controlsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  sideBtnSlot: {
    width: 60,
    alignItems: 'center',
    justifyContent: 'center',
  },
  centerBtnSlot: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  secondaryCircleBtn: {
    width: 48,
    height: 48,
    borderRadius: 24,
    backgroundColor: '#1c1c22',
    borderWidth: 1,
    borderColor: '#2e2e38',
    alignItems: 'center',
    justifyContent: 'center',
  },
  recordMainBtn: {
    width: 72,
    height: 72,
    borderRadius: 36,
    backgroundColor: 'rgba(255, 59, 48, 0.2)',
    borderWidth: 2,
    borderColor: '#ff3b30',
    alignItems: 'center',
    justifyContent: 'center',
  },
  recordInnerCircle: {
    width: 56,
    height: 56,
    borderRadius: 28,
    backgroundColor: '#ff3b30',
    alignItems: 'center',
    justifyContent: 'center',
  },
  stopMainBtn: {
    width: 72,
    height: 72,
    borderRadius: 36,
    backgroundColor: 'rgba(255, 59, 48, 0.2)',
    borderWidth: 2,
    borderColor: '#ff3b30',
    alignItems: 'center',
    justifyContent: 'center',
  },
  stopInnerSquare: {
    width: 26,
    height: 26,
    borderRadius: 6,
    backgroundColor: '#ff3b30',
  },
  recordPromptText: {
    color: '#888896',
    fontSize: 12,
    fontWeight: '600',
    marginTop: 6,
  },
  previewCard: {
    backgroundColor: '#121216',
    borderRadius: 14,
    padding: 14,
    borderWidth: 1,
    borderColor: '#282830',
  },
  previewHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 14,
  },
  previewPlayBtn: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: '#00ffcc',
    alignItems: 'center',
    justifyContent: 'center',
  },
  previewTitle: {
    color: '#ffffff',
    fontSize: 15,
    fontWeight: 'bold',
  },
  previewSubtitle: {
    color: '#aaaaaa',
    fontSize: 12,
    marginTop: 2,
  },
  waveformSimulation: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    paddingHorizontal: 6,
  },
  waveBar: {
    width: 3,
    borderRadius: 1.5,
    backgroundColor: '#00ffcc',
  },
  previewActionsRow: {
    flexDirection: 'row',
    gap: 12,
  },
  discardBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#1e1e24',
    paddingVertical: 12,
    borderRadius: 10,
    gap: 6,
    borderWidth: 1,
    borderColor: 'rgba(255, 59, 48, 0.3)',
  },
  discardBtnText: {
    color: '#ff3b30',
    fontSize: 14,
    fontWeight: '700',
  },
  saveTakeMainBtn: {
    flex: 1.5,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#00ffcc',
    paddingVertical: 12,
    borderRadius: 10,
    gap: 6,
  },
  saveTakeMainBtnText: {
    color: '#000000',
    fontSize: 14,
    fontWeight: '800',
  },
  savedCard: {
    backgroundColor: '#121216',
    borderRadius: 14,
    padding: 14,
    borderWidth: 1,
    borderColor: '#282830',
  },
  savedHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 12,
  },
  savedCoverImg: {
    width: 44,
    height: 44,
    borderRadius: 8,
    backgroundColor: '#222228',
  },
  savedIconBox: {
    width: 44,
    height: 44,
    borderRadius: 8,
    backgroundColor: 'rgba(0, 255, 204, 0.12)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  savedTitle: {
    color: '#ffffff',
    fontSize: 15,
    fontWeight: 'bold',
  },
  savedSubtitle: {
    color: '#aaaaaa',
    fontSize: 12,
    marginTop: 2,
  },
  savedActionsRow: {
    flexDirection: 'row',
    gap: 8,
  },
  shareTakeBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#1e1e24',
    paddingVertical: 10,
    borderRadius: 8,
    gap: 5,
  },
  shareTakeBtnText: {
    color: '#ffffff',
    fontSize: 12,
    fontWeight: '600',
  },
  newTakeBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#1e1e24',
    paddingVertical: 10,
    paddingHorizontal: 12,
    borderRadius: 8,
    gap: 5,
    borderWidth: 1,
    borderColor: 'rgba(0, 255, 204, 0.3)',
  },
  newTakeBtnText: {
    color: '#ffffff',
    fontSize: 12,
    fontWeight: '600',
  },
  doneBtn: {
    backgroundColor: '#00ffcc',
    paddingVertical: 10,
    paddingHorizontal: 16,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  doneBtnText: {
    color: '#000000',
    fontSize: 12,
    fontWeight: '800',
  },
});
