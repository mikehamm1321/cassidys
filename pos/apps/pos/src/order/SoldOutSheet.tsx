import { useMemo, useState } from 'react';
import type { MenuDocument, MenuItem } from '@cassidys/contracts';
import { Button, Sheet } from '@cassidys/ui';
import { setItemAvailability } from '../api/menu';
import { ApiError } from '../api/request';
import { menuView } from './menuView';

export interface SoldOutSheetProps {
  menu: MenuDocument;
  onClose: () => void;
  /** Called once after an answer with `changed: true` (not a no-op, not an error). */
  onChanged?: (() => void) | undefined;
  /** Injected for tests; the real call goes to the hub and is never queued. */
  setAvailability?: typeof setItemAvailability;
}

/** Plain words for each refusal; nothing changes on screen when one happens. */
function refusal(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 0 || error.code === 'NETWORK')
      return 'Cannot reach the hub. Nothing was changed. Try again when it is back.';
    if (error.status === 403) return 'Only an owner or manager can do this. Nothing was changed.';
    if (error.code === 'ITEM_NOT_FOUND')
      return 'That item is not on the published menu. Nothing was changed.';
    if (error.code === 'MENU_NOT_PUBLISHED')
      return 'The shop has no published menu yet. Nothing was changed.';
  }
  return 'Could not change that item. Nothing was changed. Try again.';
}

/**
 * "86": mark an item sold out, or bring it back, without leaving the order (M8-T08b). The hub
 * enforces the right (MENU_PUBLISH). After a real change `onChanged` asks the shell to fetch
 * the menu again; until the new menu arrives this sheet remembers the hub's answer.
 */
export function SoldOutSheet({
  menu,
  onClose,
  onChanged,
  setAvailability = setItemAvailability,
}: SoldOutSheetProps) {
  const view = useMemo(() => menuView(menu), [menu]);
  // Remembered only until the menu reloads: then the hub's menu is the truth.
  const [answers, setAnswers] = useState<{ menu: MenuDocument; byItem: Record<string, boolean> }>({
    menu,
    byItem: {},
  });
  const current = answers.menu === menu ? answers.byItem : {};
  const [confirming, setConfirming] = useState<MenuItem | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const isAvailable = (item: MenuItem) => current[item.id] ?? item.available;

  async function change(item: MenuItem, available: boolean) {
    if (busyId !== null) return;
    setMessage(null);
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setConfirming(null);
      setMessage('Cannot reach the hub. Nothing was changed. Try again when it is back.');
      return;
    }
    setBusyId(item.id);
    try {
      const res = await setAvailability(item.id, available);
      setAnswers((a) => ({
        menu,
        byItem: { ...(a.menu === menu ? a.byItem : {}), [item.id]: res.available },
      }));
      if (res.changed) onChanged?.();
      setMessage(
        res.available
          ? `${item.name} is back in stock.`
          : `${item.name} is sold out. It is no longer offered.`,
      );
    } catch (error) {
      setMessage(refusal(error));
    } finally {
      setBusyId(null);
      setConfirming(null);
    }
  }

  if (confirming !== null) {
    return (
      <Sheet
        open
        onClose={() => {
          setConfirming(null);
        }}
        title="Mark sold out"
        actions={
          <>
            <Button
              variant="secondary"
              size="lg"
              disabled={busyId !== null}
              onClick={() => {
                setConfirming(null);
              }}
            >
              Back
            </Button>
            <Button
              variant="danger"
              size="lg"
              loading={busyId !== null}
              onClick={() => {
                void change(confirming, false);
              }}
            >
              Mark sold out
            </Button>
          </>
        }
      >
        <p>
          Mark {confirming.name} sold out? It stops being offered here, on the phone line and on the
          website.
        </p>
      </Sheet>
    );
  }

  return (
    <Sheet
      open
      onClose={onClose}
      title="Sold out (86)"
      actions={
        <Button variant="secondary" size="lg" onClick={onClose}>
          Close
        </Button>
      }
    >
      {message !== null && (
        <p role="alert" className="pos-sheet-note">
          {message}
        </p>
      )}
      {view.categories.map((category) => (
        <section key={category.id} aria-label={category.name}>
          <h3>{category.name}</h3>
          <ul className="pos-soldout-list">
            {view.itemsIn(category.id).map((item) => {
              const available = isAvailable(item);
              return (
                <li key={item.id} className="pos-soldout-row">
                  <span>
                    {item.name}
                    {!available && <strong> Sold out</strong>}
                  </span>
                  {available ? (
                    <Button
                      variant="danger"
                      disabled={busyId !== null}
                      aria-label={`Mark ${item.name} sold out`}
                      onClick={() => {
                        setMessage(null);
                        setConfirming(item);
                      }}
                    >
                      Sold out
                    </Button>
                  ) : (
                    <Button
                      loading={busyId === item.id}
                      disabled={busyId !== null}
                      aria-label={`Put ${item.name} back in stock`}
                      onClick={() => {
                        void change(item, true);
                      }}
                    >
                      Back in stock
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </Sheet>
  );
}
