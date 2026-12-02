/**
 * Risk R-07 (playbook CH-13): an allergy said on an AI phone call arrives as a note. Staff
 * check every AI order before sending it (Q-41); this makes an allergy impossible to miss
 * on that check. Words, not a diagnosis: anything that sounds like an allergy is flagged.
 */
const ALLERGY =
  /\b(allerg\w*|anaphyla\w*|epi-?pens?|celiac|coeliac|gluten|peanuts?|tree ?nuts?|nuts?|shellfish|sesame|lactose|dairy[- ]free|egg[- ]free)\b/i;

/** The notes that mention an allergy, as written. */
export function allergyMentions(notes: readonly (string | undefined)[]): string[] {
  return notes.filter((n): n is string => n !== undefined && ALLERGY.test(n));
}

export function AllergyNotice({ notes }: { notes: readonly (string | undefined)[] }) {
  const found = allergyMentions(notes);
  if (found.length === 0) return null;
  return (
    <section className="pos-banner pos-banner-warning" role="alert" aria-label="Allergy mentioned">
      <strong>Allergy mentioned on the call</strong>
      {found.map((note, i) => (
        <span key={i}>
          <br />“{note}”
        </span>
      ))}
      <br />
      <small>Confirm it with the caller and tell the kitchen before sending.</small>
    </section>
  );
}
