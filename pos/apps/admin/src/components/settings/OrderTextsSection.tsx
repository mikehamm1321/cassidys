import type { OrderTextsProvider, OrderTextsSetting } from '@cassidys/contracts';
import { saveOrderTexts } from '../../api/store-settings';
import { SettingsChanged } from './SettingsChanged';
import { useSectionSave } from './useSectionSave';

/** The provider as the hub names it, in shop words. Never a key, an account or a number. */
const PROVIDER_TEXT: Record<OrderTextsProvider, string> = {
  NONE: 'None',
  FAKE: 'Test only (sends nothing to anyone)',
  TWILIO: 'Twilio',
};

/**
 * Order texts on or off (`customerMessages`; CUSTOMER_PRIVACY). Only the owner may switch
 * them on (`canSwitchOn`, checked again by the hub); anyone shown the section may switch
 * them off. The provider is set on the hub, so here it is only shown.
 */
export function OrderTextsSection({ settings }: { settings: OrderTextsSetting }) {
  const saving = useSectionSave('orderTexts', saveOrderTexts, () => undefined);
  const on = settings.value.enabled;

  const press = () => {
    if (saving.isBusy()) return;
    saving.reset();
    // One press, nothing typed: the revision is the one of the state on the screen.
    saving.save({ enabled: !on }, settings.revision);
  };

  return (
    <form
      className="section"
      aria-labelledby="settings-order-texts-title"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        press();
      }}
    >
      <h3 id="settings-order-texts-title">Order texts</h3>
      <p className="help">
        A text to the customer about their own order: its number, the amount and the shop. Never
        marketing.
      </p>
      <ul className="help">
        <li>Texts go only to customers who ticked the box for that order.</li>
        <li>Switching off stops new texts. Texts already queued still go out within minutes.</li>
        <li>Nothing is sent while no provider is configured.</li>
      </ul>
      {settings.source === 'UNREADABLE' && (
        <div className="banner banner-error" role="alert">
          The saved setting could not be read, so texts are off.
        </div>
      )}
      <p>
        <strong>{on ? 'Order texts are on.' : 'Order texts are off.'}</strong>
      </p>
      <p>
        Text provider on the hub: <strong>{PROVIDER_TEXT[settings.provider]}</strong>
      </p>
      {settings.provider === 'NONE' && (
        <p className="muted">No provider is configured, so no text is sent, even when on.</p>
      )}
      {saving.error !== undefined && (
        <div className="banner banner-error" role="alert">
          Not changed. {saving.error}
        </div>
      )}
      {saving.changed && <SettingsChanged busy={saving.busy} onReload={saving.reload} />}
      {saving.saved && (
        <div className="banner banner-ok" role="status">
          Saved. Order texts are {on ? 'on' : 'off'}.
        </div>
      )}
      {on || settings.canSwitchOn ? (
        <button
          type="submit"
          className={on ? 'btn' : 'btn btn-primary'}
          disabled={saving.busy || saving.changed}
        >
          {saving.busy ? 'Saving…' : on ? 'Switch texts off' : 'Switch texts on'}
        </button>
      ) : (
        <p className="muted">Only the owner can switch order texts on.</p>
      )}
    </form>
  );
}
