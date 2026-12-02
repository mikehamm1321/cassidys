// Cassidy's Pizza: opening hours + open/closed status (Pacific time).
// Mirrors the hours copy: "Sun-Thurs 11am-10pm", "Fri-Sat 11am-11pm".
// Pure functions, no React. Same logic as prototype/js/cassidys.js.

export type DayIndex = 0 | 1 | 2 | 3 | 4 | 5 | 6; // 0 = Sunday

/** [opensHour, closesHour] in 24h time, per day. */
export const HOURS: Record<DayIndex, [number, number]> = {
  0: [11, 22],
  1: [11, 22],
  2: [11, 22],
  3: [11, 22],
  4: [11, 22],
  5: [11, 23],
  6: [11, 23],
};

/** Rows for the hours list. `days` drives the "today" highlight. Text is the existing copy. */
export const HOURS_ROWS: { days: DayIndex[]; label: string; time: string }[] = [
  { days: [0, 1, 2, 3, 4], label: "Sun-Thurs", time: "11am-10pm" },
  { days: [5, 6], label: "Fri-Sat", time: "11am-11pm" },
];

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export interface PacificNow {
  day: DayIndex;
  minutes: number; // minutes since midnight
}

export interface OpenStatus {
  state: "open" | "closed";
  text: string;
  today: DayIndex;
}

export function hourLabel(h: number): string {
  const suffix = h >= 12 ? "pm" : "am";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}${suffix}`;
}

export function pacificNow(date: Date = new Date()): PacificNow {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles",
    weekday: "short",
    hour: "numeric",
    minute: "numeric",
    hourCycle: "h23",
  }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return {
    day: DAY_NAMES.indexOf(get("weekday")) as DayIndex,
    minutes: Number(get("hour")) * 60 + Number(get("minute")),
  };
}

export function getOpenStatus(now: PacificNow): OpenStatus {
  const [opens, closes] = HOURS[now.day];
  if (now.minutes >= opens * 60 && now.minutes < closes * 60) {
    return { state: "open", text: `Open now · Closes ${hourLabel(closes)}`, today: now.day };
  }
  if (now.minutes < opens * 60) {
    return { state: "closed", text: `Closed now · Opens ${hourLabel(opens)}`, today: now.day };
  }
  const tomorrow = HOURS[((now.day + 1) % 7) as DayIndex];
  return {
    state: "closed",
    text: `Closed now · Opens ${hourLabel(tomorrow[0])} tomorrow`,
    today: now.day,
  };
}
