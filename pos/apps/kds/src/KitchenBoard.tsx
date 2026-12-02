import { useCallback, useEffect, useRef, useState } from 'react';
import { KitchenQueueSchema, type KitchenQueue, type KitchenTicket } from '@cassidys/contracts';
import { Button } from '@cassidys/ui';
import { feed, HubError, request, type Session } from './api';
import { chimeAllowed, playChime, SOUND_KEY, ticketSound, ticketState, unlockAudio } from './chime';
import { scrollToNextRow, ticketsBelow } from './layout';
import { MoreBelow } from './MoreBelow';
import { readPending, savePending, type Pending } from './pending';
import { cancelUnseen, firstFired, needsAck, Ticket } from './Ticket';
import { ACTION_WORDS } from './wording';

/** "6:42:10 PM", in the shop's time zone when the hub gave one, else this device's. */
export function clockText(at: number, timeZone?: string): string {
  return new Date(at).toLocaleTimeString([], {
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
    ...(timeZone ? { timeZone } : {}),
  });
}

export function KitchenBoard({ session }: { session: Session }) {
  const [recovery] = useState(() => {
    try {
      return { pending: readPending(session.employee.id), error: '' };
    } catch (error) {
      return { pending: null, error: String(error) };
    }
  });
  const [pending, setPending] = useState<Pending | null>(recovery.pending);
  const [stations, setStations] = useState<{ id: string; name: string }[] | null>(null);
  const [station, setStation] = useState(
    recovery.pending?.station ?? localStorage.getItem('cassidys.kds.station') ?? '',
  );
  const [queue, setQueue] = useState<KitchenQueue | null>(null);
  const [error, setError] = useState(recovery.error);
  const [loadError, setLoadError] = useState('');
  const [online, setOnline] = useState(false),
    [live, setLive] = useState(false);
  const [finished, setFinished] = useState(false),
    [selected, setSelected] = useState('');
  const [busy, setBusy] = useState(false),
    [now, setNow] = useState(Date.now());
  // A frozen screen must look frozen: set when a refresh fails, cleared by the next good one.
  const [notUpdating, setNotUpdating] = useState(false),
    [lastGoodAt, setLastGoodAt] = useState<number | null>(null);
  const [soundOn, setSoundOn] = useState(() => localStorage.getItem(SOUND_KEY) !== 'off'),
    [soundReady, setSoundReady] = useState(false);
  const [below, setBelow] = useState(0);
  const inFlight = useRef(false),
    generation = useRef(0),
    offset = useRef(0),
    wasLive = useRef(false),
    seen = useRef<Map<string, string> | null>(null),
    recalled = useRef(new Set<string>()),
    lastChime = useRef<{ at: number | null }>({ at: null }),
    ticketsEl = useRef<HTMLDivElement>(null);
  const allowed = session.permissions.includes('KITCHEN_BUMP');
  const loadStations = useCallback(async () => {
    try {
      const result = await request<{ stations: { id: string; name: string }[] }>(
        'GET',
        '/v1/kitchen/stations',
      );
      setStations(result.stations);
      setLoadError('');
      setOnline(true);
      setStation((current) =>
        result.stations.some((s) => s.id === current) ? current : (result.stations[0]?.id ?? ''),
      );
    } catch (e) {
      setNotUpdating(true);
      setLoadError(e instanceof Error ? e.message : String(e));
    }
  }, []);
  useEffect(() => {
    void loadStations();
  }, [loadStations]);
  const refresh = useCallback(async () => {
    if (!station) return;
    const token = ++generation.current;
    try {
      const data = KitchenQueueSchema.parse(
        await request<unknown>('GET', `/v1/kitchen/tickets?station=${station}`),
      );
      if (token !== generation.current) return;
      offset.current = Date.parse(data.serverTime) - Date.now();
      setNow(Date.now() + offset.current);
      setQueue(data);
      setLoadError('');
      setOnline(true);
      setNotUpdating(false);
      setLastGoodAt(Date.now());
    } catch (e) {
      if (token !== generation.current) return;
      setOnline(false);
      setNotUpdating(true);
      setLoadError(e instanceof Error ? e.message : String(e));
    }
  }, [station]);
  useEffect(() => {
    setQueue(null);
    setOnline(false);
    setSelected('');
    // A new station is a first load again: nothing on it is "new", nothing chimes.
    seen.current = null;
    if (!station) return;
    localStorage.setItem('cassidys.kds.station', station);
    void refresh();
    const connection = feed(
      station,
      () => {
        void refresh();
      },
      (connected) => {
        setLive(connected);
        // The live link dropping is the earliest sign of trouble: check now, not in 10 s.
        if (!connected && wasLive.current) void refresh();
        wasLive.current = connected;
      },
    );
    const back = () => {
      void refresh();
    };
    window.addEventListener('online', back);
    const poll = setInterval(() => {
      void refresh();
    }, 10000);
    const tick = setInterval(() => {
      setNow(Date.now() + offset.current);
    }, 1000);
    return () => {
      generation.current++;
      connection.close();
      window.removeEventListener('online', back);
      wasLive.current = false;
      clearInterval(poll);
      clearInterval(tick);
    };
  }, [station, refresh]);
  // The sound for a ticket this screen has not seen before.
  useEffect(() => {
    if (!queue) return;
    const sound = ticketSound(seen.current, queue.tickets, recalled.current);
    seen.current = new Map([
      ...(seen.current ?? []),
      ...queue.tickets.map((t): [string, string] => [t.id, ticketState(t)]),
    ]);
    if (sound !== null && soundOn && chimeAllowed(lastChime.current, Date.now())) playChime(sound);
    // Only a new queue should chime; turning sound on or off must not.
  }, [queue]);
  // Browsers keep audio off until a touch: try now, and again on the first touch or key.
  useEffect(() => {
    if (!soundOn || soundReady) return;
    let active = true;
    const unlock = () => {
      void unlockAudio().then((ok) => {
        if (active && ok) setSoundReady(true);
      });
    };
    unlock();
    const events = ['pointerdown', 'keydown', 'touchstart'] as const;
    for (const event of events) window.addEventListener(event, unlock, { passive: true });
    return () => {
      active = false;
      for (const event of events) window.removeEventListener(event, unlock);
    };
  }, [soundOn, soundReady]);
  const send = useCallback(
    async (command: Pending) => {
      if (inFlight.current || !allowed || recovery.error) return;
      inFlight.current = true;
      setBusy(true);
      setError('');
      try {
        // Persistence must succeed before any POST. Keep this exact command until acknowledged.
        savePending(session.employee.id, command);
        setPending(command);
        await request('POST', '/v1/kitchen/events', command.command, command.key);
        savePending(session.employee.id, null);
        setPending(null);
        await refresh();
      } catch (e) {
        if (
          e instanceof HubError &&
          e.status >= 400 &&
          e.status < 500 &&
          ![401, 403, 408, 429].includes(e.status) &&
          e.code !== 'IDEMPOTENCY_IN_PROGRESS'
        ) {
          savePending(session.employee.id, null);
          setPending(null);
          await refresh();
        }
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        inFlight.current = false;
        setBusy(false);
      }
    },
    [allowed, recovery.error, session.employee.id, refresh],
  );
  const act = useCallback(
    (ticket: KitchenTicket, action: 'START' | 'BUMP' | 'RECALL') => {
      if (!online || pending || inFlight.current || !allowed) return;
      // A ticket brought back by this screen is not a new ticket: no chime for it.
      if (action === 'RECALL') recalled.current.add(ticket.id);
      void send({
        key: crypto.randomUUID(),
        station,
        number: ticket.order.displayNumber,
        command: { ticketId: ticket.id, expectedVersion: ticket.version, action },
      });
    },
    [online, pending, allowed, send, station],
  );
  // Finished: bumped, or cancelled and acknowledged. A cancelled ticket nobody has
  // acknowledged stays in Active, in its place (A3-07).
  const done = (t: KitchenTicket) =>
    t.status === 'DONE' || (t.status === 'CANCELLED' && !cancelUnseen(t));
  // Oldest first by first send, so an edited order keeps its place (A3-01). Stable: the hub's
  // order breaks ties.
  const visible = (queue?.tickets.filter((t) => done(t) === finished) ?? []).sort(
    (a, b) => Date.parse(firstFired(a)) - Date.parse(firstFired(b)),
  );
  const selectedId = visible.some((t) => t.id === selected) ? selected : visible[0]?.id;
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (
        event.repeat ||
        event.ctrlKey ||
        event.altKey ||
        event.metaKey ||
        (event.target instanceof HTMLElement &&
          event.target.closest('input,select,textarea,.kds-details,[contenteditable="true"]'))
      )
        return;
      const index = visible.findIndex((t) => t.id === selectedId);
      if (event.key.startsWith('Arrow') && visible.length) {
        event.preventDefault();
        const step = event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 1;
        const next = visible[(index + step + visible.length) % visible.length];
        if (next) {
          setSelected(next.id);
          document.getElementById(`kds-${next.id}`)?.focus();
        }
      } else if (event.key === 'Enter' && !finished && visible[index]) {
        if (event.target instanceof HTMLElement && event.target.closest('button')) return;
        event.preventDefault();
        // A changed (R-08) or cancelled ticket is acknowledged: Enter means "Got it" there.
        const current = visible[index];
        if (needsAck(current) || cancelUnseen(current)) act(current, 'START');
        else if (current.status !== 'CANCELLED') act(current, 'BUMP');
      } else if (event.key.toLowerCase() === 'r' && finished && visible[index]?.status === 'DONE') {
        event.preventDefault();
        act(visible[index], 'RECALL');
      }
    };
    window.addEventListener('keydown', keydown);
    return () => {
      window.removeEventListener('keydown', keydown);
    };
  }, [visible, selectedId, finished, act]);
  // How many cards are off the bottom of the screen (measured from the layout).
  const cardTops = () =>
    Array.from(ticketsEl.current?.children ?? []).map((c) => c.getBoundingClientRect().top);
  const shown = visible.length;
  useEffect(() => {
    const measure = () => {
      setBelow(ticketsBelow(cardTops(), window.innerHeight));
    };
    measure();
    window.addEventListener('scroll', measure, { passive: true });
    window.addEventListener('resize', measure);
    return () => {
      window.removeEventListener('scroll', measure);
      window.removeEventListener('resize', measure);
    };
  }, [shown, finished, notUpdating]);
  const toggleSound = () => {
    const next = !soundOn;
    localStorage.setItem(SOUND_KEY, next ? 'on' : 'off');
    setSoundOn(next);
  };
  return (
    <main>
      {notUpdating && (
        <div role="alert" className="kds-stale-banner">
          {lastGoodAt === null
            ? 'Not updating. Tickets may be missing. Check the hub.'
            : `Not updating since ${clockText(lastGoodAt, queue?.tickets.find((t) => t.timeZone)?.timeZone)}. Tickets may be missing. Check the hub.`}
        </div>
      )}
      <div className="kds-toolbar">
        <label>
          Station{' '}
          <select
            aria-label="Station"
            value={station}
            disabled={busy || pending !== null}
            onChange={(e) => {
              setStation(e.target.value);
            }}
          >
            {stations?.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </label>
        <Button
          onClick={() => {
            void (stations === null || stations.length === 0 ? loadStations() : refresh());
          }}
        >
          Refresh
        </Button>
        <Button
          aria-pressed={!finished}
          onClick={() => {
            setFinished(false);
          }}
        >
          Active
        </Button>
        <Button
          aria-pressed={finished}
          onClick={() => {
            setFinished(true);
          }}
        >
          Finished · last 24 hours
        </Button>
        <Button aria-pressed={soundOn} onClick={toggleSound}>
          {soundOn ? 'Sound: on' : 'Sound: off'}
        </Button>
        {soundOn && !soundReady && <strong>Tap anywhere to turn on sound</strong>}
        <span role="status">
          {online
            ? live
              ? 'Hub connected · live'
              : 'Hub connected · polling every 10s'
            : 'Hub unavailable · actions held'}
        </span>
      </div>
      <p className="kds-help">
        Arrows select · Enter bumps, or Got it on a changed or cancelled ticket · R recalls selected
        finished ticket
      </p>
      {!allowed && <p>Read only · your role cannot bump or recall tickets.</p>}
      {loadError && (
        <p role="alert" className="kds-error">
          {loadError}
        </p>
      )}
      {error && (
        <p role="alert" className="kds-error">
          {error}
        </p>
      )}
      {pending && (
        <section className="kds-pending" aria-label="Pending action">
          <strong>
            {ACTION_WORDS[pending.command.action]} #{pending.number} is waiting for the hub to
            confirm.
          </strong>
          <Button
            disabled={busy || !allowed}
            onClick={() => {
              void send(pending);
            }}
          >
            Retry pending action
          </Button>
        </section>
      )}
      {stations === null && <p>Loading stations…</p>}
      {stations?.length === 0 && (
        <p>No enabled kitchen stations. Ask a manager to configure routing.</p>
      )}
      {queue?.truncated && (
        <p role="alert">
          Partial queue: showing the first 500 tickets. All-day counts are partial; contact a
          manager.
        </p>
      )}
      {queue && (
        <aside aria-label="All-day counts">
          <strong>All day · active items</strong>
          {queue.allDay.map((item) => (
            <span key={item.label}>
              {item.quantity} × {item.label}
            </span>
          ))}
          {queue.allDay.length === 0 && <span>No active items</span>}
        </aside>
      )}
      {queue && visible.length === 0 && (
        <p>{finished ? 'No finished tickets in the last 24 hours.' : 'No active tickets.'}</p>
      )}
      <div ref={ticketsEl} className={`kds-tickets ${notUpdating ? 'kds-stale' : ''}`}>
        {visible.map((ticket) => (
          <Ticket
            key={ticket.id}
            ticket={ticket}
            now={now}
            selected={ticket.id === selectedId}
            select={() => {
              setSelected(ticket.id);
            }}
            allowed={allowed}
            disabled={!online || busy || pending !== null || !!recovery.error}
            action={(action) => {
              act(ticket, action);
            }}
          />
        ))}
      </div>
      <MoreBelow
        count={below}
        onPress={() => {
          const top = scrollToNextRow(cardTops(), window.innerHeight);
          if (top !== undefined) window.scrollBy({ top, behavior: 'smooth' });
        }}
      />
    </main>
  );
}
