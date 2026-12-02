export function age(fired: number, now: number, warn = 10, late = 20) {
  const minutes = Math.max(0, Math.floor((now - fired) / 60000));
  return {
    minutes,
    tone: minutes >= late ? 'late' : minutes >= warn ? 'waiting' : 'fresh',
    label: minutes >= late ? 'Late' : minutes >= warn ? 'Waiting' : 'Fresh',
  };
}
const positive = (value: unknown, fallback: number) =>
  Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : fallback;
export const WARN_MINUTES = positive(import.meta.env['VITE_KDS_WARN_MINUTES'], 10);
export const LATE_MINUTES = Math.max(
  WARN_MINUTES,
  positive(import.meta.env['VITE_KDS_LATE_MINUTES'], 20),
);
