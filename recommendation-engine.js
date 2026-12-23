(function (root) {
  function plan({ dates, existing, history, tag, target, dailyMax, start, end, allowed = [], ignoreOverlap = false, classes, holiday, net, preferences = [] }) {
    const minute = t => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
    const time = n => `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`;
    const hits = (a, b) => a.date === b.date && minute(a.start) < minute(b.end) && minute(b.start) < minute(a.end);
    const selected = [];
    let remaining = target;
    const candidates = [];
    const byDate = new Map();
    const patterns = new Map();
    if (ignoreOverlap) {
      for (const h of history) {
        if (!h.end || (h.tag && h.tag !== tag)) continue;
        const day = new Date(`${h.date}T12:00:00`).getDay() || 7;
        const s = minute(h.start), until = minute(h.end);
        const key = `${day}/${s}/${until}`;
        if (!patterns.has(key)) {
          const rank = preferences.findIndex(p => p.day === day && p.start === s);
          patterns.set(key, { day, s, until, count: 0, rank: rank < 0 ? preferences.length : rank });
        }
        patterns.get(key).count++;
      }
    }
    const repeats = [];
    for (const date of dates) {
      if (holiday(date)) continue;
      const work = existing.filter(x => x.date === date);
      byDate.set(date, {
        work,
        used: work.filter(x => x.tag === tag).reduce((n, x) => n + net(x), 0),
        blocked: classes(date).map(x => ({ ...x, date }))
      });
      const day = new Date(`${date}T12:00:00`).getDay() || 7;
      for (const pattern of patterns.values()) {
        if (pattern.day !== day) continue;
        const s = Math.max(start, pattern.s), until = Math.min(end, pattern.until);
        if (s < until && net({ date, start: time(s), end: time(s + 1), tag }) > 0) {
          repeats.push({ ...pattern, date, s, until });
        }
      }
      for (let s = start; s < end; s += 15) {
        // A recommendation must begin with actual work, not a deducted meal.
        // Use the same tag-specific net calculation as the final duration.
        if (net({ date, start: time(s), end: time(s + 1), tag }) <= 0) continue;
        const score = history.reduce((sum, h) => sum + ((new Date(`${h.date}T12:00:00`).getDay() || 7) === day ? 4 : 0) + (Math.abs(minute(h.start) - s) < 60 ? 2 : 0), 0)
          + preferences.reduce((sum, p, i) => sum + (p.day === day && Math.abs(p.start - s) < 60 ? (preferences.length - i) / 10 : 0), 0);
        candidates.push({ date, s, score });
      }
    }
    candidates.sort((a, b) => b.score - a.score || a.date.localeCompare(b.date) || a.s - b.s);
    const findBlock = ({ date, s, until = end }, permitOverlap) => {
      const day = byDate.get(date);
      const budget = Math.min(remaining, dailyMax - day.used);
      if (budget <= 0) return null;
      const blocked = ignoreOverlap ? day.blocked : day.blocked.concat(
        day.work.filter(x => !permitOverlap || x.tag === tag || !allowed.includes(x.tag))
      );
      let best = null;
      for (let e = s + 1; e <= until; e++) {
        const item = { date, start: time(s), end: time(e), tag };
        if (blocked.some(x => hits(item, x))) break;
        const minutes = net(item);
        if (minutes > budget) break;
        if (minutes > 0 && (!best || minutes > best.minutes)) best = { ...item, minutes };
        if (minutes === budget) break;
      }
      return best;
    };
    const select = item => {
      const day = byDate.get(item.date);
      const overlapTags = [...new Set(day.work.filter(x => hits(item, x)).map(x => x.tag))];
      day.blocked.push(item);
      day.used += item.minutes;
      selected.push({ ...item, overlapTags });
      remaining -= item.minutes;
    };

    // With overlap ignored, reserve historical time slots before filling any shortfall.
    repeats.sort((a, b) => a.rank - b.rank || b.count - a.count || a.date.localeCompare(b.date) || a.s - b.s);
    for (const repeat of repeats) {
      if (remaining <= 0) break;
      const item = findBlock(repeat, false);
      if (item) select(item);
    }
    const passes = !ignoreOverlap && allowed.length ? [false, true] : [false];
    for (const permitOverlap of passes) {
      while (remaining > 0) {
        let longest = null;
        for (const c of candidates) {
          const best = findBlock(c, permitOverlap);
          if (best && (!longest || best.minutes > longest.minutes)) longest = best;
          if (longest && longest.minutes === Math.min(remaining, dailyMax)) break;
        }
        if (!longest) break;
        select(longest);
      }
    }
    return { items: selected.sort((a,b) => a.date.localeCompare(b.date) || a.start.localeCompare(b.start)), missing: remaining };
  }
  if (typeof module !== 'undefined') module.exports = { plan };
  else root.WorklogRecommendation = { plan };
})(typeof window === 'undefined' ? globalThis : window);
