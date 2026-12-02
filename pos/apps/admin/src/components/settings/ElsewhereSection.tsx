/**
 * Where the shop's other settings live today, by name, so a manager looking here finds them.
 * Text only: those settings stay on the screens that use them. Checked against the code:
 * loyalty (LoyaltyTab), call transcripts (AiReviewTab; changing it needs CUSTOMER_PRIVACY,
 * which the owner and managers have), website orders and website delivery (the POS order
 * board's Web orders list, OnlineOrderingSwitch; ORDER_EDIT).
 */
export function ElsewhereSection() {
  return (
    <section className="section" aria-labelledby="settings-elsewhere-title">
      <h3 id="settings-elsewhere-title">Elsewhere</h3>
      <p className="help">These settings are kept on the screen that uses them:</p>
      <ul>
        <li>
          <strong>Loyalty</strong> (points per dollar, on or off): the Loyalty tab.
        </li>
        <li>
          <strong>Call transcripts</strong> (kept or not, and for how long): the AI calls tab. Only
          the owner can switch them on or keep them longer; a manager can switch them off or shorten
          the time.
        </li>
        <li>
          <strong>Website orders and website delivery</strong> (pause or resume, take delivery or
          pickup only): on the POS, the order board&apos;s Web orders list.
        </li>
      </ul>
    </section>
  );
}
