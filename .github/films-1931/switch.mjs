#!/usr/bin/env node
// The January 1 switch: makes the 1931 films' files public, and puts their captions on the site. The schedule already has the films;
// until this runs their files answer 404. Every run looks first and does only what is missing, so any number of
// runs, at the same moment too, do no harm.
//
//   node switch.mjs <plan.json>            try once: look at the clock, open the files, check them, put the captions in
//   node switch.mjs <plan.json> --wait     stay and try every five minutes until it is done (or until the plan's `leave`)
//   node switch.mjs <plan.json> --look     only say how things stand; changes nothing
//
// Before the plan's `opens` it does nothing at all. If the files still do not open at `giveUp`, it puts the schedule without the films
// on the site (a branch that waits ready), so no viewer sees a dead slot.
// Exit code: 0 done; 2 not time yet; 1 not done, try again; 3 the schedule is without the films, somebody should look.
// Needs node 18+ and gh, signed in with write access to the repo. It never prints a key.
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const plan = JSON.parse(fs.readFileSync(process.argv[2], 'utf8')), LOOK = process.argv.includes('--look'), WAIT = process.argv.includes('--wait');
const { repo, branch, releases, captions, feed, without } = plan;
const OPENS = Date.parse(plan.opens), GIVE_UP = Date.parse(plan.giveUp), LEAVE = Date.parse(plan.leave);
if (!(OPENS > 0 && GIVE_UP > OPENS && LEAVE > GIVE_UP)) throw new Error('The plan needs opens, giveUp and leave, in that order.');
const wait = (s) => new Promise((ok) => setTimeout(ok, s * 1000));
const say = (s) => console.log(`${new Date().toISOString().slice(0, 19)}Z  ${s}`);
class End extends Error { constructor(code, s) { super(s); this.code = code; } }
const end = (code, s) => { throw new End(code, s); };

/** gh, with a body when there is one. -> { ok, out, err } */
function gh(args, body) {
  const r = spawnSync('gh', args, { encoding: 'utf8', input: body === undefined ? '' : JSON.stringify(body), timeout: 90e3, maxBuffer: 256e6, windowsHide: true });
  return { ok: r.status === 0, out: r.stdout || '', err: (r.stderr || r.error?.message || '').trim().slice(0, 300) };
}
const api = (path, method = 'GET', body) => {
  const r = gh(['api', `repos/${repo}/${path}`, '--method', method, ...(body === undefined ? [] : ['--input', '-'])], body);
  if (!r.ok) throw new Error(`${method} ${path}: ${r.err}`);
  return r.out ? JSON.parse(r.out) : null;
};

/** The time from the internet, never this machine's clock: at least two of three must answer and agree within five minutes. */
async function now() {
  const t = [];
  for (const u of ['https://www.google.com/generate_204', 'https://github.com/robots.txt', 'https://www.cloudflare.com/cdn-cgi/trace']) {
    try { const d = Date.parse((await fetch(u, { method: 'HEAD', cache: 'no-store', signal: AbortSignal.timeout(15e3) })).headers.get('date')); if (d) t.push(d); } catch { /* the next one */ }
  }
  if (t.length < 2 || Math.max(...t) - Math.min(...t) > 300e3) end(1, 'Could not check the time on the internet, so nothing was done.');
  return Math.min(...t);
}

const url = (tag, name) => `https://github.com/${repo}/releases/download/${tag}/${name}`;
/** Does this file open for anybody, whole? Asks as a stranger would, without a key. */
async function opens(tag, name, bytes) {
  for (let i = 0; i < 3; i++) {
    try {
      const h = await fetch(url(tag, name), { headers: { Range: 'bytes=0-0' }, cache: 'no-store', signal: AbortSignal.timeout(20e3) });
      await h.arrayBuffer();
      if (h.status === 206 && +(h.headers.get('content-range') || '').split('/')[1] === bytes) return true;
      if (h.status === 404) return false;
    } catch { /* once more */ }
    await wait(2);
  }
  return false;
}
async function closed() {
  const all = releases.flatMap((r) => r.files.map((f) => ({ tag: r.tag, ...f }))), no = [];
  await Promise.all(Array.from({ length: 6 }, async () => { for (let f; (f = all.shift());) if (!(await opens(f.tag, f.name, f.bytes))) no.push(`${f.tag}/${f.name}`); }));
  return no.sort();
}

/** What GitHub itself says about the releases. For a while after a release goes public, its files can still answer 404 to a stranger,
 *  so a closed door alone never takes the films off. -> { off: true } only when a release is still private or a file is not in it;
 *  { off: false } when every file is public and whole, or when GitHub could not be asked. */
function ask() {
  const bad = [];
  for (const { tag, files } of releases) {
    const r = gh(['release', 'view', tag, '--repo', repo, '--json', 'isDraft,assets']); let j = null;
    try { j = JSON.parse(r.out); } catch { /* no answer */ }
    if (!r.ok && /release not found/i.test(r.err)) { bad.push(`there is no ${tag}`); continue; }
    if (!r.ok || typeof j?.isDraft !== 'boolean' || !Array.isArray(j.assets)) return { off: false, say: `GitHub did not say how ${tag} stands (${r.err || 'no answer'})` };
    if (j.isDraft) bad.push(`${tag} is still private`);
    const has = new Map(j.assets.map((a) => [a.name, a.size])); for (const f of files) if (has.get(f.name) !== f.bytes) bad.push(`${tag}/${f.name} is ${has.has(f.name) ? 'not whole' : 'missing'}`);
  }
  return bad.length ? { off: true, say: bad.slice(0, 4).join(', ') } : { off: false, say: 'GitHub says every file is public and whole, so its doors are only slow to open' };
}

const blobSha = (buf) => createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
/** One commit on the live branch, made from what is there at that moment. `change(tree)` -> tree entries, or [] for nothing to do. */
async function commit(message, change) {
  for (let i = 0; i < 4; i++) {
    const head = api(`git/ref/heads/${branch}`).object.sha, tree = api(`git/commits/${head}`).tree.sha;
    const entries = await change(tree); if (!entries.length) return null;
    const t = api('git/trees', 'POST', { base_tree: tree, tree: entries });
    const c = api('git/commits', 'POST', { message: `${message}\n\nCo-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`, tree: t.sha, parents: [head] });
    try { api(`git/refs/heads/${branch}`, 'PATCH', { sha: c.sha, force: false }); } catch (e) { say(`somebody else published at the same moment, once more (${e.message.slice(0, 80)})`); await wait(5 + 5 * Math.random()); continue; }
    try { api('pages/builds', 'POST'); } catch { /* a push by a person builds the site anyway */ }
    return c.sha.slice(0, 7);
  }
  throw new Error('could not publish after four tries');
}
/** path -> { sha, type } of one folder of a tree. */
const list = (tree, dir = '') => {
  let at = tree;
  for (const d of dir.split('/').filter(Boolean)) { const x = api(`git/trees/${at}`).tree.find((e) => e.path === d); if (!x) return new Map(); at = x.sha; }
  return new Map(api(`git/trees/${at}`).tree.map((e) => [e.path, e]));
};
const readBlob = (sha) => Buffer.from(api(`git/blobs/${sha}`).content, 'base64');

/** The captions: they waited in the private release, and go on the site beside the others. The TV apps' feed learns of them too. */
async function putCaptions() {
  const texts = new Map();
  for (const c of captions) {
    const r = await fetch(url(c.tag, c.name), { signal: AbortSignal.timeout(30e3) }), b = Buffer.from(await r.arrayBuffer());
    if (!r.ok || createHash('sha256').update(b).digest('hex') !== c.sha256) throw new Error(`${c.name} did not come through whole (${r.status})`);
    texts.set(c.name, b);
  }
  return commit(plan.captionsMessage, async (tree) => {
    const there = list(tree, 'captions'), out = [];
    for (const [name, b] of texts) if (there.get(name)?.sha !== blobSha(b)) out.push({ path: `captions/${name}`, mode: '100644', type: 'blob', sha: api('git/blobs', 'POST', { content: b.toString('base64'), encoding: 'base64' }).sha });
    const [dir, file] = feed.split('/'), f = list(tree, dir).get(file);
    if (f) {
      const j = JSON.parse(readBlob(f.sha).toString('utf8')); let n = 0;
      for (const c of captions) { const id = c.name.replace(/\.vtt$/, ''); if (j.programs[id] && !j.programs[id].captions) { j.programs[id].captions = `captions/${c.name}`; n++; } }
      if (n) out.push({ path: feed, mode: '100644', type: 'blob', sha: api('git/blobs', 'POST', { content: Buffer.from(JSON.stringify(j)).toString('base64'), encoding: 'base64' }).sha });
    }
    return out;
  });
}

/** The schedule without the films, which waits ready on its own branch, takes the place of the one that has them. */
async function takeOff() {
  const ready = api(`git/commits/${api(`git/ref/heads/${without.branch}`).object.sha}`).tree.sha, theirs = list(ready);
  const pair = JSON.parse(readBlob(theirs.get('pairs-with.json').sha).toString('utf8'));
  let why = null;
  const sha = await commit(without.message, async (tree) => {
    const live = list(tree);
    if (without.paths.every((p) => live.get(p)?.sha === theirs.get(p)?.sha)) { why = 'the schedule without the films is already on'; return []; }
    if (live.get('lineup.json')?.sha !== pair.lineup) { why = 'STOP: the site has a newer schedule than the one the spare was made for'; return []; }
    return without.paths.map((p) => { const e = theirs.get(p); return { path: p, mode: e.mode, type: e.type, sha: e.sha }; });
  });
  return sha ? { off: true, say: `the schedule without the films is on the site (${sha})` } : { off: !/^STOP/.test(why), say: why };
}

// ---------- one try ----------
let t = 0;
async function attempt() {
  t = await now();
  say(`${plan.name}: ${t < OPENS ? `opens in ${((OPENS - t) / 60e3).toFixed(0)} minutes` : 'it is time'}`);
  if (t < OPENS && !LOOK) end(2, 'Not yet. Nothing was done.');
  let no = await closed(); const total = releases.reduce((n, r) => n + r.files.length, 0);
  if (LOOK) end(0, `${total - no.length} of ${total} files open for the public.`);
  if (no.length) {
    for (const { tag } of releases) {
      const r = gh(['release', 'view', tag, '--repo', repo, '--json', 'isDraft', '--jq', '.isDraft']);
      if (!r.ok) { say(`${tag}: could not look at it: ${r.err}`); continue; }
      if (r.out.trim() !== 'true') { say(`${tag} is public`); continue; }
      const e = gh(['release', 'edit', tag, '--repo', repo, '--draft=false', '--latest=false']);
      say(e.ok ? `${tag}: made public` : `${tag}: could not make it public: ${e.err}`);
    }
    for (let k = 0; k < 4 && no.length; k++) { await wait(5 + 10 * k); no = await closed(); }
  }
  if (no.length) {
    say(`${no.length} of ${total} files do not open yet: ${no.slice(0, 4).join(', ')}${no.length > 4 ? ' ...' : ''}`);
    if (t < GIVE_UP) end(1, 'Not done. The next try is in a few minutes.');
    // Is it the films, or this machine's own line? A file that has been public for weeks must open here before anything is taken off.
    if (!(await opens(plan.known.tag, plan.known.name, plan.known.bytes))) end(1, "Nothing opens from this machine, so its own line is the trouble. The schedule stays.");
    let real = ask(); if (real.off) { await wait(20); real = ask(); } // twice, so one wrong answer takes nothing off
    if (!real.off) end(1, `${real.say}. The schedule stays; the next try is in a few minutes.`);
    say(real.say);
    const off = await takeOff(); end(off.off ? 3 : 1, `Out of time: ${off.say}.`);
  }
  say(`all ${total} files open for everybody`);
  try { const c = await putCaptions(); say(c ? `captions are on the site (${c})` : 'captions were on the site already'); } catch (e) { end(1, `The films are open. Their captions are not in yet: ${e.message}`); }
  const live = api(`git/commits/${api(`git/ref/heads/${branch}`).object.sha}`).tree.sha, spare = api(`git/commits/${api(`git/ref/heads/${without.branch}`).object.sha}`).tree.sha;
  if (list(live).get('lineup.json')?.sha === list(spare).get('lineup.json')?.sha) end(3, 'The files are open, but the site has the schedule without the films. Publish the schedule with them again.');
  end(0, 'DONE');
}
for (;;) {
  let code = 1;
  try { await attempt(); } catch (e) { code = e instanceof End ? e.code : 1; say(e.message); }
  if (!WAIT || code === 0 || code === 3) process.exit(code);
  if (t > LEAVE) { say('Leaving: past the time this was meant for.'); process.exit(code); }
  await wait(t && t < OPENS ? Math.min(plan.every, (OPENS - t) / 1000 + 5) : plan.every);
}
