import { useId } from "react";

/**
 * The "Est. 1975" seal used on the Home hero and the About page.
 * Matches the prototype markup exactly; styles live in cassidys.css (.cp-stamp*).
 * `className` positions it, e.g. "cp-hero__stamp" or "cp-quality__stamp".
 * The SVG is decorative; the real text "Est. 1975" is kept in the DOM for
 * screen readers and crawlers (the old About page showed it as visible text).
 */
export function Stamp({ className }: { className: string }) {
  const ringId = `cp-ring-${useId().replace(/:/g, "")}`;
  return (
    <div className={className}>
      <svg className="cp-stamp" viewBox="0 0 200 200" aria-hidden="true" focusable="false">
        <defs>
          <path id={ringId} d="M100,100 m-72,0 a72,72 0 1,1 144,0 a72,72 0 1,1 -144,0" />
        </defs>
        <circle className="cp-stamp__bg" cx="100" cy="100" r="99" />
        <circle className="cp-stamp__ring" cx="100" cy="100" r="91" />
        <circle className="cp-stamp__ring" cx="100" cy="100" r="55" />
        <text className="cp-stamp__text">
          <textPath href={`#${ringId}`} textLength="448" lengthAdjust="spacing">
            {"CASSIDY'S PIZZA • WATSONVILLE, CA • "}
          </textPath>
        </text>
        <text className="cp-stamp__est" x="100" y="88" textAnchor="middle">
          EST.
        </text>
        <text className="cp-stamp__year" x="100" y="126" textAnchor="middle">
          1975
        </text>
      </svg>
      <span className="cp-sr-only">Est. 1975</span>
    </div>
  );
}
