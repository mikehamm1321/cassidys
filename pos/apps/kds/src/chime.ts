/**
 * The new-ticket sound: two short rising notes made with the Web Audio API (no audio file,
 * nothing from another site; the page's policy is default-src 'self'). Same approach as the
 * counter's arrival chime in apps/pos. Browsers keep audio off until the page has been
 * touched, so the board shows "Tap anywhere to turn on sound" until the first touch.
 */

export const CHIME_VOLUME = 0.2;
const TONES: readonly { hz: number; at: number }[] = [
  { hz: 660, at: 0 },
  { hz: 880, at: 0.16 },
];
const TONE_SECONDS = 0.24;
/** However many tickets arrive together, no more than one chime in this time. */
export const CHIME_MIN_GAP_MS = 1000;
export const SOUND_KEY = 'cassidys.kds.sound';

type AudioContextCtor = new () => AudioContext;
let shared: { ctor: AudioContextCtor; context: AudioContext } | undefined;

function ctor(): AudioContextCtor | undefined {
  if (typeof window === 'undefined') return undefined;
  const w = window as unknown as {
    AudioContext?: AudioContextCtor;
    webkitAudioContext?: AudioContextCtor;
  };
  return w.AudioContext ?? w.webkitAudioContext;
}

function context(): AudioContext | undefined {
  const c = ctor();
  if (c === undefined) return undefined;
  if (shared?.ctor !== c) shared = { ctor: c, context: new c() };
  return shared.context;
}

/**
 * Try to switch audio on (call from a touch, or on load). True once the browser lets
 * the page make sound.
 */
export async function unlockAudio(): Promise<boolean> {
  try {
    const ctx = context();
    if (ctx === undefined) return false;
    if (ctx.state !== 'running') await ctx.resume();
    return ctx.state === 'running';
  } catch {
    return false;
  }
}

/** Plays the two notes once. False when the device could not. */
export function playChime(): boolean {
  try {
    const ctx = context();
    if (ctx === undefined) return false;
    if (ctx.state === 'suspended') void ctx.resume().catch(() => undefined);
    const start = ctx.currentTime;
    for (const tone of TONES) {
      const at = start + tone.at;
      const oscillator = ctx.createOscillator();
      const gain = ctx.createGain();
      oscillator.type = 'sine';
      oscillator.frequency.setValueAtTime(tone.hz, at);
      // A short fade in and out so there is no click.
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

/**
 * Which tickets are new to this screen. `seen` is null before the first load: nothing is
 * new then. Only tickets still to be made count (one already done or cancelled is not news),
 * and not ones this screen recalled itself.
 */
export function newTicketIds(
  seen: ReadonlySet<string> | null,
  tickets: readonly { id: string; status: string }[],
  recalled: ReadonlySet<string>,
): string[] {
  if (seen === null) return [];
  return tickets
    .filter(
      (t) =>
        !seen.has(t.id) &&
        !recalled.has(t.id) &&
        (t.status === 'QUEUED' || t.status === 'IN_PROGRESS'),
    )
    .map((t) => t.id);
}

/** True when a chime may play now, and remembers it. */
export function chimeAllowed(last: { at: number | null }, now: number): boolean {
  if (last.at !== null && now - last.at < CHIME_MIN_GAP_MS) return false;
  last.at = now;
  return true;
}
