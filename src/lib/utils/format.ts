export function formatReadingTime(minutes: number): string {
  const rounded = Math.round(minutes);
  return `${Math.floor(rounded / 60).toLocaleString('en-US')}h ${rounded % 60}m`;
}

export function formatTime(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(
    minutes % 60
  ).padStart(2, "0")}`;
}

let cachedMonthYearTz: string | undefined;
let monthYearFormat: Intl.DateTimeFormat | undefined;

export function formatMonthYear(date: Date): string {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (tz !== cachedMonthYearTz || monthYearFormat === undefined) {
    cachedMonthYearTz = tz;
    monthYearFormat = new Intl.DateTimeFormat("en-US", { month: "short", year: "numeric" });
  }
  return monthYearFormat.format(date);
}

// "Aug 2018 – Aug 2026 · 8.0 yrs" for the stat-card subtexts. Sub-year
// spans read in months, and a range within one calendar month collapses
// to that single month label.
export function formatDateRange(start: Date, end: Date): string {
  const startLabel = formatMonthYear(start);
  const endLabel = formatMonthYear(end);
  if (startLabel === endLabel) return startLabel;
  const years = (end.getTime() - start.getTime()) / (1000 * 60 * 60 * 24 * 365.25);
  const span =
    years >= 1
      ? `${years.toFixed(1)} yrs`
      : `${Math.max(1, Math.round(years * 12))} mos`;
  return `${startLabel} – ${endLabel} · ${span}`;
}
