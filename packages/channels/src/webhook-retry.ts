// RFC 9110 section 5.6.7. Normalize obsolete dates to IMF-fixdate, then
// round-trip UTC fields to reject impossible dates and mismatched weekdays.
const weekdays = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const months = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
const imf = /^(\w{3}), (\d{2}) (\w{3}) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const rfc850 = /^(\w+), (\d{2})-(\w{3})-(\d{2}) (\d{2}:\d{2}:\d{2}) GMT$/;
const asctime = /^(\w{3}) (\w{3}) ( [1-9]|\d{2}) (\d{2}:\d{2}:\d{2}) (\d{4})$/;

function httpDate(value: string, now: number) {
  const short = rfc850.exec(value);
  const asc = asctime.exec(value);
  if (short) {
    const [, weekday, day, month, year, time] = short;
    if (!weekdays.includes(weekday!)) return;
    const limit = new Date(now);
    limit.setUTCFullYear(limit.getUTCFullYear() + 50);
    let fullYear = Math.floor(limit.getUTCFullYear() / 100) * 100 + Number(year);
    const [hour, minute, second] = time!.split(":").map(Number);
    if (
      Date.UTC(fullYear, months.indexOf(month!), Number(day), hour, minute, second) >
      limit.getTime()
    )
      fullYear -= 100;
    value = `${weekday!.slice(0, 3)}, ${day} ${month} ${fullYear} ${time} GMT`;
  } else if (asc) {
    const [, weekday, month, day, time, year] = asc;
    value = `${weekday}, ${day!.replace(" ", "0")} ${month} ${year} ${time} GMT`;
  }
  const fields = imf.exec(value);
  if (!fields) return;
  const [, , day, month, year, hour, minute, second] = fields;
  if (Number(year) < 1900) return;
  // Validate the leap second against its own weekday before rolling over.
  const leap = second === "60";
  if (leap && (hour !== "23" || minute !== "59")) return;
  if (leap) value = value.replace(/:60 GMT$/, ":59 GMT");
  const date = new Date(0);
  date.setUTCFullYear(Number(year), months.indexOf(month!), Number(day));
  date.setUTCHours(Number(hour), Number(minute), leap ? 59 : Number(second));
  return date.toUTCString() === value ? date.getTime() + (leap ? 1000 : 0) : undefined;
}

export const minRetryDelay = 60_000;
export const maxRetryDelay = 3_600_000;
export function retryAfter(value: string | null, now = Date.now()) {
  if (!value) return;
  const due = /^\d+$/.test(value) ? now + Number(value) * 1000 : httpDate(value, now);
  return due === undefined ? undefined : Math.min(now + maxRetryDelay, Math.max(now, due));
}
