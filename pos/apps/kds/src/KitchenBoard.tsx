import { useCallback, useEffect, useRef, useState } from 'react';
import { KitchenQueueSchema, type KitchenQueue, type KitchenTicket } from '@cassidys/contracts';
import { Button } from '@cassidys/ui';
import { feed, HubError, request, type Session } from './api';
import { readPending, savePending, type Pending } from './pending';
import { needsAck, Ticket } from './Ticket';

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
  const inFlight = useRef(false),
    generation = useRef(0),
    offset = useRef(0);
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
    } catch (e) {
      if (token !== generation.current) return;
      setOnline(false);
      setLoadError(e instanceof Error ? e.message : String(e));
    }
  }, [station]);
  useEffect(() => {
    setQueue(null);
    setOnline(false);
    setSelected('');
    if (!station) return;
    localStorage.setItem('cassidys.kds.station', station);
    void refresh();
    const connection = feed(
      station,
      () => {
        void refresh();
      },
      setLive,
    );
    const poll = setInterval(() => {
      void refresh();
    }, 10000);
    const tick = setInterval(() => {
      setNow(Date.now() + offset.current);
    }, 1000);
    return () => {
      generation.current++;
      connection.close();
      clearInterval(poll);
      clearInterval(tick);
    };
  }, [station, refresh]);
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
      void send({
        key: crypto.randomUUID(),
        station,
        number: ticket.order.displayNumber,
        command: { ticketId: ticket.id, expectedVersion: ticket.version, action },
      });
    },
    [online, pending, allowed, send, station],
  );
  const visible =
    queue?.tickets.filter((t) => (finished ? t.status === 'DONE' : t.status !== 'DONE')) ?? [];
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
      } else if (event.key === 'Enter' && !finished && visible[index]?.status !== 'CANCELLED') {
        if (event.target instanceof HTMLElement && event.target.closest('button')) return;
        event.preventDefault();
        // A changed ticket is acknowledged first (R-08): Enter means "Got it" there.
        const current = visible[index];
        if (current) act(current, needsAck(current) ? 'START' : 'BUMP');
      } else if (event.key.toLowerCase() === 'r' && finished && visible[index]) {
        event.preventDefault();
        act(visible[index], 'RECALL');
      }
    };
    window.addEventListener('keydown', keydown);
    return () => {
      window.removeEventListener('keydown', keydown);
    };
  }, [visible, selectedId, finished, act]);
  return (
    <main>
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
        <span role="status">
          {online
            ? live
              ? 'Hub connected · live'
              : 'Hub connected · polling every 10s'
            : 'Hub unavailable · actions held'}
        </span>
      </div>
      <p className="kds-help">
        Arrows select · Enter bumps active ticket · R recalls selected finished ticket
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
            {pending.command.action} #{pending.number} awaiting confirmation.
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
      <div className="kds-tickets">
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
    </main>
  );
}
