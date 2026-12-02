/** Lower-case words without accents or apostrophes ("O'Brien" → "obrien"). */
function words(name: string): string[] {
  return name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/['’]/g, '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 0);
}

/**
 * Whether the name an AI phone caller gave fits a customer on file (M7-T06): the first
 * word they said (two letters or more) is a whole word of the customer's name. A phone
 * number alone never attaches a customer; another household member may be calling.
 */
export function callerNameMatches(callerName: string | undefined, customerName: string): boolean {
  const first = words(callerName ?? '')[0];
  if (first === undefined || first.length < 2) return false;
  return words(customerName).includes(first);
}
