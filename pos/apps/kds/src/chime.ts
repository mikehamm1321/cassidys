/**
 * The ticket sounds: two short rising notes for a new ticket, three quick higher ones for a
 * changed or cancelled ticket (a cook must stop and re-read it). Made with the Web Audio API (no audio file,
 * nothing from another site; the page's policy is default-src 'self'). Same approach as the
 * counter's arrival chime in apps/pos. Browsers keep audio off until the page has been
 * touched, so the board shows "Tap anywhere to turn on sound" until the first touch.
 */

export const CHIME_VOLUME = 0.2;
export type ChimeKind = 'new' | 'changed';
interface Sound {
  readonly tones: readonly { hz: number; at: number }[];
  readonly toneSeconds: number;
}
const SOUNDS: Record<ChimeKind, Sound> = {
  new: {
    tones: [
      { hz: 660, at: 0 },
      { hz: 880, at: 0.16 },
    ],
    toneSeconds: 0.24,
  },
  // Higher, three quick notes, the same volume.
  changed: {
    tones: [
      { hz: 1175, at: 0 },
      { hz: 1175, at: 0.14 },
      { hz: 1175, at: 0.28 },
    ],
    toneSeconds: 0.12,
  },
};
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

/** Plays the sound once. False when the device could not. */
export function playChime(kind: ChimeKind = 'new'): boolean {
  try {
    const ctx = context();
    if (ctx === undefined) return false;
    if (ctx.state === 'suspended') void ctx.resume().catch(() => undefined);
    const start = ctx.currentTime;
    const { tones, toneSeconds } = SOUNDS[kind];
    for (const tone of tones) {
      const at = start + tone.at;
      const oscillator = ctx.createOscillator();
      const gain = ctx.createGain();
      oscillator.type = 'sine';
      oscillator.frequency.setValueAtTime(tone.hz, at);
      // A short fade in and out so there is no click.
      gain.gain.setValueAtTime(0.0001, at);
      gain.gain.exponentialRampToValueAtTime(CHIME_VOLUME, at + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + toneSeconds);
      oscillator.connect(gain);
      gain.connect(ctx.destination);
      oscillator.start(at);
      oscillator.stop(at + toneSeconds + 0.02);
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

/**
 * What this screen should sound for the queue it just got. `states` holds, per ticket id, what
 * the screen last saw of it (null before the first load: silent). A ticket that now needs
 * "Got it" (changed after the kitchen had it) or is cancelled sounds 'changed' when that is
 * news; failing that a ticket still to be made that is new sounds 'new'. Both at once: 'changed'
 * only. Tickets this screen recalled itself are not news.
 */
export function ticketSound(
  states: ReadonlyMap<string, string> | null,
  tickets: readonly {
    id: string;
    status: string;
    kind: string;
    version: number;
    acknowledgedAt?: string | null | undefined;
  }[],
  recalled: ReadonlySet<string>,
): ChimeKind | null {
  if (states === null) return null;
  const alarming = tickets.some(
    (t) =>
      !recalled.has(t.id) &&
      // A cancelled ticket a cook just acknowledged is not news.
      ((t.kind === 'MODIFIED' && t.status === 'QUEUED') ||
        (t.status === 'CANCELLED' && !t.acknowledgedAt)) &&
      states.get(t.id) !== ticketState(t),
  );
  if (alarming) return 'changed';
  return newTicketIds(new Set(states.keys()), tickets, recalled).length > 0 ? 'new' : null;
}

/** What the screen remembers of a ticket, to tell a later change from the same ticket again. */
export const ticketState = (t: { status: string; kind: string; version: number }): string =>
  `${t.version}:${t.kind}:${t.status}`;

/** True when a chime may play now, and remembers it. */
export function chimeAllowed(last: { at: number | null }, now: number): boolean {
  if (last.at !== null && now - last.at < CHIME_MIN_GAP_MS) return false;
  last.at = now;
  return true;
}
