import { useEffect, useState } from 'react';
import type { StatusState } from '@cassidys/ui';
import { getCardReader, type CardReaderStatus } from '../api';

export interface ReaderLight {
  state: StatusState;
  detail: string;
}

const OFF: ReaderLight = { state: 'unknown', detail: 'Card payments are not set up on this hub' };
const UNKNOWN: ReaderLight = {
  state: 'unknown',
  detail: 'Card reader status unavailable; check the hub connection',
};

const LIGHT: Readonly<Record<CardReaderStatus['state'], ReaderLight>> = {
  ONLINE: { state: 'ok', detail: 'Card reader ready' },
  BUSY: { state: 'ok', detail: 'Card reader is busy with a payment' },
  OFFLINE: { state: 'down', detail: 'Card reader offline: check its power and network' },
  UNKNOWN,
};

/** How often a terminal asks; the hub answers from a 15 s cache. */
const POLL_MS = 15_000;

/**
 * The header's Reader light (M6-T05d). Polls the hub while someone is signed in and the
 * hub takes cards; one request at a time, each with a timeout.
 */
export function useReaderHealth(active: boolean, cardPayments: boolean): ReaderLight {
  const [light, setLight] = useState<ReaderLight>(cardPayments ? UNKNOWN : OFF);
  useEffect(() => {
    if (!active || !cardPayments) {
      setLight(cardPayments ? UNKNOWN : OFF);
      return;
    }
    let cancelled = false,
      pending: AbortController | undefined;
    const probe = async () => {
      if (pending) return;
      const controller = new AbortController();
      pending = controller;
      const timeout = setTimeout(() => {
        controller.abort();
      }, 5000);
      try {
        const next = await getCardReader(controller.signal);
        if (!cancelled) setLight(LIGHT[next.state]);
      } catch {
        if (!cancelled) setLight(UNKNOWN);
      } finally {
        clearTimeout(timeout);
        pending = undefined;
      }
    };
    void probe();
    const timer = setInterval(() => {
      void probe();
    }, POLL_MS);
    return () => {
      cancelled = true;
      pending?.abort();
      clearInterval(timer);
    };
  }, [active, cardPayments]);
  return light;
}
