/**
 * The arrival sound: two soft rising tones made with the Web Audio API, so there is no
 * audio file to ship and no dependency. Quiet on purpose (a counter speaker is loud).
 * Browsers refuse sound until the page has been touched; sign-in is a touch, and any
 * refusal is swallowed: the marker on screen is the alert that always works.
 */

/** Peak loudness of each tone, 0 to 1. */
export const CHIME_VOLUME = 0.08;
const TONES: readonly { hz: number; at: number }[] = [
  { hz: 660, at: 0 },
  { hz: 880, at: 0.18 },
];
const TONE_SECONDS = 0.26;

type AudioContextCtor = new () => AudioContext;

let shared: { ctor: AudioContextCtor; context: AudioContext } | undefined;

function audioContextCtor(): AudioContextCtor | undefined {
  if (typeof window === 'undefined') return undefined;
  const w = window as unknown as {
    AudioContext?: AudioContextCtor;
    webkitAudioContext?: AudioContextCtor;
  };
  return w.AudioContext ?? w.webkitAudioContext;
}

/** One context for the page: browsers limit how many may be open. */
function context(): AudioContext | undefined {
  const ctor = audioContextCtor();
  if (ctor === undefined) return undefined;
  if (shared?.ctor !== ctor) shared = { ctor, context: new ctor() };
  return shared.context;
}

/** Plays the two tones once. Returns false when the device could not play them. */
export function playChime(): boolean {
  try {
    const ctx = context();
    if (ctx === undefined) return false;
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => undefined);
    }
    const start = ctx.currentTime;
    for (const tone of TONES) {
      const at = start + tone.at;
      const oscillator = ctx.createOscillator();
      const gain = ctx.createGain();
      oscillator.type = 'sine';
      oscillator.frequency.setValueAtTime(tone.hz, at);
      // A short fade in and out: no click at the start or end of the tone.
      gain.gain.setValueAtTime(0.0001, at);
      gain.gain.exponentialRampToValueAtTime(CHIME_VOLUME, at + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + TONE_SECONDS);
      oscillator.connect(gain);
      gain.connect(ctx.destination);
      oscillator.start(at);
      oscillator.stop(at + TONE_SECONDS + 0.02);
    }
    return true;
  } catch {
    return false;
  }
}
