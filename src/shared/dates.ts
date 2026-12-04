/** `YYYYMMDD` of an instant, the folder name of an extraction. UTC unless a time zone is given, for example `Europe/Madrid`. */
export function extractionDate(now: Date = new Date(), timeZone = "UTC"): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
  const part = (type: string) => parts.find(item => item.type === type)?.value ?? "";
  return `${part("year")}${part("month")}${part("day")}`;
}
