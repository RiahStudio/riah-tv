// Riah TV schedule. Pure functions only: the same lineup and the same clock give
// every viewer the same thing, so each browser works out what's on by itself and
// no server is needed. Node tests import this file too.
import { localParts, zonedEpoch, addDays } from './time.mjs';

export const TZ = 'America/Denver';
export const CARD = 20;          // "Up next" card before each program, seconds
export const HALF_HOUR = 1800;

// The daily grid, in Denver time. A channel day runs 6 AM to 6 AM.
export const GRID = [
  { id: 'morning',   name: 'Morning Classic Comedy', start: '06:00', pool: 'shorts' },
  { id: 'showcase',  name: 'Comedy Showcase',        start: '10:00', pool: 'comedy', features: 2 },
  { id: 'makers',    name: 'Makers & Oddities',      start: '14:00', pool: 'makers' },
  // Makers & Oddities is one hour (was three): its pool is mostly Méliès silents, and silents
  // are the first to be phased out (Captain, 2026-11-30). Cinema takes the time, with two features.
  { id: 'cinema',    name: 'Classic Comedy Cinema',  start: '15:00', pool: 'comedy', features: 2 },
  { id: 'mullet',    name: 'Captain Mullet',         start: '20:00', pool: 'shorts', special: 'captain-mullet-pilot' },
  { id: 'prime',     name: 'Prime Time Comedy',      start: '20:30', pool: 'comedy', features: 1 },
  { id: 'late',      name: 'Late Night',             start: '23:00', pool: 'late', features: 1 },
  { id: 'overnight', name: 'Overnight',              start: '02:00', pool: 'all', features: 1 },
];
const DAY_START = '06:00';

// ---------- deterministic randomness ----------
function hash(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
/**
 * True on the channel days inside a title's date window: lineup.json `airFrom` / `airUntil`
 * (YYYY-MM-DD, both days included; the desk's dates dial, like a holiday film or a premiere date).
 * A title with neither has no window.
 */
export function inDates(p, dateKey) {
  return !(p.airFrom && dateKey < p.airFrom) && !(p.airUntil && dateKey > p.airUntil);
}
/**
 * True on the days a title may air (inside its date window, see inDates). A title with `everyDays: n` (lineup.json) airs one day in n.
 * Its day is `restDay` when build-lineup.mjs set one (titles on one cycle each get their own day,
 * so they never compete for the same slot), else a day fixed by its id.
 */
export function restDayOk(p, dateKey) {
  if (!inDates(p, dateKey)) return false;
  if (!(p.everyDays > 1)) return true;
  const n = Math.floor(Date.UTC(+dateKey.slice(0, 4), +dateKey.slice(5, 7) - 1, +dateKey.slice(8, 10)) / 86400000);
  const day = Number.isInteger(p.restDay) ? p.restDay : hash(p.id);
  return n % p.everyDays === day % p.everyDays;
}
export function rng(seed) {
  let a = hash(String(seed));
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export function shuffle(list, rand) {
  const a = list.slice();
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

/** Weighted random order (Efraimidis–Spirakis): id -> place, heavier titles tend to come first. */
export function weightedRank(list, rand) {
  const keyed = list.map((p) => ({ id: p.id, k: -Math.log(1 - rand()) / (p.weight > 0 ? p.weight : 1) }));
  keyed.sort((a, b) => a.k - b.k);
  return new Map(keyed.map((x, i) => [x.id, i]));
}

// ---------- dates ----------
const ymd = ({ y, mo, d }) => `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
const hm = (s) => s.split(':').map(Number);

/** The channel day (6 AM to 6 AM Denver) an instant falls in. */
export function channelDate(epoch) {
  const l = localParts(epoch, TZ);
  const [h0, m0] = hm(DAY_START);
  const date = { y: l.y, mo: l.mo, d: l.d };
  return (l.h * 60 + l.mi < h0 * 60 + m0) ? addDays(date, -1) : date;
}

/** Block boundaries for a channel day, as epochs. Each block ends where the next begins. */
export function blockBounds(date) {
  const at = (t) => {
    const [h, m] = hm(t);
    const [h0] = hm(DAY_START);
    const d = h < h0 ? addDays(date, 1) : date; // after midnight belongs to the next calendar date
    return zonedEpoch(d.y, d.mo, d.d, h, m, TZ);
  };
  const starts = GRID.map((b) => at(b.start));
  const next = addDays(date, 1);
  const [h0, m0] = hm(DAY_START);
  const dayEnd = zonedEpoch(next.y, next.mo, next.d, h0, m0, TZ);
  const isFri = new Date(Date.UTC(date.y, date.mo - 1, date.d)).getUTCDay() === 5;
  return GRID.map((b, i) => {
    // Weekly isolated Comedy-Horror block (Captain, 2026-12-29: Friday late night only, comedy-first).
    const fridayLate = isFri && b.id === 'late'
      ? { name: 'Comedy-Horror Late Night', pool: 'comedy-horror', features: 2 }
      : {};
    return { ...b, ...fridayLate, startEpoch: starts[i], endEpoch: i + 1 < GRID.length ? starts[i + 1] : dayEnd };
  });
}

// ---------- building a block ----------
const FILLER_MAX = 8 * 60; // shorts this long or less can pad a gap
// Films under 6 minutes still play between shows, but stay off the schedule: no guide line and
// no up-next card, like the bits between shows on any channel (Captain, 2026-12-01: "I don't like
// seeing a 2 minute short on the schedule", then "I love the shorts, so leave them, just not
// anything under 6 minutes on the schedule").
export const LISTED_MIN = 6 * 60;
/** True for what the guide lists: specials, and programs of 6 minutes or more (never bumpers). */
export const listed = (it) => it.kind === 'special' || (it.kind === 'program' && !it.bumper && !it.show && (!it.parts || it.folded) && it.seconds >= LISTED_MIN);

// ---------- breaks: show, break, show (../PLAYLIST.md) ----------
// A title with break points (lineup.json `breaks`, seconds into the film on 10-second marks, found by
// tools/find-breaks.mjs) airs as segments with a break ("pod") between them, like a real playout
// playlist (Captain, 2026-12-09: "it goes chunk of show, promos and commercials, chunk of show").
// Each segment is a program item with `from` (where in the film it starts), `part`/`parts`, and the
// airing's `airStart`/`airEnd`. Each pod item carries `show` (the title coming back), `brk` (which
// break), `airStart`/`airEnd` and `resume` (when the show comes back). A title without break points
// airs whole, as before.
// A break runs 60 to 90 seconds, in 10-second steps: short, because until there are sponsor spots it's
// mostly "coming up" cards, and five cards in a row reads as filler, not a break.
export const POD_MIN = 60;
export const POD_MAX = 90;
const POD_CARDS = 3;             // at most three "coming up" cards in a break, each a different show

/** A title's break points that can be used: inside the film, on 10-second marks, in order. */
export function breaksOf(p) {
  if (!Array.isArray(p?.breaks)) return [];
  return p.breaks.filter((b) => Number.isInteger(b) && b % 10 === 0 && b > 0 && b < p.seconds).sort((a, b) => a - b);
}
/** How long break k (1, 2 ...) of this airing (the title's n-th today, from 0) runs. Depends on nothing else. */
export function podSeconds(p, dateKey, n, k) {
  const steps = (POD_MAX - POD_MIN) / 10 + 1;
  return POD_MIN + 10 * Math.floor(rng(`pod|${dateKey}|${p.id}|${n}|${k}`)() * steps);
}
/** A title's air time: the film plus its breaks. The block fill uses this. */
export function airSeconds(p, dateKey, n = 0) {
  return p.seconds + breaksOf(p).reduce((sum, _, i) => sum + podSeconds(p, dateKey, n, i + 1), 0);
}
/**
 * Folds each airing back into one show: its segments and breaks become one program item from the
 * start of part 1 to the end of the last part (`folded: true`). Everything else passes through. Every
 * outlet that lists shows (guides, up next, feeds) reads the schedule through this.
 */
export function foldAirings(items) {
  const out = [];
  const seen = new Set();
  for (const it of items) {
    if (it.airStart == null) { out.push(it); continue; }
    const id = it.show || it.id;
    const key = `${id}|${it.airStart}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ kind: 'program', id, start: it.airStart, end: it.airEnd, seconds: it.airEnd - it.airStart, block: it.block,
      airStart: it.airStart, airEnd: it.airEnd, parts: it.parts, folded: true });
  }
  return out;
}
/**
 * A drop-in (lineup.json `dropIn: { blocks, perWeek | perDay }`, set by tools/build-lineup.mjs from
 * the clip registry and Captain's dials in programming.json) stays out of every pool and airs only on
 * its own, at random minutes inside its blocks. With `perWeek` it airs on that many random nights of
 * each Monday-to-Sunday week; with `perDay: [lo, hi]` it airs lo to hi times every channel day, spread
 * across its blocks. "He Ghosted Me?" is the first (Captain, 2026-12-02: 3 nights a week; 2026-12-08:
 * "once or twice a day, and in the overnight slot"). Returns the epochs it starts at in this block on
 * this channel day, in order (empty on its days off).
 */
export function dropInTimes(p, block, dateKey) {
  const d = p.dropIn;
  if (!d || p.shelved || !inDates(p, dateKey)) return [];
  const blocks = d.blocks || [d.block];
  if (!blocks.includes(block.id)) return [];
  let count;
  if (d.perDay) {
    const [lo, hi] = Array.isArray(d.perDay) ? d.perDay : [d.perDay, d.perDay];
    count = lo + Math.floor(rng(`${p.id}|count|${dateKey}`)() * (hi - lo + 1));
  } else {
    const n = Math.floor(Date.UTC(+dateKey.slice(0, 4), +dateKey.slice(5, 7) - 1, +dateKey.slice(8, 10)) / 86400000) + 3;
    const nights = shuffle([0, 1, 2, 3, 4, 5, 6], rng(`${p.id}|week|${Math.floor(n / 7)}`)).slice(0, d.perWeek || 0);
    count = nights.includes(n % 7) ? 1 : 0;
  }
  // A drop-in with a set time (`at`, Denver "HH:MM") airs at exactly that minute on its days, once,
  // in whichever of its blocks holds the minute. The Up All Night Shopping bumper airs at 2:00 AM,
  // the first thing in Overnight (Captain, 2026-12-09: "it should play at exactly 2am every day").
  if (d.at) {
    if (!count) return [];
    const [h, m] = hm(d.at);
    const [h0, m0] = hm(DAY_START);
    const date = { y: +dateKey.slice(0, 4), mo: +dateKey.slice(5, 7), d: +dateKey.slice(8, 10) };
    const cal = h * 60 + m < h0 * 60 + m0 ? addDays(date, 1) : date; // after midnight is the next calendar date
    const at = zonedEpoch(cal.y, cal.mo, cal.d, h, m, TZ);
    return at >= block.startEpoch && at + p.seconds <= block.endEpoch ? [at] : [];
  }
  // A `between` drop-in puts each airing in a different block, in the first part of it (10% to 60%
  // in), so it still has room to wait for a show to end and two airings never bunch up.
  if (d.between) {
    const picked = shuffle([...blocks], rng(`${p.id}|${dateKey}|blocks`)).slice(0, count);
    if (!picked.includes(block.id)) return [];
    const len = block.endEpoch - block.startEpoch;
    const minutes = Math.floor((len * 0.5 - p.seconds) / 60);
    if (minutes < 0) return [];
    return [block.startEpoch + Math.ceil(len / 10) + Math.floor(rng(`${p.id}|${dateKey}|${block.id}|at`)() * (minutes + 1)) * 60];
  }
  // Each airing lands in one of its blocks; those in this block share it out in equal slices, one
  // airing at a random minute in each, so two never come back to back.
  const here = [];
  for (let i = 0; i < count; i++) {
    const b = blocks.length === 1 ? blocks[0] : blocks[Math.floor(rng(`${p.id}|${dateKey}|${i}|block`)() * blocks.length)];
    if (b === block.id) here.push(i);
  }
  const slice = Math.floor((block.endEpoch - block.startEpoch) / Math.max(here.length, 1));
  const out = [];
  here.forEach((i, j) => {
    // One airing may land anywhere in the block; with more, each keeps a tenth of its slice clear at both ends.
    const edge = here.length > 1 ? Math.ceil(slice / 10) : 0;
    const from = block.startEpoch + j * slice + edge;
    const minutes = Math.floor((slice - 2 * edge - p.seconds) / 60);
    if (minutes < 0) return;
    const seed = here.length === 1 && i === 0 ? `${p.id}|${dateKey}` : `${p.id}|${dateKey}|${i}`;
    out.push(from + Math.floor(rng(seed)() * (minutes + 1)) * 60);
  });
  return out;
}
// The Marx Brothers can air twice a day (Captain, 2026-12-01: "we can play the Marx Brothers even
// more often"), but never twice in the same 8 hours (PROGRAMMING.md ground rules).
const REPEAT_GAP = 8 * 60 * 60; // seconds, like every epoch here
// Encore Canned Applause never plays twice inside an hour, so the random draw can't stack them up.
export const LEAD_GAP = 60 * 60;
// A `between` drop-in never airs twice inside an hour.
export const DROP_GAP = 60 * 60;

/**
 * Fills [start, end) from the block's pool. `day` is shared across the day's
 * blocks so titles spread out: the least-played title today goes first, and
 * the two most recent titles never come straight back.
 */
export function buildBlock(lib, block, dateKey, day = newDayState()) {
  const rand = rng(`${dateKey}|${block.id}`);
  const items = [];
  let t = block.startEpoch;
  const end = block.endEpoch;
  const recent = day.recent;
  const plays = day.plays;
  // A title on a rest cycle (everyDays) airs once on its day, never twice.
  const once = new Set(lib.programs.filter((p) => p.everyDays > 1).map((p) => p.id));
  // A title allowed more than once a day (perDay: the Marx Brothers) comes back no sooner than
  // REPEAT_GAP after it last started.
  const lastAt = day.lastAt || (day.lastAt = new Map());
  const again = new Set(lib.programs.filter((p) => p.perDay > 1).map((p) => p.id));
  // A feature airs once a day unless it may air more (perDay). A drop-in splits its block into short
  // stretches, and a short stretch must not pull back a feature that already aired today.
  for (const p of lib.programs) if (p.kind === 'feature' && !(p.perDay > 1)) once.add(p.id);
  const seen = (id) => recent.includes(id) || (once.has(id) && plays.has(id))
    || (again.has(id) && lastAt.has(id) && t - lastAt.get(id) < REPEAT_GAP);
  const aired = (id) => { recent.push(id); if (recent.length > 2) recent.shift(); plays.set(id, (plays.get(id) || 0) + 1); };

  const push = (kind, seconds, extra) => {
    items.push({ kind, start: t, end: t + seconds, seconds, block: block.id, ...extra });
    t += seconds;
  };
  // A program with a Night Crew intro (lineup.bumpers, before: its id) gets the intro in place of
  // its up-next card; the intro ends on its own up-next card, so it does the same job.
  // A film under LISTED_MIN gets neither: it just plays.
  // About one listed show in ten also gets Encore Canned Applause (leadInFor). That show's own copy
  // (leadFor: its id) ends on its own up-next card, so it plays in place of the card; a lead-in
  // without leadFor plays in front of the card.
  // lead() counts it whenever the draw says yes; air() still leaves it out within LEAD_GAP of the
  // last one (the show gets its plain card), which can only make the stretch shorter, never run it
  // past its end.
  const drawn = (p) => leadInFor(lib, p, dateKey, plays.get(p.id) || 0);
  const lead = (p) => {
    if (introFor(lib, p.id)) return introFor(lib, p.id).seconds;
    if (p.seconds < LISTED_MIN) return 0;
    const li = drawn(p);
    return li?.leadFor ? Math.max(li.seconds, CARD) : CARD + (li?.seconds || 0);
  };
  // A title's air time today: the film plus its breaks (the same answer the airing below gives).
  const airTime = (p) => airSeconds(p, dateKey, plays.get(p.id) || 0);
  // One break: a promo whose minute has come (Forecast Everywhere, held for a break by the drop-in
  // loop below as day.promoWant), then "coming up" cards for shows later today (buildDay fills in
  // which shows) for the rest of the break's fixed length.
  const pushPod = (p, n, k, tag) => {
    const len = podSeconds(p, dateKey, n, k);
    const pod = { ...tag, brk: k, resume: t + len };
    let left = len;
    for (const [id, w] of day.promoWant || []) {
      if (w.taken || t < w.at || w.p.seconds + CARD > left) continue;
      w.taken = true;
      (day.dropAt || (day.dropAt = new Map())).set(id, t);
      push('program', w.p.seconds, { id, bumper: true, promo: true, ...pod });
      left -= w.p.seconds;
    }
    // The rest of the break is split evenly over up to POD_CARDS cards of at least CARD seconds.
    const cards = Math.max(1, Math.min(POD_CARDS, Math.floor(left / CARD)));
    const each = Math.floor(left / cards);
    for (let j = 0; j < cards; j++) push('card', j < cards - 1 ? each : left - each * (cards - 1), { next: null, later: true, ...pod });
  };
  // The film itself: whole, or part, break, part ... when it has break points.
  const pushFilm = (p) => {
    const bs = breaksOf(p);
    if (!bs.length) { push('program', p.seconds, { id: p.id }); return; }
    const n = plays.get(p.id) || 0;
    const tag = { airStart: t, airEnd: t + airSeconds(p, dateKey, n), parts: bs.length + 1 };
    const cuts = [0, ...bs, p.seconds];
    for (let k = 0; k < tag.parts; k++) {
      push('program', cuts[k + 1] - cuts[k], { id: p.id, from: cuts[k], part: k + 1, ...tag });
      if (k < tag.parts - 1) pushPod(p, n, k + 1, { show: p.id, ...tag });
    }
  };
  // A commercial that ends on a QR code (dropIn.last, set by tools/build-lineup.mjs) waits from its minute for the next real
  // movie or show and plays last before it, right in front of its up-next card, so the code goes over that show and nothing
  // else (Captain, 2027-01-01: "the commercials with QR codes would always go last in a commercial break", "only go over the
  // actual programs"). Never the same one on both sides of a show, nor twice in an hour. What finds no show today is left out.
  const spots = day.spots || (day.spots = []);
  const spotFor = (p, room) => (p.seconds < LISTED_MIN || introFor(lib, p.id) || drawn(p) ? null
    : spots.find((w) => t >= w.at && w.p.seconds <= room && !recent.includes(w.p.id) && w.p.dropIn.blocks.includes(block.id)
      && t - (day.dropAt?.get(w.p.id) ?? -Infinity) >= DROP_GAP));
  const playSpot = (w) => {
    spots.splice(spots.indexOf(w), 1);
    (day.dropAt || (day.dropAt = new Map())).set(w.p.id, t);
    push('program', w.p.seconds, { id: w.p.id });
    aired(w.p.id);
  };
  const air = (p) => {
    lastAt.set(p.id, t);
    const intro = introFor(lib, p.id);
    const li = !intro && drawn(p);
    const encore = li && t - (day.leadAt ?? -Infinity) >= LEAD_GAP;
    if (encore) { push('program', li.seconds, { id: li.id, bumper: true }); day.leadAt = t; }
    if (intro) push('program', intro.seconds, { id: intro.id, bumper: true });
    else if (p.seconds >= LISTED_MIN && !(encore && li.leadFor)) push('card', CARD, { next: p.id });
    pushFilm(p);
    aired(p.id);
  };

  const special = block.special && lib.specials.find((s) => s.id === block.special);
  if (special && special.seconds <= end - t) { push('special', special.seconds, { id: special.id }); aired(special.id); }

  // A fixed rank per block breaks ties, so the order changes day to day. The rank is a weighted
  // shuffle: a title with weight w (lineup.json, set by tools/build-lineup.mjs) comes up w times
  // as readily, so originals, then the Marx Brothers, then Chaplin get most of the slots, and
  // other silent films the fewest (Captain, 2026-11-30).
  // "Least played" counts in rounds of perDay, so a Marx film's first airing doesn't send it to
  // the back of the line: it stays level with the unplayed titles until its second. A perDay
  // title that hasn't aired yet today goes ahead of everything, so it's on every day.
  const rank = weightedRank(lib.programs, rand);
  const used = (p) => (p.perDay > 1 && !plays.has(p.id) ? -1 : Math.floor((plays.get(p.id) || 0) / (p.perDay || 1)));
  const best = (list) => list.reduce((x, y) => {
    const px = used(x), py = used(y);
    return py < px || (py === px && rank.get(y.id) < rank.get(x.id)) ? y : x;
  });
  // Shelved titles stay in the lineup for the record but have no pools, so they never air,
  // not even in the "all" block (Overnight aired Man with a Movie Camera before 2026-11-29).
  // Titles on a rest cycle (everyDays) sit out the days that aren't theirs.
  // A title Captain kept to certain blocks (onlyBlocks, from programming.json) sits out the rest.
  const onAir = lib.programs.filter((p) => p.pools.length && !p.shelved && !p.dropIn && restDayOk(p, dateKey)
    && (!p.onlyBlocks || p.onlyBlocks.includes(block.id)));
  // Comedy-horror titles stay isolated to the Friday Comedy-Horror Late Night block (Captain, 2026-12-29)
  // and never leak into Overnight ('all'), daytime blocks, or gap fillers.
  const horrorOnly = (p) => p.pools.length > 0 && p.pools.every((k) => k === 'comedy-horror');
  const pool = block.pool === 'all' ? onAir.filter((p) => !horrorOnly(p)) : onAir.filter((p) => p.pools.includes(block.pool));
  const fillers = onAir.filter((p) => (block.pool === 'comedy-horror'
    ? p.kind !== 'feature' && p.pools.includes('comedy-horror')
    : p.seconds <= FILLER_MAX && !horrorOnly(p) && (block.pool === 'all' || p.pools.includes(block.pool) || p.pools.includes('shorts'))));

  // Pads a gap with short programs, then an intermission card for what's left.
  const fillGap = (gap) => {
    const stop = t + gap;
    for (;;) {
      const fits = fillers.filter((p) => lead(p) + airTime(p) <= stop - t && !seen(p.id));
      if (!fits.length) break;
      air(best(fits));
    }
    if (stop > t) push('intermission', stop - t, {});
  };

  // Features start on :00 or :30 (their up-next card, or intro, begins on the mark).
  const padFor = (p) => (p.kind === 'feature' ? Math.ceil(t / HALF_HOUR) * HALF_HOUR - t : 0);
  let until = end;
  const fits = (p) => !seen(p.id) && padFor(p) + lead(p) + airTime(p) <= until - t;

  let features = 0;
  let lastFeatureEnd = -Infinity;
  // Fills [t, stop) as one stretch; the block's feature count carries across stretches.
  // With `after`, it stops at the first show boundary at or past that time (a `between` drop-in).
  const fill = (stop, after = Infinity) => {
    until = stop;
    while (until - t > 0 && t < after) {
      const ok = pool.filter(fits);
      if (!ok.length) { fillGap(until - t); break; }
      // Anchor the block with its features, spaced at least half an hour apart (back-to-back allowed in the 3-hour Comedy-Horror block).
      const wantFeature = features < (block.features || 0) && t - lastFeatureEnd >= (block.pool === 'comedy-horror' ? 0 : HALF_HOUR);
      const feats = ok.filter((p) => p.kind === 'feature');
      const shorts = ok.filter((p) => p.kind !== 'feature');
      const pick = wantFeature && feats.length ? best(feats) : best(shorts.length && (block.features || 0) > 0 ? shorts : ok);
      const pad = padFor(pick), spot = spotFor(pick, pick.kind === 'feature' ? pad : until - t - lead(pick) - airTime(pick));
      if (pad > (spot?.p.seconds || 0)) fillGap(pad - (spot?.p.seconds || 0));
      if (spot) playSpot(spot);
      air(pick);
      if (pick.kind === 'feature') { features++; lastFeatureEnd = t; }
    }
  };
  // Drop-ins tonight: the block fills up to each one's minute, it plays, and the fill carries on.
  const drawnTimes = lib.programs.flatMap((p) => dropInTimes(p, { ...block, endEpoch: end }, dateKey).map((at) => ({ p, at })))
    .sort((a, b) => a.at - b.at);
  const drops = drawnTimes.filter((d) => !d.p.dropIn.last);
  spots.push(...drawnTimes.filter((d) => d.p.dropIn.last));
  // A `between` drop-in (Forecast Everywhere, Captain 2026-12-09: "randomly between shows") doesn't
  // cut the block at its minute: the block fills as usual and it plays when the show running at its
  // minute ends, so features keep their :00 and :30 starts. It never comes back within an hour
  // (across blocks too), and it never pushes a fixed drop-in (He Ghosted Me?) off its minute.
  // A `between` drop-in that may play in breaks (dropIn.inBreaks, Forecast Everywhere) is held for
  // the first break at or after its minute while the show running at its minute airs; when that show
  // has no break after its minute, it plays between shows as before. Either way it airs once per
  // minute drawn, so its daily count and its hour's gap stay as its dials say.
  drops.forEach((d, i) => {
    if (d.p.dropIn.between) {
      const after = Math.max(d.at, (day.dropAt?.get(d.p.id) ?? -Infinity) + DROP_GAP);
      const fixedIdx = drops.findIndex((x, k) => k > i && !x.p.dropIn.between);
      const fixed = fixedIdx >= 0 ? drops[fixedIdx].at : end;
      const reserve = drops.slice(i, fixedIdx >= 0 ? fixedIdx : drops.length).reduce((n, x) => n + x.p.seconds, 0);
      const held = d.p.dropIn.inBreaks && { at: after, p: d.p, taken: false };
      if (held) (day.promoWant || (day.promoWant = new Map())).set(d.p.id, held);
      if (after > t) fill(Math.min(end, fixed) - reserve, after);
      // Never the same spot on both sides of one show: it waits for one more (Robot President Battle's
      // 7 a day beside Riah B-Roll's 3, 2026-12-31). Nothing else moves.
      if (!(held && held.taken) && recent.includes(d.p.id) && t < Math.min(end, fixed) - reserve) fill(Math.min(end, fixed) - reserve, t + 1);
      if (held) { day.promoWant.delete(d.p.id); if (held.taken) return; }
      if (t + d.p.seconds > Math.min(end, fixed)) return;
      (day.dropAt || (day.dropAt = new Map())).set(d.p.id, t);
    } else if (d.at > t) fill(d.at);
    if (t + d.p.seconds <= end) air(d.p);
  });
  fill(end);
  return items;
}

export function newDayState(prevId = null) {
  return { recent: [prevId], plays: new Map(), lastAt: new Map(), leadAt: -Infinity };
}

// ---------- days and lookups ----------
const dayCache = new Map();

/** Every item of one channel day, in order, back to back. */
export function buildDay(lib, date) {
  const key = ymd(date);
  const cached = dayCache.get(lib)?.get(key);
  if (cached) return cached;
  const items = [];
  const blocks = blockBounds(date);
  const state = newDayState();
  blocks.forEach((b, i) => {
    // A bumper for the next block's special takes the last seconds of this block,
    // so the special itself still starts exactly on its mark.
    const bump = blocks[i + 1]?.special && bumperFor(lib, blocks[i + 1].special);
    const end = bump ? b.endEpoch - bump.seconds : b.endEpoch;
    items.push(...buildBlock(lib, { ...b, endEpoch: end }, key, state));
    if (bump) items.push({ kind: 'program', start: end, end: b.endEpoch, seconds: bump.seconds, block: b.id, id: bump.id, bumper: true });
  });
  laterCards(items, key);
  carryCodes(items, lib.carry, lib);
  const day = { date: key, blocks, items };
  if (!dayCache.has(lib)) dayCache.set(lib, new Map());
  const m = dayCache.get(lib);
  m.set(key, day);
  if (m.size > 8) m.delete(m.keys().next().value);
  return day;
}

/**
 * Fills in the "coming up" cards in each break: listed shows later today (after the break, never the
 * show that's coming back), a different one on each card of a break, drawn from the next few. With
 * nothing later today (the last show of the night) the card just says the show is coming back.
 */
function laterCards(items, dateKey) {
  const shows = foldAirings(items).filter(listed);
  const pods = new Map();
  for (const it of items) if (it.kind === 'card' && it.later) {
    const k = `${it.show}|${it.airStart}|${it.brk}`;
    if (!pods.has(k)) pods.set(k, []);
    pods.get(k).push(it);
  }
  for (const [k, cards] of pods) {
    const { show, resume } = cards[0];
    const pick = shuffle(shows.filter((s) => s.start >= resume && s.id !== show).slice(0, 4), rng(`later|${dateKey}|${k}`));
    cards.forEach((c, j) => {
      const s = pick.length ? pick[j % pick.length] : null;
      c.next = s ? s.id : null;
      c.at = s ? s.start : null;
    });
  }
}

/**
 * After a commercial its QR code stays in the corner: through the up-next card, then the first seconds of the show (Captain,
 * 2026-12-31: "keep the QR code up over the bottom right-hand corner of the screen in the show for like 10-15 seconds").
 * Only over a movie or a show: never a short, one of our own spots or a promo (2027-01-01: "It would only go over the actual
 * programs"). buildBlock puts the commercial right in front of one.
 * `code` on an item is the commercial's id, `codeFor` how many seconds from the item's start. Another commercial brings its
 * own code. lineup.json `carry` has the codes and, in `on`, what each can go on (../stream/ad-codes.mjs).
 */
function carryCodes(items, carry, lib) {
  if (!carry) return;
  items.forEach((ad, i) => {
    const c = Object.hasOwn(carry.codes, ad.id || '') && carry.codes[ad.id];
    if (!c) return;
    const show = items.slice(i + 1, i + 3).find((it) => it.kind !== 'card');
    if (!show || show.kind !== 'program' || show.bumper || show.from || show.seconds < LISTED_MIN || lookup(lib, show.id)?.dropIn) return;
    for (let j = i + 1; items[j - 1] !== show; j++) {
      const it = items[j], card = it.kind === 'card';
      if (carry.all || c.on.includes(card ? `card-${it.next}` : it.id)) Object.assign(it, { code: ad.id, codeFor: card ? it.seconds : Math.min(carry.seconds, it.seconds) });
      if (!card) return;
    }
  });
}

/** Items overlapping [from, to), across channel days. */
export function itemsBetween(lib, from, to) {
  const out = [];
  let date = channelDate(from);
  for (let guard = 0; guard < 10; guard++) {
    const day = buildDay(lib, date);
    for (const it of day.items) if (it.end > from && it.start < to) out.push(it);
    if (!day.items.length || day.items[day.items.length - 1].end >= to) break;
    date = addDays(date, 1);
  }
  return out;
}

/** What's on at an instant, and how far into it we are. */
export function whatsOn(lib, epoch) {
  const day = buildDay(lib, channelDate(epoch));
  const item = day.items.find((it) => it.start <= epoch && epoch < it.end);
  const block = day.blocks.find((b) => b.id === item?.block);
  return item ? { item, offset: epoch - item.start, block } : null;
}

/** The program, special or bumper an item is about (cards point at what's next). */
export function lookup(lib, id) {
  return lib.programs.find((p) => p.id === id) || lib.specials.find((s) => s.id === id)
    || (lib.bumpers || []).find((b) => b.id === id) || null;
}

/** The on-air bumper (our own clip, lineup.bumpers) that leads into a special, if the special is in this lineup. */
export function bumperFor(lib, specialId) {
  if (!lib.specials.some((s) => s.id === specialId)) return null;
  return (lib.bumpers || []).find((b) => b.before === specialId) || null;
}

/** The on-air intro (a bumper whose `before` is a regular program) that plays in place of that program's card. */
export function introFor(lib, programId) {
  if (lib.specials.some((s) => s.id === programId)) return null;
  return (lib.bumpers || []).find((b) => b.before === programId) || null;
}

/**
 * The lead-in (a bumper with leadIn: its share, Encore Canned Applause) that plays before this airing
 * of a listed show, in front of the show's own up-next card, or null. Captain, 2026-12-02: "Maybe
 * every 10th movie or TV show at random, and just give different cards for each one ... whatever
 * episode is next." Never before a show with its own intro, a drop-in or a film under LISTED_MIN.
 * A lead-in with leadFor is one show's own copy (its up-next card names that show) and only plays
 * before that show. The draw depends only on the day, the show and how often it has aired today, so
 * every viewer gets the same answer.
 */
export function leadInFor(lib, p, dateKey, n = 0) {
  if (p.seconds < LISTED_MIN || p.dropIn || introFor(lib, p.id)) return null;
  const drawn = new Set();
  for (const b of lib.bumpers || []) {
    if (!b.leadIn || (b.leadFor && b.leadFor !== p.id)) continue;
    // Versions of one spot (leadGroup) share one draw, then each is equally likely to be the one that plays.
    if (b.leadGroup) { if (drawn.has(b.leadGroup)) continue; drawn.add(b.leadGroup); }
    if (rng(`${b.id}|${dateKey}|${p.id}|${n}`)() >= b.leadIn) continue;
    if (!b.leadGroup) return b;
    const versions = lib.bumpers.filter((x) => x.leadIn && x.leadGroup === b.leadGroup && (!x.leadFor || x.leadFor === p.id));
    return versions[Math.floor(rng(`${b.leadGroup}|which|${dateKey}|${p.id}|${n}`)() * versions.length)];
  }
  return null;
}

/** Listed shows overlapping [from, to), each airing folded into one item (what a guide lists). */
export function showsBetween(lib, from, to) {
  return foldAirings(itemsBetween(lib, from, to)).filter(listed);
}

/** The next listed shows after an instant (skips cards, bumpers, breaks and films under LISTED_MIN). */
export function nextShows(lib, epoch, count) {
  const out = [];
  for (const it of foldAirings(itemsBetween(lib, epoch, epoch + 12 * 3600))) {
    if (listed(it) && it.start > epoch) out.push(it);
    if (out.length >= count) break;
  }
  return out;
}

// ---------- music under silent films ----------
/**
 * Which song plays at an instant during a silent program, and where in it. Each film has its own songs in its own order
 * (lineup.json `score`, made by stream/silent-music.mjs), the same ones its stream file carries: "at song from rate level
 * fade" for each, on the film's own clock, so after a break the music carries on where the film does. `level` evens out
 * how loud the songs are. A film without songs of its own draws from the list, once per airing (keyed off airStart).
 */
export function musicAt(lib, item, epoch) {
  if (!lib.music?.length) return null;
  const own = lib.score?.cards && lib.score.films[item.id];
  if (own) {
    const t = (item.from || 0) + (epoch - item.start);
    const cues = own.split(';').map((c) => c.split(' ').map(Number));
    let n = 0;
    while (n + 1 < cues.length && cues[n + 1][0] <= t) n++;
    const [at, song, from, rate, level] = cues[n];
    const track = lib.music.find((m) => m.id === lib.score.tunes[song]);
    if (track) return { track, offset: from + (t - at) * rate, level };
  }
  const late = item.block === 'late' || item.block === 'overnight';
  // No spooky music, late night included (Captain, 2026-11-29: "horror type stuff we need to remove all of that").
  const moods = late ? ['gentle', 'upbeat', 'gentle', 'upbeat'] : ['upbeat', 'upbeat', 'gentle', 'upbeat'];
  const rand = rng(`music|${item.airStart ?? item.start}|${item.id}`);
  const byMood = Object.fromEntries(['upbeat', 'gentle', 'spooky'].map((m) => [m, shuffle(lib.music.filter((t) => t.mood === m), rand)]));
  const at = (item.from || 0) + (epoch - item.start); // the film's clock
  let t = 0;
  for (let i = 0; i < 500; i++) {
    const list = byMood[moods[i % moods.length]];
    const track = list.length ? list[Math.floor(i / moods.length) % list.length] : lib.music[i % lib.music.length];
    if (at < t + track.seconds) return { track, offset: at - t };
    t += track.seconds;
  }
  return null;
}
