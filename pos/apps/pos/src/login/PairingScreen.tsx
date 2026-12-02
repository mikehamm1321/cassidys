import { useEffect, useRef, useState } from 'react';
import { Button, Numpad, useToast } from '@cassidys/ui';
import { describeError, pairDevice } from '../api';

const CODE_LENGTH = 6;

export interface PairingScreenProps {
  onPaired: () => void;
  /** A code from the launcher link: tried once, without anyone typing. */
  linkCode?: string | undefined;
}

/**
 * First run on a terminal: trade a six-digit pairing code (from `pnpm hub:pair`
 * or a manager) for this device's token. Done once per terminal.
 */
export function PairingScreen({ onPaired, linkCode }: PairingScreenProps) {
  const toast = useToast();
  const [code, setCode] = useState('');
  const [name, setName] = useState('Terminal');
  const [error, setError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);

  const trimmedName = name.trim();
  const canPair = !busy && code.length === CODE_LENGTH && trimmedName !== '';

  const send = async (pairingCode: string) => {
    setBusy(true);
    setError(undefined);
    try {
      await pairDevice(pairingCode, trimmedName);
      toast.show({ kind: 'success', title: `Paired as ${trimmedName}` });
      onPaired();
    } catch (cause) {
      const message = describeError(cause);
      setError(message);
      setCode('');
      toast.show({ kind: 'error', title: 'Pairing failed', message });
      setBusy(false);
    }
  };
  const pair = async () => {
    if (canPair) await send(code);
  };
  // The launcher's code: once. If the hub refuses it, the screen is the usual one.
  const tried = useRef(false);
  useEffect(() => {
    if (linkCode === undefined || tried.current) return;
    tried.current = true;
    void send(linkCode);
    // Once per screen, with the code it was opened with.
  }, []);

  return (
    <section className="pos-screen pos-pairing" aria-labelledby="pos-pairing-title">
      <h1 id="pos-pairing-title" className="pos-title">
        Pair this terminal with the hub
      </h1>
      <p className="pos-muted">
        Run <code>pnpm hub:pair</code> on the hub, or ask a manager for a pairing code, and type the
        six digits here.
      </p>
      <label className="pos-field">
        <span className="pos-field-label">Name for this terminal</span>
        <input
          className="pos-input"
          value={name}
          maxLength={64}
          autoComplete="off"
          onChange={(event) => {
            setName(event.target.value);
          }}
        />
      </label>
      <Numpad
        label="Pairing code"
        displayLabel="Pairing code"
        value={code}
        maxLength={CODE_LENGTH}
        allowLeadingZeros
        keyboardAnywhere
        placeholder="······"
        disabled={busy}
        onChange={setCode}
        onEnter={() => {
          void pair();
        }}
        enterLabel="Pair"
      />
      {error !== undefined && (
        <p className="pos-banner pos-banner-error" role="alert">
          {error}
        </p>
      )}
      <div className="pos-actions">
        <Button
          variant="primary"
          size="lg"
          loading={busy}
          disabled={!canPair}
          onClick={() => {
            void pair();
          }}
        >
          Pair terminal
        </Button>
      </div>
    </section>
  );
}
