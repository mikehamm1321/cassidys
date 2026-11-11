import type { DraftOrdersWaiting } from '../useAiOrdersWaiting';

/** The two channels whose orders wait for a person. */
export type ArrivalChannel = 'WEB' | 'AI_PHONE';

/** The sound never plays more often than this. */
export const SOUND_GAP_MS = 20_000;
/** An order that has waited this long, untouched, is reminded of this often. */
export const REMINDER_MS = 120_000;
/** Without an answer from the hub for this long, the counts are old news: no more alerts. */
export const STALE_MS = 60_000;
/** How long the marker pulses after a new arrival. */
export const PULSE_MS = 4_000;

export const ANNOUNCEMENT: Record<ArrivalChannel, string> = {
  WEB: 'New web order waiting',
  AI_PHONE: 'New AI phone order waiting',
};

/** What the alert remembers between looks. */
export interface ArrivalMemory {
  /** The count each channel had at the last look. */
  seen: Record<ArrivalChannel, number>;
  /** When the sound last played (or would have, with the sound off). */
  lastSoundAt: number | undefined;
}

export const initialMemory = (): ArrivalMemory => ({
  seen: { WEB: 0, AI_PHONE: 0 },
  lastSoundAt: undefined,
});

export interface ArrivalLook {
  now: number;
  waiting: Record<ArrivalChannel, DraftOrdersWaiting>;
  /** The order open on this terminal: someone is already on it, so it is not reminded. */
  openOrderId: string | undefined;
}

export interface ArrivalDecision {
  memory: ArrivalMemory;
  /** Channels whose count went up since the last look (pulse and announce these). */
  arrived: ArrivalChannel[];
  /** Channels with an order waiting past the reminder time (pulse these on a reminder). */
  reminded: ArrivalChannel[];
  /** Play the two tones once (the terminal's sound switch is applied by the caller). */
  sound: boolean;
}

const CHANNELS: readonly ArrivalChannel[] = ['WEB', 'AI_PHONE'];

const fresh = (w: DraftOrdersWaiting, now: number): boolean =>
  w.answeredAt !== undefined && now - w.answeredAt <= STALE_MS;

/**
 * One look at the counts: a rise is a new arrival (announced, pulsed, one sound); an order
 * that has waited two minutes and is not open here brings the sound back every two minutes;
 * the sound is never closer than 20 seconds to the last one; counts the hub has not
 * confirmed for a minute raise nothing. Pure, so the timing rules are tested on their own.
 */
export function look(memory: ArrivalMemory, input: ArrivalLook): ArrivalDecision {
  const { now, waiting, openOrderId } = input;
  const arrived: ArrivalChannel[] = [];
  const reminded: ArrivalChannel[] = [];
  const seen = { ...memory.seen };
  for (const channel of CHANNELS) {
    const w = waiting[channel];
    if (!fresh(w, now)) continue; // keep the last seen count; a quiet hub says nothing new
    if (w.count > seen[channel]) arrived.push(channel);
    seen[channel] = w.count;
    const longWait = w.orders.some((order) => {
      if (order.id === openOrderId) return false;
      const created = Date.parse(order.createdAt);
      return Number.isFinite(created) && now - created >= REMINDER_MS;
    });
    if (longWait) reminded.push(channel);
  }
  const sinceSound = memory.lastSoundAt === undefined ? Infinity : now - memory.lastSoundAt;
  const reminderDue = reminded.length > 0 && sinceSound >= REMINDER_MS;
  const sound = (arrived.length > 0 || reminderDue) && sinceSound >= SOUND_GAP_MS;
  return {
    memory: { seen, lastSoundAt: sound ? now : memory.lastSoundAt },
    arrived,
    reminded: reminderDue ? reminded : [],
    sound,
  };
}
