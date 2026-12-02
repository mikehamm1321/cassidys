import { useEffect, useRef, useState } from 'react';
import { Button, useToast } from '@cassidys/ui';
import type { DraftOrdersWaiting } from '../useAiOrdersWaiting';
import { playChime } from './chime';
import {
  ANNOUNCEMENT,
  PULSE_MS,
  initialMemory,
  look,
  type ArrivalChannel,
  type ArrivalMemory,
} from './rules';
import { useArrivalSound } from './soundSetting';

/** How often the alert looks again between polls, for the two-minute reminder. */
const TICK_MS = 5_000;

const NONE: DraftOrdersWaiting = { count: 0, orders: [], answeredAt: undefined };

export interface ArrivalMarkersProps {
  /** Web orders waiting; undefined on a hub without a website. */
  web: DraftOrdersWaiting | undefined;
  /** AI phone orders waiting. */
  ai: DraftOrdersWaiting;
  /** The order open on this terminal, if any: it is never reminded, someone is on it. */
  openOrderId?: string | undefined;
  /**
   * Whether pressing a marker may leave the current screen. False while an order is open:
   * the shell has no unsaved-changes guard, and leaving would drop a pizza being built or
   * a sheet in progress, so the marker only says what waits.
   */
  canOpen: boolean;
  onOpen: (channel: ArrivalChannel) => void;
  /** Terminal clock; tests use fake timers. */
  now?: () => number;
}

function usePrefersReducedMotion(): boolean {
  const query = '(prefers-reduced-motion: reduce)';
  const read = () =>
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia(query).matches;
  const [reduced, setReduced] = useState(read);
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const list = window.matchMedia(query);
    const onChange = () => {
      setReduced(list.matches);
    };
    list.addEventListener('change', onChange);
    return () => {
      list.removeEventListener('change', onChange);
    };
  }, []);
  return reduced;
}

const LABEL: Record<ArrivalChannel, { short: string; spoken: string }> = {
  WEB: { short: 'Web', spoken: 'web orders waiting' },
  AI_PHONE: { short: 'AI', spoken: 'AI phone orders waiting' },
};

/**
 * The header marker (w12): "Web 1" and "AI 2" on every signed-in screen while orders wait
 * for a person, a short sound and a polite announcement when one arrives, and the sound
 * again every two minutes while one has waited that long. It reads the counts the shell
 * already polls; it adds no hub call.
 */
export function ArrivalMarkers({
  web,
  ai,
  openOrderId,
  canOpen,
  onOpen,
  now = Date.now,
}: ArrivalMarkersProps) {
  const toast = useToast();
  const [soundOn] = useArrivalSound();
  const reducedMotion = usePrefersReducedMotion();
  const [pulsing, setPulsing] = useState<readonly ArrivalChannel[]>([]);
  const [announcement, setAnnouncement] = useState<{ text: string; seq: number }>();

  // The latest inputs, read by the timer without restarting it on every poll.
  const latest = useRef({ web, ai, openOrderId, soundOn, now });
  latest.current = { web, ai, openOrderId, soundOn, now };
  const memory = useRef<ArrivalMemory>(initialMemory());
  const pulseTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const lookAgain = useRef(() => {
    const input = latest.current;
    const decision = look(memory.current, {
      now: input.now(),
      waiting: { WEB: input.web ?? NONE, AI_PHONE: input.ai },
      openOrderId: input.openOrderId,
    });
    memory.current = decision.memory;
    // A refused or missing speaker is fine: the marker stays on screen either way.
    if (decision.sound && input.soundOn) playChime();
    const pulse = [...new Set([...decision.arrived, ...decision.reminded])];
    if (pulse.length > 0) {
      setPulsing(pulse);
      clearTimeout(pulseTimer.current);
      pulseTimer.current = setTimeout(() => {
        setPulsing([]);
      }, PULSE_MS);
    }
    if (decision.arrived.length > 0) {
      const text = decision.arrived.map((channel) => ANNOUNCEMENT[channel]).join('. ');
      setAnnouncement((previous) => ({ text, seq: (previous?.seq ?? 0) + 1 }));
    }
  });

  // Every answered poll is a look; so is a tick, for reminders and a hub gone quiet.
  useEffect(() => {
    lookAgain.current();
  }, [web?.answeredAt, ai.answeredAt]);
  const anyWaiting = (web?.count ?? 0) > 0 || ai.count > 0;
  useEffect(() => {
    if (!anyWaiting) return;
    const timer = setInterval(() => {
      lookAgain.current();
    }, TICK_MS);
    return () => {
      clearInterval(timer);
    };
  }, [anyWaiting]);
  useEffect(
    () => () => {
      clearTimeout(pulseTimer.current);
    },
    [],
  );

  const markers: { channel: ArrivalChannel; count: number }[] = [];
  if (web !== undefined && web.count > 0) markers.push({ channel: 'WEB', count: web.count });
  if (ai.count > 0) markers.push({ channel: 'AI_PHONE', count: ai.count });

  return (
    <>
      {markers.length > 0 && (
        <div className="pos-arrivals" role="group" aria-label="Orders waiting">
          {markers.map(({ channel, count }) => {
            const label = `${LABEL[channel].short} ${String(count)}`;
            const pulse = !reducedMotion && pulsing.includes(channel);
            return (
              <Button
                key={channel}
                variant="secondary"
                className={`pos-arrival pos-arrival-${channel === 'WEB' ? 'web' : 'ai'}${pulse ? ' pos-arrival-pulse' : ''}`}
                data-channel={channel}
                onClick={() => {
                  if (canOpen) {
                    onOpen(channel);
                    return;
                  }
                  toast.show({
                    kind: 'info',
                    id: 'pos-arrival-busy',
                    title: 'Finish this order first',
                    message: `Then press ${label} to see the ${LABEL[channel].spoken}.`,
                  });
                }}
              >
                {label}
                <span className="ui-sr-only">, {LABEL[channel].spoken}</span>
              </Button>
            );
          })}
        </div>
      )}
      {/* Always mounted, so a screen reader hears the first arrival too. */}
      <p className="ui-sr-only" role="status" aria-live="polite" data-testid="arrival-announcer">
        {announcement !== undefined && <span key={announcement.seq}>{announcement.text}</span>}
      </p>
    </>
  );
}

/** The terminal's switch for the arrival sound (start screen). */
export function ArrivalSoundSwitch() {
  const [on, setOn] = useArrivalSound();
  return (
    <div className="pos-arrival-sound">
      <Button
        variant="ghost"
        aria-pressed={on}
        onClick={() => {
          setOn(!on);
        }}
      >
        New order sound<span aria-hidden="true">: {on ? 'On' : 'Off'}</span>
      </Button>
    </div>
  );
}
