// Riah TV channel page. There is no server: this browser works out what's on from
// the clock and lineup.json (schedule.mjs), then plays it straight from where it
// lives (Internet Archive, Wikimedia Commons, or YouTube for Captain Mullet).
// The channel plays the moment the page opens, with sound when the browser allows it.
// A browser that blocks sound until the viewer interacts gets the picture muted and a
// small "Tap for sound" hint; their first tap, click or key on the player turns sound on.
// ?quiet=1 keeps it muted. TV mode (?tv=1, used by the Fire TV app) fills the screen
// and runs on the remote. See tv.js.
import * as schedule from './schedule.mjs';
// A page left open takes a newly published schedule in by itself (followTheTv), so these can change.
let { whatsOn, nextShows, showsBetween, lookup, musicAt, blockBounds, channelDate, GRID, TZ } = schedule;
import { addDays } from './time.mjs';
import { startTv } from './tv.js';

const VERSION = '0.7.35';
const RELEASED = '2027-01-01'; // v0.7.35: The QR commercial plays last in its break, and its code stays only over real movies and shows, with the product’s picture and the shake
const MAX_LAG = 6 * 3600;  // the furthest a viewer can pause or skip back behind live
const GUIDE_HOURS = 6;
// The guide grid's scale. 14 px a minute gives the shortest listed film (6 min) room for its title
// (Captain, 2026-12-05: "This should show the names. A lot of the names aren't there.").
const PX_PER_MIN = 14;
const LIST_PAGE = 12;
const DRIFT = 4;           // seconds off the clock before we seek back into sync
const STUCK = 20;          // seconds without progress before trying another copy

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};
const link = (href, text) => { const a = el('a', '', text); a.href = href; a.target = '_blank'; a.rel = 'noopener'; return a; };
// The channel's clock: this device's, put right by the stream's own (setClock), so a phone whose clock is off still sees
// what the TV shows.
let clockFix = 0;
const nowSec = () => Date.now() / 1000 + clockFix;
// The viewer's clock. It is live (lag 0) unless they paused or skipped back on the
// remote; the schedule always reads this clock, real-time checks read nowSec().
let lag = 0;
let pausedAt = null;
const viewNow = () => pausedAt ?? (nowSec() - lag);
const isPaused = () => pausedAt !== null;
const clockFmt = new Intl.DateTimeFormat([], { hour: 'numeric', minute: '2-digit' });
// True when the viewer's clock reads the same as the channel's (Mountain) clock.
const hm = (opts) => new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: 'numeric', hourCycle: 'h23', ...opts }).format(new Date());
const onMountainTime = () => { try { return hm({ timeZone: TZ }) === hm({}); } catch { return true; } };
const clock = (epoch) => clockFmt.format(new Date(epoch * 1000));
const mmss = (s) => { s = Math.max(0, Math.round(s)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
const runtime = (s) => (s >= 3600 ? `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min` : `${Math.max(1, Math.round(s / 60))} min`);
const setText = (e, text) => { if (e.textContent !== text) e.textContent = text; };
const blockName = (id) => GRID.find((b) => b.id === id)?.name || '';
const hostName = (url) => {
  const h = new URL(url).hostname;
  return h.endsWith('archive.org') ? 'Internet Archive' : h.endsWith('wikimedia.org') ? 'Wikimedia Commons' : h.endsWith('youtube.com') ? 'YouTube' : h;
};
const metaOf = (p) => [p.year, p.group, runtime(p.seconds), p.silent ? 'silent, with music' : null].filter(Boolean).join(' · ');

let lib = null;
let cur = null;            // { item, prog, block }
let curKey = null;
let soundOn = false;       // sound is playing (or about to) right now
let wantSound = false;     // the viewer's choice: on unless ?quiet=1 or they pressed Mute
let soundHeld = false;     // this browser refused sound until the viewer interacts
let soundOk = false;       // sound has played on this page, so the browser allows it
let soundGen = 0;          // bumps each time sound comes on, so old refusals are ignored
let listLimit = LIST_PAGE;
let tickCount = 0;

// ---------- the video ----------
const video = $('video');
const music = $('music');
let sources = [];
let srcIndex = 0;
let loadedFor = null;      // program id whose copy is in the video element
let lastProgress = 0;
let needsTap = false;

function quietVideo() { video.muted = true; video.volume = 0; }
quietVideo();

/**
 * Copies this browser can play, best first: phones and Save-Data get 480p or less. A `fromStream` copy is the TV's own file,
 * so it always goes first; its songs and small codes are in the picture, so a phone gets the 720 one unless it saves data.
 */
function pickSources(p) {
  const less = navigator.connection?.saveData, small = less || matchMedia('(max-width: 700px)').matches;
  const target = less ? 480 : !small ? 1080 : p.sources.some((s) => s.fromStream) ? 720 : 480;
  const fits = (s) => (s.height || 9999) <= target;
  return p.sources
    .filter((s) => video.canPlayType(s.type) !== '')
    .sort((a, b) => (!!b.fromStream - !!a.fromStream)
      || (a.original - b.original)
      || (fits(b) - fits(a))
      || (fits(a) ? (b.height || 0) - (a.height || 0) : (a.height || 0) - (b.height || 0)));
}

// Where in its file the item on now should be: a part after a break starts partway in
// (item.from), so the film's own clock is from + (now - start).
const filmClock = (it = cur.item) => (it.from || 0) + viewNow() - it.start;
let preloadFrom = 0;       // where a copy loaded ahead of time (during a card or break) should wait

function loadCopy(p) {
  const s = sources[srcIndex];
  setCaptions(p);
  loadedFor = p.id;
  lastProgress = nowSec();
  applySound();
  video.src = s.url;
  video.addEventListener('loadedmetadata', () => {
    if (cur?.prog?.id === p.id && cur.item.kind === 'program') { seekToClock(); tryPlay(video); }
    else video.currentTime = preloadFrom;
  }, { once: true });
}

function prepare(p, from = 0) {
  preloadFrom = from;
  if (!p || !p.sources) return;
  if (loadedFor === p.id) { if (video.readyState >= 1 && Math.abs(video.currentTime - from) > DRIFT) video.currentTime = from; return; }
  sources = pickSources(p);
  srcIndex = 0;
  if (sources.length) loadCopy(p, false);
}

// ---------- captions ----------
// One WebVTT per program in captions/ (made by tools/captions/). The video's own
// clock is the film's clock, so the cues line up after the seek to the live minute.
let captionsOn = false;
try { captionsOn = localStorage.getItem('riahtv-captions') === '1'; } catch { /* storage blocked */ }

function setCaptions(p) {
  const src = `captions/${encodeURIComponent(p.id)}.vtt`;
  if (video.querySelector('track')?.getAttribute('src') === src) return; // same film, another copy
  for (const t of video.querySelectorAll('track')) t.remove();
  const t = document.createElement('track');
  t.kind = 'captions';
  t.srclang = 'en';
  t.label = 'English';
  t.src = src;
  video.append(t);
  showCaptions();
}

function showCaptions() {
  for (const tt of video.textTracks) tt.mode = captionsOn ? 'showing' : 'hidden';
  const b = $('cc');
  setText($('cc-label'), captionsOn ? 'Captions off' : 'Captions on'); // tv.js shows this label too
  b.classList.toggle('is-on', captionsOn);
}

$('cc').addEventListener('click', () => {
  captionsOn = !captionsOn;
  try { localStorage.setItem('riahtv-captions', captionsOn ? '1' : '0'); } catch { /* storage blocked */ }
  showCaptions();
});
video.addEventListener('loadedmetadata', showCaptions); // a new copy can reset track modes
showCaptions();

function seekToClock() {
  const want = filmClock();
  const end = Number.isFinite(video.duration) ? video.duration - 0.5 : Infinity;
  video.currentTime = Math.max(0, Math.min(want, end));
}

function tryPlay(media) {
  if (isPaused()) return;
  const audible = media === music || !media.muted;
  const gen = soundGen;
  const p = media.play();
  if (p) p.then(() => { if (audible && soundOn) soundOk = true; }, (err) => {
    if (err.name !== 'NotAllowedError') return;
    if (audible) {
      // Sound isn't allowed yet: keep the picture going muted until the viewer interacts.
      if (gen === soundGen) holdSound();
      if (media === video) tryPlay(video);
    } else if (media === video) askForTap(); // not even muted playback: show the play button
  });
}

video.addEventListener('timeupdate', () => { if (!video.paused) lastProgress = nowSec(); });
// Still downloading or just finished a seek: slow, not stuck.
for (const ev of ['progress', 'seeked']) video.addEventListener(ev, () => { lastProgress = nowSec(); });
video.addEventListener('playing', () => { lastProgress = nowSec(); needsTap = false; $('screen-start').hidden = true; });
video.addEventListener('error', () => {
  if (!cur || cur.item.kind !== 'program' || video.getAttribute('src') !== sources[srcIndex]?.url) return;
  nextCopy();
});

function nextCopy() {
  srcIndex++;
  if (srcIndex < sources.length) loadCopy(cur.prog, true);
  else rightBack(cur.prog, "This film won't play here right now.");
}

let ownPause = false;      // the page paused the video itself (not the viewer)
function stopVideo() {
  if (!video.paused) { ownPause = true; video.pause(); }
}

// ---------- Captain Mullet (YouTube) ----------
let ytApi = null;
let yt = null;
let ytReady = false;
let specialSince = 0;      // when Captain Mullet was asked to play, to spot a blocked start
const YT_PLAYING = 1, YT_BUFFERING = 3;

function loadYouTube() {
  if (ytApi) return ytApi;
  ytApi = new Promise((resolve) => {
    window.onYouTubeIframeAPIReady = () => resolve(window.YT);
    const s = document.createElement('script');
    s.src = 'https://www.youtube.com/iframe_api';
    s.onerror = () => resolve(null);
    document.head.append(s);
  });
  return ytApi;
}

async function playSpecial(item, sp) {
  stopVideo();
  showScreen(null);
  $('yt-wrap').hidden = false;
  const YT = await loadYouTube();
  if (cur?.item !== item) return;
  if (!YT) { rightBack(sp, "YouTube didn't load here.", sp.page); return; }
  const start = Math.max(0, Math.floor(viewNow() - item.start));
  specialSince = nowSec();
  if (!yt) {
    yt = new YT.Player('yt', {
      videoId: sp.youtube,
      playerVars: { autoplay: 1, mute: 1, controls: 0, playsinline: 1, rel: 0, start, fs: 0, iv_load_policy: 3, disablekb: 1 },
      events: {
        onReady: (e) => { ytReady = true; applySound(); if (cur?.item.kind === 'special' && !isPaused()) { e.target.seekTo(viewNow() - cur.item.start, true); e.target.playVideo(); } },
        onStateChange: (e) => { if (e.data === YT_PLAYING) { needsTap = false; $('screen-start').hidden = true; if ($('screen-label').textContent === 'Riah TV') showScreen(null); } },
        onError: () => { if (cur?.item.kind === 'special') rightBack(sp, "Captain Mullet won't play here right now.", sp.page); },
      },
    });
  } else if (ytReady) {
    yt.mute();
    yt.loadVideoById({ videoId: sp.youtube, startSeconds: start });
    applySound();
  }
}

function stopYouTube() {
  $('yt-wrap').hidden = true;
  if (yt && ytReady) yt.pauseVideo();
}

// ---------- music under silent films ----------
let musicFor = null;      // `${item.start}|${track.id}` now loaded
let musicSrc = 0;
let songLevel = 1;        // evens the songs out: some were made louder than others

/** Playing the TV's own file, which has the music in it. */
const hasMusic = () => !!(cur?.prog && loadedFor === cur.prog.id && sources[srcIndex]?.fromStream);

function syncMusic() {
  if (hasMusic() && cur.item.kind === 'program') {
    if (!music.paused) music.pause();
    musicFor = null;
    const now = cur.prog.silent && soundOn && !isPaused() ? musicAt(lib, cur.item, viewNow())?.track : null;
    if (now?.id !== credited) setMusicCredit(now);
    return;
  }
  const want = soundOn && !isPaused() && cur?.item.kind === 'program' && cur.prog?.silent;
  if (!want) {
    if (!music.paused) music.pause();
    setMusicCredit(null);
    return;
  }
  const m = musicAt(lib, cur.item, viewNow());
  if (!m) return;
  const key = `${cur.item.start}|${m.track.id}`;
  if (key !== musicFor) {
    musicFor = key;
    musicSrc = 0;
    songLevel = m.level ?? 1;
    loadMusic(m.track);
    setMusicCredit(m.track);
  } else if (music.readyState >= 1) {
    if (m.offset >= m.track.seconds - 0.2) return; // the song is over; the next one is a second away
    if (Math.abs(music.currentTime - m.offset) > DRIFT) music.currentTime = m.offset;
    if (music.paused) tryPlay(music);
  }
}

function loadMusic(track) {
  const playable = track.sources.filter((s) => music.canPlayType(s.type) !== '');
  const s = playable[musicSrc];
  if (!s) return;
  music.volume = MUSIC * vol * songLevel;
  music.src = s.url;
  music.addEventListener('loadedmetadata', () => {
    const n = cur && musicAt(lib, cur.item, viewNow());
    if (n && n.track.id === track.id && soundOn) music.currentTime = n.offset;
    else music.pause();
  }, { once: true });
  // preload="none" fetches nothing until play() or load(); play() here also counts as
  // part of the viewer's tap when this runs from the sound button (iOS needs that).
  music.load();
  tryPlay(music);
}
music.addEventListener('error', () => {
  const m = cur && musicAt(lib, cur.item, viewNow());
  if (m && musicFor === `${cur.item.start}|${m.track.id}`) { musicSrc++; loadMusic(m.track); }
});

let credited;
function setMusicCredit(track) {
  credited = track?.id;
  const p = $('music-credit');
  p.hidden = !track;
  p.replaceChildren();
  if (!track) return;
  p.append(`Music: ${track.title}, ${track.composer}. `, ...musicCredit(track));
}

/** A track's credit, linked to its page and to its licence. */
function musicCredit(track) {
  if (!track.credit) return [link(track.page, 'Public domain')];
  const lic = /(https?:\/\/creativecommons\.org[^\s)]*)/.exec(track.credit);
  const text = track.credit.replace(/\s*\(https?:[^)]*\)/, '').replace(/\s*https?:\S*/, '');
  const out = [link(track.page, text)];
  if (lic) out.push(' · ', link(lic[1], 'Licence'));
  return out;
}

// ---------- sound ----------
let ytCheck = 0;
const MUSIC = 0.8;         // the music under silent films sits a little under full volume
// The volume slider's level, 0 to 1, kept between visits. Mute doesn't change it, so Unmute
// comes back at the same level, as on YouTube.
let vol = 1;
try { const v = parseFloat(localStorage.getItem('riahtv-volume')); if (v > 0 && v <= 1) vol = v; } catch { /* storage blocked */ }

function applySound() {
  const silent = !!cur?.prog?.silent && !hasMusic();
  if (soundOn && cur?.item.kind === 'program' && !silent) { video.muted = false; video.volume = vol; }
  else quietVideo(); // a silent film in a copy without our music: the songs play beside it (syncMusic)
  if (yt && ytReady) {
    if (soundOn) { yt.unMute(); yt.setVolume(Math.round(vol * 100)); if (!soundOk) checkYouTubeSound(); }
    else yt.mute();
  }
  music.volume = MUSIC * vol * songLevel;
  syncMusic();
}

/** The speaker icon (loud, quiet or muted), its label, and the slider. */
function renderSound() {
  const b = $('sound');
  const label = soundOn ? 'Mute' : 'Unmute';
  setText($('sound-label'), label); // tools/sound-check.mjs reads this
  b.dataset.tip = `${label} (m)`;
  b.dataset.level = !soundOn ? 'off' : vol < 0.5 ? 'lo' : 'hi';
  b.classList.toggle('is-on', soundOn);
  const r = $('volume'), v = soundOn ? vol : 0;
  r.value = String(v);
  r.style.setProperty('--v', `${Math.round(v * 100)}%`);
  r.setAttribute('aria-valuetext', soundOn ? `${Math.round(vol * 100)}%` : 'Muted');
}

/** The slider (or the arrow keys) set the level; down to 0 mutes, and up from muted unmutes. */
function setVolume(v) {
  v = Math.round(Math.min(1, Math.max(0, v)) * 100) / 100;
  if (v > 0) {
    vol = v;
    try { localStorage.setItem('riahtv-volume', String(vol)); } catch { /* storage blocked */ }
  }
  if (v === 0 && soundOn) { wantSound = false; soundTo(false); }
  else if (v > 0 && !soundOn) { wantSound = true; soundTo(true); }
  else { applySound(); renderSound(); }
}
$('volume').addEventListener('input', (e) => setVolume(Number(e.target.value)));
renderSound();

// YouTube doesn't say when the browser refuses its sound: it stays muted or stops.
// Look a moment after unmuting, and if so carry on muted until the viewer interacts.
function checkYouTubeSound() {
  clearTimeout(ytCheck);
  const gen = soundGen;
  ytCheck = setTimeout(() => {
    if (!soundOn || gen !== soundGen || isPaused() || cur?.item.kind !== 'special' || !yt?.isMuted) return;
    const st = yt.getPlayerState();
    if (!yt.isMuted() && st === YT_PLAYING) { soundOk = true; return; }
    if (yt.isMuted() || st === 2) { holdSound(); yt.playVideo(); }
  }, 2000);
}

function setSound(on) {
  soundOn = on;
  if (on) { soundGen++; soundHeld = false; }
  if (on && vol === 0) vol = 0.5;
  renderSound();
  const b = $('sound');
  const hint = $('sound-hint'), hide = soundOn || !soundHeld || !wantSound;
  if (hide && document.activeElement === hint) b.focus(); // keep keyboard focus on the player controls
  hint.hidden = hide;
  setText($('sound-status'), hide ? '' : `Sound is off until you ${document.body.classList.contains('tv') ? 'press a button' : 'tap the picture'}.`);
  document.dispatchEvent(new CustomEvent('riahtv:sound', { detail: soundOn }));
  applySound();
}

/** The browser refused sound: play on muted and show the hint until the viewer interacts. */
function holdSound() {
  if (!soundOn) return;
  soundHeld = true;
  musicFor = null; // load the music again inside the viewer's tap
  setSound(false);
}

/** Sound on (or off) now, starting whatever is on inside the viewer's tap. */
function soundTo(on) {
  setSound(on);
  if (cur?.item.kind === 'program' && video.paused && $('screen').hidden) tryPlay(video);
  if (cur?.item.kind === 'special' && yt && ytReady && soundOn && !isPaused()) yt.playVideo();
}

function toggleSound() {
  wantSound = !soundOn;
  soundTo(wantSound);
}
$('sound').addEventListener('click', toggleSound);

// The first tap, click or key on the player turns sound on, unless the viewer pressed Mute.
// Only the player: a click anywhere else on the page never starts sound (Captain,
// 2026-12-05: "shouldn't start when I click on anything on the site. It should just be the
// player"). In TV mode the whole screen is the player.
// Only inside a real interaction: unmuting outside one makes the browser stop the video.
let autoSoundAt = -1e9;    // when that last happened, so the same click doesn't also pause
function soundOnFirstTouch(e) {
  if (!wantSound || soundOn || !lib) return;
  if (!document.body.classList.contains('tv') && !(e.target instanceof Element && e.target.closest('#player'))) return;
  if (navigator.userActivation) { if (!navigator.userActivation.isActive) return; }
  else if (e.type === 'pointerdown' && e.pointerType !== 'mouse') return; // a finger going down isn't a go-ahead yet; touchend is
  if (e.target instanceof Element && e.target.closest('#sound, #tv-sound')) return; // those buttons do it themselves
  const held = soundHeld;
  autoSoundAt = performance.now();
  soundTo(true);
  // On the TV the hint says "press any button for sound", so that press does only that.
  if (held && e.type === 'keydown' && document.body.classList.contains('tv')) { e.preventDefault(); e.stopImmediatePropagation(); }
}
for (const ev of ['pointerdown', 'pointerup', 'touchend', 'click', 'keydown']) window.addEventListener(ev, soundOnFirstTouch, true);

// Opened inside riahstudio.com/tv: Escape closes it there (its keys don't reach that page),
// and the Privacy link opens a new tab, so Close and Back always leave the channel.
if (window.parent !== window) {
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !document.body.classList.contains('tv')) window.parent.postMessage('riahtv:close', '*');
  });
  for (const a of document.querySelectorAll('a[href]:not([target])')) { a.target = '_blank'; a.rel = 'noopener'; }
}

function toggleFull() {
  const box = $('player');
  if (document.fullscreenElement) { document.exitFullscreen().catch(() => {}); return; }
  if (box.requestFullscreen) { box.requestFullscreen().catch(() => {}); return; }
  // iPhone can only make the video itself full screen, and only while a film is playing.
  if (video.webkitEnterFullscreen && cur?.item.kind === 'program' && !video.paused) {
    try { video.webkitEnterFullscreen(); } catch { /* not allowed right now */ }
  }
}
$('full').addEventListener('click', toggleFull);
document.addEventListener('fullscreenchange', () => {
  const full = document.fullscreenElement === $('player');
  setText($('full-label'), full ? 'Exit full screen' : 'Full screen');
  $('full').dataset.tip = full ? 'Exit full screen (f)' : 'Full screen (f)';
  wake();
});

// ---------- the full-frame card ----------
function showScreen(label, title, meta, href) {
  const s = $('screen');
  s.hidden = !label;
  if (!label) return;
  setText($('screen-label'), label);
  setText($('screen-title'), title || '');
  const m = $('screen-meta');
  m.replaceChildren(meta || '');
  m.hidden = !meta && !href;
  if (href) m.append(' ', link(href, `Watch on ${hostName(href)}`));
}

function askForTap() {
  needsTap = true;
  const s = $('screen');
  const ask = document.body.classList.contains('tv') ? 'Press Select on the remote to start.' : '';
  if (s.hidden) showScreen('Riah TV', cur?.prog?.title || 'Live now', ask);
  $('screen-start').hidden = false;
}
$('screen-start').addEventListener('click', () => {
  $('screen-start').hidden = true;
  needsTap = false;
  const on = whatsOn(lib, viewNow());
  if (on.item.kind === 'special' && yt && ytReady && cur?.item.start === on.item.start) {
    showScreen(null);
    specialSince = nowSec();
    yt.playVideo(); // inside the tap, so the browser allows it
    applySound();
    return;
  }
  // Not forced: when the copy is already loaded, play() runs inside this tap.
  enter(on, false);
});

function rightBack(p, why, href) {
  stopVideo();
  stopYouTube();
  const nx = nextShows(lib, viewNow(), 1)[0];
  const then = nx ? ` Next at ${clock(nx.start)}: ${lookup(lib, nx.id)?.title}.` : '';
  showScreen("We'll be right back", p?.title || '', `${why}${then}`, href || p?.page);
}

// ---------- what's on ----------
function enter(on, force) {
  const it = on.item;
  cur = { item: it, prog: it.id ? lookup(lib, it.id) : null, block: on.block };
  if (it.kind === 'card' || it.kind === 'intermission') {
    stopVideo();
    stopYouTube();
    const after = it.kind === 'card' ? null : nextShows(lib, it.start, 1)[0]; // the next listed show
    const nx = it.kind === 'card' ? lookup(lib, it.next) : lookup(lib, after?.id);
    // A card in a break names a show later today, and says the show we're in is coming back.
    const back = it.show && lookup(lib, it.show);
    if (back && nx) showScreen('Coming up later', nx.title, `${clock(it.at)} · ${back.title} is coming right back`);
    else if (back) showScreen("We'll be right back", back.title, 'After the break');
    else if (it.kind === 'card') showScreen('Up next', nx?.title, nx ? metaOf(nx) : '');
    else showScreen('Intermission', 'Riah TV', nx ? `Back with ${nx.title} at ${clock(after.start)}.` : '');
    // Load what actually plays next: after an intermission, a short may come before the listed show;
    // after a break, the show's next part, partway into its file.
    const first = whatsOn(lib, back ? it.resume : it.end)?.item;
    const p = first?.id && (first.kind === 'program' || first.kind === 'special') ? lookup(lib, first.id) : (back ? null : nx);
    if (p?.youtube) loadYouTube(); else prepare(p, first?.id === p?.id ? first.from || 0 : 0);
  } else if (it.kind === 'special') {
    playSpecial(it, cur.prog);
  } else {
    stopYouTube();
    showScreen(null);
    if (loadedFor === cur.prog.id && !force && sources[srcIndex] && !video.error) {
      lastProgress = nowSec();
      applySound();
      if (video.readyState >= 1) seekToClock();
      tryPlay(video); // before metadata too, so a tap on "Start watching" counts
    } else {
      sources = pickSources(cur.prog);
      srcIndex = 0;
      if (sources.length) { loadCopy(cur.prog, true); tryPlay(video); }
      else rightBack(cur.prog, "This browser can't play this film's format.");
    }
  }
  applySound();
}

function keepInSync() {
  if (!cur || needsTap || isPaused()) return;
  const want = filmClock();
  if (cur.item.kind === 'program' && $('screen').hidden) {
    if (video.readyState >= 1 && !video.seeking) {
      const end = Number.isFinite(video.duration) ? video.duration - 1 : Infinity;
      if (want < end && Math.abs(video.currentTime - want) > DRIFT) video.currentTime = want;
      if (video.paused && want < end) tryPlay(video);
    }
    if (!document.hidden && nowSec() - lastProgress > STUCK && !video.ended) nextCopy();
  }
  if (cur.item.kind === 'special' && yt && ytReady && yt.getCurrentTime && $('screen').hidden) {
    const st = yt.getPlayerState();
    const live = st === YT_PLAYING || st === YT_BUFFERING;
    // seekTo on a stopped YouTube player starts it, so only correct drift while it plays.
    if (live && want < yt.getDuration() - 1 && Math.abs(yt.getCurrentTime() - want) > DRIFT) yt.seekTo(want, true);
    if (!live && st !== 0 && !document.hidden && nowSec() - specialSince > 8) askForTap();
  }
}

// ---------- pause, skip and back to live (the TV remote) ----------
function pauseChannel() {
  if (isPaused() || !lib) return;
  pausedAt = viewNow();
  stopVideo();
  if (yt && ytReady) yt.pauseVideo();
  if (!music.paused) music.pause();
  tick();
}

/** Carry on from where the viewer paused, or move the viewer's clock by `shift` seconds. */
function resumeChannel(shift = 0) {
  if (!lib) return;
  const at = (pausedAt ?? viewNow()) + shift;
  pausedAt = null;
  lag = Math.min(MAX_LAG, Math.max(0, nowSec() - at));
  lastProgress = nowSec();
  needsTap = false;
  curKey = null; // re-enter what's on at the new time, even if it's the same program
  tick();
}
const togglePause = () => (isPaused() ? resumeChannel() : pauseChannel());
/** Move the viewer's clock; at the live edge (or as far back as it goes) nothing reloads. */
function skip(sec) {
  if (!lib) return;
  const next = Math.min(MAX_LAG, Math.max(0, nowSec() - ((pausedAt ?? viewNow()) + sec)));
  if (!isPaused() && Math.abs(next - lag) < 1) return;
  resumeChannel(sec);
}
const goLive = () => { if (isPaused() || lag >= 2) resumeChannel(Infinity); };

// The web player's Pause / Play (Captain, 2026-11-30: "doesn't have a pause function").
// Pause freezes the viewer's clock; Play carries on from that spot, and "Back to live"
// catches up. The big play button on the paused picture is there for a thumb on a phone.
$('pause').addEventListener('click', togglePause);
$('paused-play').addEventListener('click', () => {
  const hadFocus = document.activeElement === $('paused-play');
  resumeChannel();
  if (hadFocus) $('pause').focus({ preventScroll: true }); // the overlay hides; keep focus on the controls
});
$('golive').addEventListener('click', goLive);
// The iPhone's own full-screen player has its own pause; follow it instead of fighting it.
video.addEventListener('pause', () => {
  const mine = ownPause;
  ownPause = false;
  if (!mine && !isPaused() && !video.ended && video.webkitDisplayingFullscreen) pauseChannel();
});
video.addEventListener('play', () => { if (isPaused() && video.webkitDisplayingFullscreen) resumeChannel(); });

function renderPause(behind) {
  const paused = isPaused();
  setText($('pause-label'), paused ? 'Play' : 'Pause');
  $('pause').dataset.tip = paused ? 'Play (k)' : 'Pause (k)';
  $('pause').classList.toggle('is-paused', paused);
  $('player').classList.toggle('is-paused', paused);
  $('paused-play').hidden = !paused;
  // The LIVE chip: red at the live edge, grey when behind, and then a click goes back to live.
  const g = $('golive'), late = behind >= 2;
  g.classList.toggle('is-behind', late);
  if (late !== ('tip' in g.dataset)) {
    if (late) g.dataset.tip = 'Back to live'; else delete g.dataset.tip;
    g.setAttribute('aria-label', late ? 'Back to live' : 'Live');
  }
  const still = String(!late && !paused); // nothing to go back to
  if (g.getAttribute('aria-disabled') !== still) g.setAttribute('aria-disabled', still);
  if (wasPaused && !paused) wake();
  wasPaused = paused;
  const full = $('full'), can = canFull();
  if (full.getAttribute('aria-disabled') !== String(!can)) full.setAttribute('aria-disabled', String(!can));
}
let wasPaused = false;
/** The page can go full screen, or (iPhone) the film itself can, right now. */
const canFull = () => !!document.fullscreenElement || !!$('player').requestFullscreen
  || (!!video.webkitEnterFullscreen && cur?.item.kind === 'program' && !isPaused());

// ---------- the player bar: click, tap, keys and hiding (like YouTube, Netflix, Vimeo) ----------
const player = $('player');
let idleTimer = 0;
let clickTimer = 0;
let hitPointer = 'mouse';
let clickToggledAt = -1e9;
let mouseOnBar = false;
const hideBar = () => {
  if (isPaused()) return;
  if (mouseOnBar) { wake(); return; } // the mouse is resting on the bar
  player.classList.add('is-idle');
};
/** Show the bar, then fade it out after a rest while the picture plays. */
function wake(ms = 2600) {
  player.classList.remove('is-idle');
  clearTimeout(idleTimer);
  idleTimer = setTimeout(hideBar, ms);
}
$('pbar').addEventListener('pointerenter', (e) => { if (e.pointerType === 'mouse') mouseOnBar = true; });
$('pbar').addEventListener('pointerleave', () => { mouseOnBar = false; });
player.addEventListener('pointermove', (e) => { if (e.pointerType === 'mouse') wake(); });
player.addEventListener('pointerleave', (e) => {
  if (e.pointerType !== 'mouse') return;
  clearTimeout(idleTimer);
  idleTimer = setTimeout(hideBar, 300);
});
$('pbar').addEventListener('click', () => wake());
// A click on the picture plays or pauses, a double-click goes full screen. On a phone a tap
// shows or hides the bar instead, as on YouTube. The single click waits a beat so a
// double-click doesn't also pause.
const hit = $('hit');
hit.addEventListener('pointerdown', (e) => { hitPointer = e.pointerType || 'mouse'; });
hit.addEventListener('click', (e) => {
  if (hitPointer !== 'mouse') {
    if (player.classList.contains('is-idle') || isPaused()) wake(3200);
    else { clearTimeout(idleTimer); hideBar(); }
    return;
  }
  if (performance.now() - autoSoundAt < 1000) { wake(); return; } // that click turned the sound on
  clearTimeout(clickTimer);
  if (e.detail > 1) return;
  clickTimer = setTimeout(() => { togglePause(); clickToggledAt = performance.now(); wake(); }, 240);
});
hit.addEventListener('dblclick', () => {
  clearTimeout(clickTimer);
  if (performance.now() - clickToggledAt < 600) togglePause(); // a slow double-click: undo the pause
  toggleFull();
});

// Keys, as on YouTube: Space or K play/pause, M mute, F full screen, C captions, J and L or
// the arrows go back and forward, Up and Down change the volume. Not in TV mode (tv.js has
// the remote) and never while typing.
document.addEventListener('keydown', (e) => {
  if (!lib || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || document.body.classList.contains('tv')) return;
  const t = e.target instanceof Element ? e.target : null;
  if (t?.closest('input:not(#volume), textarea, select, [contenteditable]')) return;
  const inPlayer = !!t?.closest('#player');
  const free = !t || t === document.body || t === document.documentElement || inPlayer; // not on another part of the page
  if (!free) return; // a guide link or the timeline has the focus: its keys are its own
  if (!inPlayer) { const r = player.getBoundingClientRect(); if (r.bottom < 40 || r.top > innerHeight - 40) return; } // scrolled away
  const onControl = !!t?.closest('button, a, summary, input');
  const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  if (e.repeat && k !== 'ArrowUp' && k !== 'ArrowDown') { if (k === ' ' && !onControl) e.preventDefault(); return; }
  switch (k) {
    case 'k': togglePause(); break;
    case ' ': if (onControl) return; togglePause(); break;
    case 'm': if (performance.now() - autoSoundAt < 500) break; toggleSound(); break; // that key already turned it on
    case 'f': toggleFull(); break;
    case 'c': $('cc').click(); break;
    case 'j': skip(-10); break;
    case 'l': skip(10); break;
    case 'ArrowLeft': if (t?.id === 'volume') return; skip(-5); break;
    case 'ArrowRight': if (t?.id === 'volume') return; skip(5); break;
    case 'ArrowUp': if (!inPlayer || t?.id === 'volume') return; setVolume(soundOn ? vol + 0.05 : vol); break;
    case 'ArrowDown': if (!inPlayer || t?.id === 'volume') return; if (soundOn) setVolume(vol - 0.05); break;
    default: return;
  }
  e.preventDefault();
  wake();
});

// ---------- Now card ----------
function renderNow(on) {
  const t = viewNow();
  const it = on.item;
  // Block names follow the Mountain clock, so "Overnight" at teatime elsewhere reads wrong.
  setText($('now-eyebrow'), onMountainTime() && on.block?.name ? `Now · ${on.block.name}` : 'Now on Riah TV');
  const credit = $('now-credit');
  let p = cur.prog;
  // A film with breaks runs from the start of its first part to the end of its last.
  let start = it.airStart ?? it.start, end = it.airEnd ?? it.end;
  if (it.show) {
    // In a break: the show we're in is coming back.
    p = lookup(lib, it.show);
    setText($('now-title'), p.title);
    setText($('now-meta'), `Break · back at ${clock(it.resume)}`);
    const pct = Math.min(100, Math.max(0, ((t - start) / (end - start)) * 100));
    $('bar-fill').style.width = `${pct}%`;
    $('bar').setAttribute('aria-valuenow', String(Math.round(pct)));
    setText($('now-ends'), `Ends ${clock(end)}`);
    setText($('now-left'), `Back in ${mmss(it.resume - t)}`);
    return;
  }
  if (it.kind === 'card' || it.kind === 'intermission') {
    const nxItem = nextShows(lib, it.start, 1)[0];
    p = nxItem && lookup(lib, nxItem.id);
    setText($('now-title'), p ? p.title : 'Riah TV');
    setText($('now-meta'), p ? (it.kind === 'card' ? `Up next · ${metaOf(p)}` : `Intermission · then ${metaOf(p)}`) : '');
    $('bar-fill').style.width = '0%';
    $('bar').setAttribute('aria-valuenow', '0');
    setText($('now-ends'), nxItem ? `Starts ${clock(nxItem.start)}` : '');
    setText($('now-left'), `${mmss(end - t)} to go`);
    if (credit.dataset.for !== '') { credit.dataset.for = ''; credit.replaceChildren(); }
    return;
  }
  setText($('now-title'), p.title);
  setText($('now-meta'), metaOf(p));
  const pct = Math.min(100, Math.max(0, ((t - start) / (end - start)) * 100));
  $('bar-fill').style.width = `${pct}%`;
  $('bar').setAttribute('aria-valuenow', String(Math.round(pct)));
  setText($('now-ends'), `Ends ${clock(end)}`);
  setText($('now-left'), `${mmss(end - t)} left`);
  if (credit.dataset.for !== p.id) {
    credit.dataset.for = p.id;
    credit.replaceChildren();
    if (p.license) credit.append(`${p.credit}. `, link(p.license.url, 'Licence'), ' · ', link(p.page, hostName(p.page)));
    else if (p.rights?.basis === 'own-work') credit.append(`${p.credit}. `, link(p.page, hostName(p.page)));
    else credit.append('Public domain. ', link(p.page, `Source: ${hostName(p.page)}`));
  }
}

// ---------- a commercial's QR code ----------
// It stays in the lower right corner when the commercial is over, through the up-next card and the first seconds of the show
// (Captain, 2026-12-31), then shakes itself off the screen (2027-01-01). The TV stream has the same code in the same corner (../stream/ad-codes.mjs). On a phone, which can't
// scan its own screen, a tap opens the product's page.
let codeOut = 0;
function renderCode(it) {
  const left = it.code ? it.start + it.codeFor - viewNow() : 0, a = $('shop-code'), c = left > 0 && lib.carry?.codes[it.code];
  if (c && a.dataset.ad !== it.code) {
    a.dataset.ad = it.code;
    a.href = c.url;
    a.firstElementChild.src = `codes/${it.code}.png`;
    a.style.width = `${c.page.w}%`; a.style.right = `${c.page.right}%`; a.style.bottom = `${c.page.bottom}%`;
  }
  // Its last second is the way out; on the up-next card it just stays.
  if (c && left > 1.1) a.classList.remove('is-leaving');
  clearTimeout(codeOut);
  if (c && it.kind !== 'card' && left < 3 && !a.classList.contains('is-leaving')) codeOut = setTimeout(() => {
    a.style.setProperty('--u', `${a.parentElement.clientHeight / 720}px`);
    a.classList.add('is-leaving');
  }, Math.max(0, left - 1) * 1000);
  // The link can only be reached while the code is there.
  a.classList.toggle('is-on', !!c);
  a.tabIndex = c && !document.body.classList.contains('tv') ? 0 : -1;
  if (c) { a.setAttribute('aria-label', lookup(lib, it.code)?.title || ''); a.removeAttribute('aria-hidden'); }
  else a.setAttribute('aria-hidden', 'true');
}

// ---------- Up next ----------
// The "Captain Mullet airs every night" line under the list came off 2026-12-05 (Captain: "We can drop this").
function renderNext() {
  const t = viewNow();
  const ol = $('next-list');
  ol.replaceChildren();
  for (const it of nextShows(lib, t, 5)) {
    const p = lookup(lib, it.id);
    const li = el('li');
    if (it.kind === 'special') li.className = 'ours';
    li.append(el('span', 't', clock(it.start)));
    const what = el('span', 'what');
    what.append(el('strong', '', p.title), el('span', '', [p.year, runtime(p.seconds)].filter(Boolean).join(' · ')));
    li.append(what);
    ol.append(li);
  }
}

// ---------- program guide ----------
function renderGuide() {
  const t = viewNow();
  const from = t, to = t + GUIDE_HOURS * 3600;
  const progs = showsBetween(lib, from, to);
  const tzName = new Intl.DateTimeFormat([], { timeZoneName: 'short' }).formatToParts(new Date()).find((x) => x.type === 'timeZoneName')?.value || '';
  setText($('guide-note'), `Next ${GUIDE_HOURS} hours · ${tzName}`);

  // Phones: a list grouped by block, each block's name on its own row.
  const ol = $('guide-list');
  ol.replaceChildren();
  let lastBlock = null;
  for (const it of progs.slice(0, listLimit)) {
    const p = lookup(lib, it.id);
    if (it.block !== lastBlock) {
      const bName = blockBounds(channelDate(it.start)).find((b) => b.id === it.block)?.name || blockName(it.block);
      ol.append(el('li', 'block-name', bName));
      lastBlock = it.block;
    }
    const li = el('li');
    if (it.kind === 'special') li.classList.add('ours');
    if (it.start <= t && t < it.end) li.classList.add('is-now');
    li.append(el('span', 't', clock(it.start)));
    const what = el('span', 'what');
    what.append(el('strong', '', p.title), el('span', '', [p.year, runtime(p.seconds)].filter(Boolean).join(' · ')));
    li.append(what);
    ol.append(li);
  }
  const more = $('guide-more');
  more.hidden = progs.length <= listLimit;
  more.textContent = `Show more (${progs.length - listLimit} left)`;

  // Desktop: a timeline that scrolls sideways. Like the magazine's guide it opens on the half hour at
  // least ten minutes back, so the now line sits inside the grid and what already aired shows dimmed.
  const tl = $('timeline');
  const tlFrom = Math.floor((t - 600) / 1800) * 1800;
  const tlProgs = showsBetween(lib, tlFrom, to);
  const tlBlocks = [...blockBounds(channelDate(tlFrom)), ...blockBounds(addDays(channelDate(tlFrom), 1))].filter((b) => b.endEpoch > tlFrom && b.startEpoch < to);
  const scroll = tl.scrollLeft;
  tl.replaceChildren();
  const inner = el('div', 'tl-inner');
  const x = (epoch) => Math.max(0, ((epoch - tlFrom) / 60) * PX_PER_MIN);
  inner.style.width = `${x(to)}px`;
  for (let tk = tlFrom; tk < to; tk += 1800) {
    const tick = el('div', 'tl-tick', clock(tk));
    tick.style.left = `${x(tk)}px`;
    // The red now label sits on the ruler; a half-hour label it would cover stays quiet.
    if (x(tk) > x(t) - 104 && x(tk) < x(t) + 24) tick.classList.add('hush');
    inner.append(tick);
  }
  for (const b of tlBlocks) {
    const e = el('div', 'tl-block', b.name);
    e.style.left = `${x(b.startEpoch)}px`;
    e.style.width = `${x(Math.min(b.endEpoch, to)) - x(b.startEpoch)}px`;
    inner.append(e);
  }
  for (const it of tlProgs) {
    const p = lookup(lib, it.id);
    const left = x(it.start), width = x(Math.min(it.end, to)) - left;
    const e = el('div', 'tl-prog');
    e.style.left = `${left}px`;
    e.style.width = `${Math.max(2, width - 4)}px`;
    const label = `${p.title}, ${clock(it.start)} to ${clock(it.end)}`;
    e.title = label;
    // Every tile names its show; slim ones set the title smaller over more lines. Only a sliver cut
    // off at the grid's left edge is too small for words, and it is hatched.
    if (width < 44) { e.classList.add('narrow'); e.setAttribute('role', 'group'); e.setAttribute('aria-label', label); }
    else if (width < 160) e.classList.add('slim');
    if (it.kind === 'special') e.classList.add('ours');
    if (it.start <= t && t < it.end) e.classList.add('is-now');
    else if (it.end <= t) e.classList.add('past');
    e.append(el('b', '', p.title), el('small', '', `${clock(it.start)} · ${runtime(p.seconds)}`));
    inner.append(e);
  }
  const line = el('div', 'tl-now');
  line.style.left = `${x(t)}px`;
  line.dataset.t = clock(t);
  line.setAttribute('aria-hidden', 'true');
  inner.append(line);
  tl.append(inner);
  tl.scrollLeft = scroll;
}
$('guide-more').addEventListener('click', () => { listLimit += LIST_PAGE; renderGuide(); });

// ---------- credits ----------
function renderCredits() {
  const ul = $('credits-programs');
  // Encore's per-show copies (leadFor) share one credit, so it's listed once.
  const bumpers = (lib.bumpers || []).filter((b, i, bs) => !b.leadFor || bs.findIndex((x) => x.leadFor && x.title === b.title) === i);
  const started = (p) => !p.airFrom || Date.now() >= Date.parse(`${p.airFrom}T13:00:00Z`); // the channel day starts at 6 AM Denver
  const all = [...lib.specials, ...bumpers, ...lib.programs.filter(started)].sort((a, b) => a.title.localeCompare(b.title));
  for (const p of all) {
    const li = el('li');
    li.append(el('strong', '', p.title), p.year ? ` (${p.year}). ` : '. ');
    if (p.license) li.append(`${p.credit}, `, link(p.license.url, 'licence'), '. ');
    else if (p.rights?.basis === 'own-work') li.append(`${p.credit}. `);
    else li.append('Public domain. ');
    li.append(link(p.page, hostName(p.page)));
    ul.append(li);
  }
  const mu = $('credits-music');
  for (const tr of [...lib.music].sort((a, b) => a.composer.localeCompare(b.composer) || a.title.localeCompare(b.title))) {
    const li = el('li');
    li.append(`${tr.title}, ${tr.composer}. `);
    li.append(...musicCredit(tr));
    mu.append(li);
  }
}

// ---------- clock ----------
function tick() {
  const on = whatsOn(lib, viewNow());
  if (!on) return;
  const key = `${on.item.start}|${on.item.kind}|${on.item.id || on.item.next || ''}`;
  if (key !== curKey) {
    curKey = key;
    enter(on);
    renderNext();
    renderGuide();
  }
  renderNow(on);
  renderCode(on.item);
  renderLive();
  syncMusic();
  if (++tickCount % 5 === 0) keepInSync();
  if (tickCount % 60 === 0) { renderGuide(); renderNext(); }
}

function renderLive() {
  const behind = isPaused() ? nowSec() - pausedAt : lag;
  const b = $('live');
  b.classList.toggle('is-behind', behind >= 2);
  const label = isPaused() ? 'Paused' : behind >= 2 ? `${mmss(behind)} behind live` : 'Live';
  if (b.lastChild?.textContent !== label) b.lastChild.textContent = label;
  renderPause(behind);
  document.dispatchEvent(new CustomEvent('riahtv:tick', { detail: { label, behind, paused: isPaused() } }));
}

// Browsers may pause video in a background tab; on return, catch up to the clock.
document.addEventListener('visibilitychange', () => { if (!document.hidden && lib) { lastProgress = nowSec(); tick(); keepInSync(); } });

// ---------- always what the TV shows (Captain, 2026-12-30: "Those should never drift") ----------
/** The stream's clock (tv.riahstudio.com), read now and then. No good answer changes nothing, and it asks again soon. */
let clockTries = 0;
async function setClock() {
  const again = () => { if (clockTries < 6) setTimeout(setClock, 5000 * 2 ** clockTries++); };
  try {
    const t0 = performance.now(), at = Date.now();
    const { now } = await (await fetch('https://tv.riahstudio.com/now.json', { cache: 'no-store', credentials: 'omit' })).json();
    const took = (performance.now() - t0) / 1000;
    if (!(now > 1.7e9)) { again(); return; }
    const fix = now + 0.5 - (at / 1000 + took / 2), sure = 1.5 + took / 2; // `now` is in whole seconds; a slow answer is less exact
    if (Math.abs(fix - clockFix) > sure) { clockFix = Math.abs(fix) > sure ? fix : 0; tick(); }
    if (took > 3) again(); else clockTries = 0;
  } catch { again(); }
}

const tagOf = (r) => (r.headers.get('etag') || r.headers.get('last-modified') || '').replace(/^W\//, '');
/** The TV checks for a new schedule all the time; a page left open does too, and carries on without a reload. */
let etag = null;
async function followTheTv() {
  if (document.hidden) return;
  try {
    const head = await fetch('lineup.json', { method: 'HEAD', cache: 'no-cache' });
    const tag = head.ok && tagOf(head);
    if (!tag || tag === etag) return;
    const r = await fetch('lineup.json', { cache: 'no-cache' });
    if (!r.ok) return;
    const [next, code] = await Promise.all([r.json(), import(`./schedule.mjs?v=${encodeURIComponent(tag)}`)]);
    if (!next.programs?.length) return;
    ({ whatsOn, nextShows, showsBetween, lookup, musicAt, blockBounds, channelDate, GRID, TZ } = code);
    lib = next;
    etag = tag;
    tick();        // changes what is on only if something else is on now
    renderGuide();
    renderNext();
  } catch { /* try again in a minute */ }
}
document.addEventListener('visibilitychange', () => { if (!document.hidden && lib) { setClock(); followTheTv(); } });

async function start() {
  const stamp = `Riah TV v${VERSION} · ${RELEASED}`;
  try {
    const r = await fetch('lineup.json', { cache: 'no-cache' });
    if (!r.ok) throw new Error(String(r.status));
    lib = await r.json();
    etag = tagOf(r);
  } catch {
    const n = $('player-note');
    n.textContent = "Can't load the schedule. Reload to try again.";
    n.hidden = false;
    return;
  }
  setText($('foot-version'), `${stamp} · lineup ${lib.built}`);
  renderCredits();
  const q = new URLSearchParams(location.search);
  if (q.get('tv') === '1' || /\bAFT[A-Z0-9]/.test(navigator.userAgent)) {
    startTv({
      get lib() { return lib; }, nextShows: (...a) => nextShows(...a), lookup: (...a) => lookup(...a), stamp: `Riah TV v${VERSION}`, viewNow, isPaused, togglePause, pauseChannel, resumeChannel, skip, goLive,
      toggleSound, soundOn: () => soundOn, clock, runtime, metaOf, blockName,
    });
  }
  if (document.body.classList.contains('tv')) setText($('sound-hint-text'), 'Press any button for sound');
  wantSound = q.get('quiet') !== '1';
  if (wantSound) setSound(true);
  tick();
  setInterval(tick, 1000);
  setClock();
  setInterval(setClock, 30 * 60e3);
  setInterval(followTheTv, 60e3);
  wake(4000); // the bar shows at first, then fades while the picture plays
}
start();
