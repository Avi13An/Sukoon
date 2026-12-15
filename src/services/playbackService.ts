import { Event, type BackgroundEvent } from '@rntp/player';
import {
  handleActiveTrackChanged,
  handleEmergencyQueueEnded,
  handlePlaybackError,
  handlePlaybackStateChanged,
  handleRemoteNext,
  handleRemotePause,
  handleRemotePlay,
  handleRemotePrevious,
  handleRemoteSeek,
} from './TrackPlayerService';
import { checkSleepTimerExpiration } from './sleepTimerService';

export default async function playbackService(event: BackgroundEvent): Promise<void> {
  if (!event || !event.type) return;

  try {
    const activeTrackChangedEvent =
      (Event as any).PlaybackActiveTrackChanged || 'playback-active-track-changed';
    const queueEndedEvent =
      (Event as any).PlaybackQueueEnded || 'event.playback-queue-ended';

    switch (event.type) {
      case Event.PlaybackProgressUpdated:
        await checkSleepTimerExpiration();
        break;

      case Event.RemotePlay:
        await handleRemotePlay();
        break;

      case Event.RemotePause:
      case Event.RemoteStop:
        await handleRemotePause();
        break;

      case Event.RemoteNext:
        await handleRemoteNext();
        break;

      case Event.RemotePrevious:
        await handleRemotePrevious();
        break;

      case Event.RemoteSeek:
        await handleRemoteSeek((event as any).position);
        break;

      case Event.MediaItemTransition:
        await handleActiveTrackChanged(event);
        break;

      case Event.PlaybackStateChanged:
        await handlePlaybackStateChanged(event);
        break;

      case Event.PlaybackError:
        await handlePlaybackError((event as any).error || event);
        break;

      default:
        if (event.type === activeTrackChangedEvent) {
          await handleActiveTrackChanged(event);
        } else if (
          (event.type as string) === queueEndedEvent ||
          (event.type as string) === 'event.playback-queue-ended'
        ) {
          await handleEmergencyQueueEnded();
        }
        break;
    }
  } catch (err) {
    console.warn('[playbackService] Background event error:', err);
  }
}
