import 'react-native-get-random-values';
import { registerRootComponent } from 'expo';
import TrackPlayer from '@rntp/player';
import App from './App';
import { PlaybackService } from './src/services/TrackPlayerService';
import playbackService from './src/services/playbackService';

try {
  TrackPlayer.registerBackgroundEventHandler(() => playbackService);
} catch (e) {
  console.log('[index.ts] registerBackgroundEventHandler warning:', e);
}

if (typeof (TrackPlayer as any).registerPlaybackService === 'function') {
  try {
    (TrackPlayer as any).registerPlaybackService(() => PlaybackService);
  } catch {}
}

// registerRootComponent calls AppRegistry.registerComponent('main', () => App);
// It also ensures that whether you load the app in Expo Go or in a native build,
// the environment is set up appropriately
registerRootComponent(App);
