/**
 * The last check before an evidence bundle may leave the shop (SUPPORT_AGENTS.md §3 rule 5,
 * §4.2): the injected personal-data detector over every line and the whole text, and a
 * built-in secret net that cannot be switched off. A refusal says how many lines and which
 * sections, never the text.
 */

export type EvidenceSecretKind = 'integration-key' | 'stripe-key' | 'bearer-token' | 'auth-header';

const SECRET_LABEL: Record<EvidenceSecretKind, string> = {
  'integration-key': 'an integration key (cpk_…)',
  'stripe-key': 'a Stripe secret or restricted key',
  'bearer-token': 'a bearer token',
  'auth-header': 'an authorization or device-token header with a value',
};

/** What a removed or censored value looks like: not a value. */
const PLACEHOLDER = /^["']?\[(?:redacted|[a-z ]+ removed)\]["']?$/i;

const SECRET_SHAPES: readonly { kind: EvidenceSecretKind; test: (text: string) => boolean }[] = [
  { kind: 'integration-key', test: (t) => /cpk_[A-Za-z0-9_-]{10,}/.test(t) },
  { kind: 'stripe-key', test: (t) => /(?:sk|rk)_(?:live|test)_/i.test(t) },
  { kind: 'bearer-token', test: (t) => /bearer\s+[A-Za-z0-9._~+/=-]{16,}/i.test(t) },
  {
    kind: 'auth-header',
    test: (t) => {
      const header = /(?:x-device-token|authorization)["']?\s*[:=]\s*("[^"]*"|'[^']*'|[^\s,;}]+)/gi;
      for (const m of t.matchAll(header)) {
        const value = (m[1] ?? '').trim();
        const bare = value.replace(/^["']|["']$/g, '').trim();
        if (bare.length > 0 && !PLACEHOLDER.test(value)) return true;
      }
      return false;
    },
  },
];

/** The secret shapes `text` contains, in a fixed order. */
export function secretShapesIn(text: string): EvidenceSecretKind[] {
  return SECRET_SHAPES.filter((shape) => shape.test(text)).map((shape) => shape.kind);
}

export interface EvidenceBundleRefusal {
  /** Lines the detector or the secret net flagged (0 when only the whole text was flagged). */
  flaggedLines: number;
  /** Which sections they were in ("Header", "Incident", … or "(whole text)"). */
  sections: string[];
  /** The injected detector found something that looks like personal data. */
  personalData: boolean;
  secretKinds: EvidenceSecretKind[];
  /** The injected cleaner or detector failed (threw, or did not return what it should). */
  checkFailed: boolean;
}

/**
 * Thrown instead of returning a bundle. Carries counts and section names only: its message,
 * properties and JSON never contain the text that was flagged.
 */
export class EvidenceBundleRefused extends Error {
  override readonly name = 'EvidenceBundleRefused';
  readonly flaggedLines: number;
  readonly sections: readonly string[];
  readonly personalData: boolean;
  readonly secretKinds: readonly EvidenceSecretKind[];
  readonly checkFailed: boolean;

  constructor(refusal: EvidenceBundleRefusal) {
    super(refusalMessage(refusal));
    this.flaggedLines = refusal.flaggedLines;
    this.sections = [...refusal.sections];
    this.personalData = refusal.personalData;
    this.secretKinds = [...refusal.secretKinds];
    this.checkFailed = refusal.checkFailed;
  }
}

function refusalMessage(r: EvidenceBundleRefusal): string {
  const parts: string[] = [];
  if (r.checkFailed) parts.push('the cleaner or the personal-data check failed');
  if (r.personalData) parts.push('something still looks like personal data');
  if (r.secretKinds.length > 0)
    parts.push(`it contains ${r.secretKinds.map((k) => SECRET_LABEL[k]).join(', ')}`);
  const where =
    r.sections.length === 0
      ? ''
      : ` (${String(r.flaggedLines)} flagged line${r.flaggedLines === 1 ? '' : 's'} in ${r.sections.join(', ')})`;
  return `evidence bundle refused: ${parts.join('; ')}${where}`;
}

export interface GuardLine {
  section: string;
  text: string;
}

/**
 * Runs both checks over every line and over the whole text. Throws EvidenceBundleRefused if
 * anything is flagged; a detector that throws counts as flagged.
 */
export function guardBundle(
  lines: readonly GuardLine[],
  wholeText: string,
  hasPersonalData: (text: string) => boolean,
): void {
  const flaggedSections = new Set<string>();
  const kinds = new Set<EvidenceSecretKind>();
  let flaggedLines = 0;
  let personalData = false;
  let checkFailed = false;
  const detect = (text: string): boolean => {
    try {
      const answer: unknown = hasPersonalData(text);
      if (typeof answer !== 'boolean') {
        checkFailed = true;
        return true;
      }
      if (answer) personalData = true;
      return answer;
    } catch {
      checkFailed = true;
      return true;
    }
  };
  for (const line of lines) {
    const secrets = secretShapesIn(line.text);
    for (const kind of secrets) kinds.add(kind);
    const flagged = detect(line.text);
    if (flagged || secrets.length > 0) {
      flaggedLines += 1;
      flaggedSections.add(line.section);
    }
  }
  const wholeSecrets = secretShapesIn(wholeText);
  for (const kind of wholeSecrets) kinds.add(kind);
  const wholeFlagged = detect(wholeText);
  if ((wholeFlagged || wholeSecrets.length > 0) && flaggedSections.size === 0)
    flaggedSections.add('(whole text)');
  if (flaggedSections.size === 0) return;
  const order = (kind: EvidenceSecretKind) => SECRET_SHAPES.findIndex((s) => s.kind === kind);
  throw new EvidenceBundleRefused({
    flaggedLines,
    sections: [...flaggedSections],
    personalData,
    secretKinds: [...kinds].sort((a, b) => order(a) - order(b)),
    checkFailed,
  });
}
