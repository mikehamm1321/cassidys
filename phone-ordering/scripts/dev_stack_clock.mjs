// Dev-stack preload (NOT product code): makes Date.now()/new Date() read DEV_CLOCK_AT (HH:MM,
// shop zone) at process start and run on from there, so the relay's own clock agrees with
// the hub's held clock (dev-hub-at.ts). performance.now() is untouched.
const at = process.env.DEV_CLOCK_AT;
const fixed = process.env.DEV_CLOCK_OFFSET_MS; // exact offset (ms), to match a running hub's clock
if (at || fixed) {
  const [h, m] = (at ?? '0:0').split(':').map(Number);
  const zone = process.env.DEV_HUB_TIME_ZONE ?? 'America/Los_Angeles';
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(new Date());
  const read = (t) => Number(parts.find((p) => p.type === t)?.value ?? '0');
  const shift = (h * 3600 + m * 60 - (read('hour') * 3600 + read('minute') * 60 + read('second'))) * 1000;
  const Real = Date;
  const offset = fixed !== undefined ? Number(fixed) : shift;
  class ShiftedDate extends Real {
    constructor(...a) { if (a.length === 0) super(Real.now() + offset); else super(...a); }
    static now() { return Real.now() + offset; }
  }
  globalThis.Date = ShiftedDate;
}
