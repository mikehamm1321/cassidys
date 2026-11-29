/**
 * An empty slot on the Overview tab. A later wave (audit R2, "Needs a look") puts its fixed
 * rules here: a short list of things worth checking (for example a kitchen time that ran
 * long, or refunds above the usual). It draws nothing until then; the Overview tab already
 * renders it in the right place, under the headline figures.
 */
export function OverviewNeedsALook(_props: { from: string; to: string }) {
  return null;
}
