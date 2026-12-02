/** Cart line ids are made on the terminal (local-first): short, unique, stable for the order's life. */
export function newLineId(): string {
  return `l-${crypto.randomUUID().slice(0, 12)}`;
}
