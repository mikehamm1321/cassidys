import { useRef, useState } from 'react';
import { Modal } from './Modal';

interface SubmitLike {
  preventDefault(): void;
}

interface Props {
  /** Who was signed in, so a different person knows whose work this is. */
  name: string;
  busy: boolean;
  error: string | undefined;
  onPin: (pin: string) => void;
  onSignOut: () => void;
}

/**
 * Over the back office when the sign-in ran out (job 1, wave 25). The screen behind is inert
 * and dimmed nearly to black: the work is kept, the figures are not left readable. The PIN
 * field is cleared after every attempt, as on the sign-in screen.
 */
export function TimedOutDialog({ name, busy, error, onPin, onSignOut }: Props) {
  const [pin, setPin] = useState('');
  const field = useRef<HTMLInputElement>(null);
  const submit = (e: SubmitLike) => {
    e.preventDefault();
    const entered = pin;
    setPin('');
    onPin(entered);
  };
  return (
    <Modal
      title="Your sign-in timed out"
      description="Enter your PIN to carry on. Nothing you typed is lost."
      initialFocus={field}
      className="modal-timed-out"
    >
      <form className="timed-out-form" onSubmit={submit}>
        <p className="help">{name} was signed in.</p>
        <label className="field">
          <span className="field-label">PIN</span>
          <input
            ref={field}
            className="input input-pin"
            type="password"
            inputMode="numeric"
            pattern="\d{4,6}"
            maxLength={6}
            autoComplete="off"
            value={pin}
            onChange={(e) => {
              setPin(e.target.value.replace(/\D/g, ''));
            }}
            required
          />
        </label>
        {error !== undefined && (
          <p className="banner banner-error" role="alert">
            {error}
          </p>
        )}
        <div className="modal-actions">
          <button type="submit" className="btn btn-primary" disabled={busy || pin.length < 4}>
            {busy ? 'Signing in…' : 'Sign in'}
          </button>
          <button type="button" className="btn" onClick={onSignOut}>
            Sign out
          </button>
        </div>
      </form>
    </Modal>
  );
}
