// Pure time and date helpers. No DOM, no app state.
// The city-time functions take the IANA time zone explicitly; app.js wraps
// them with the selected city's zone so call sites stay unchanged.

export function minutesToHHMM(mins) {
  const h = String(Math.floor(mins / 60)).padStart(2, '0');
  const m = String(mins % 60).padStart(2, '0');
  return `${h}:${m}`;
}

// All dates and times in the app are the city's local time, wherever the browser is
const timeFormats = {};
export function timeFormat(timeZone) {
  return timeFormats[timeZone] ??= new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
  });
}

export function toCityTimeIn(date, timeZone) {
  const p = Object.fromEntries(timeFormat(timeZone).formatToParts(date).map(x => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, mins: Number(p.hour) * 60 + Number(p.minute) };
}

export function fromCityTimeIn(day, mins, timeZone) {
  const wall = Date.parse(`${day}T00:00Z`) + mins * 60000;
  let t = wall;
  for (let i = 0; i < 2; i++) { // second pass settles days when the clocks change
    const b = toCityTimeIn(new Date(t), timeZone);
    t += wall - (Date.parse(`${b.day}T00:00Z`) + b.mins * 60000);
  }
  // DST gap: the requested wall time never occurs (e.g. 02:30 on spring-forward
  // day), so the iteration lands beside it. Walk to the nearest instant whose
  // wall clock reaches the requested time, so calculation and display agree.
  const wallAt = t => {
    const b = toCityTimeIn(new Date(t), timeZone);
    return Date.parse(`${b.day}T00:00Z`) + b.mins * 60000;
  };
  if (wallAt(t) > wall) {
    const origin = t;
    for (let back = 1; back <= 180; back++) {
      const cand = origin - back * 60000;
      if (wallAt(cand) < wall) break;
      t = cand;
    }
  } else if (wallAt(t) < wall) {
    const origin = t;
    for (let fwd = 1; fwd <= 180; fwd++) {
      const cand = origin + fwd * 60000;
      if (wallAt(cand) >= wall) { t = cand; break; }
    }
  }
  return new Date(t);
}

// The opening-hours library reads dates in the browser's time zone, so hand it
// the city's clock time
export function wallDate(day, mins) {
  const [y, mo, d] = day.split('-').map(Number);
  return new Date(y, mo - 1, d, 0, mins);
}

// Calendar day helpers — days are 'YYYY-MM-DD' strings, calculated in UTC so
// the browser's time zone cannot shift them.
export function dayDate(day) { return new Date(`${day}T00:00Z`); }
export function dayText(day, options) { return dayDate(day).toLocaleDateString('en-US', { timeZone: 'UTC', ...options }); }
export function addDays(day, count) { return new Date(+dayDate(day) + count * 86400000).toISOString().slice(0, 10); }
// The same day in another month, or that month's last day if it's shorter
export function addMonths(day, count) {
  const [year, month, date] = day.split('-').map(Number);
  const lastDate = new Date(Date.UTC(year, month + count, 0)).getUTCDate();
  return new Date(Date.UTC(year, month - 1 + count, Math.min(date, lastDate))).toISOString().slice(0, 10);
}
export function weekday(day) { return (dayDate(day).getUTCDay() + 6) % 7; } // 0 is Monday
