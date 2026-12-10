// The website's own API: who you are, your paperwork totals, and personal API tokens for
// ListenBrainz-compatible clients.

import { Hono } from 'hono';
import type { AppEnv, Env, SessionUser } from '../env';
import { session } from '../lib/auth';
import { body, fail, str } from '../lib/http';
import { centralStatus, FROZEN_TEXT, STATUS_UNKNOWN_TEXT } from '../lib/identity';
import { newId, randomToken, sha256 } from '../lib/ids';
import { cleanListen, recordListen, SCROBBLE_FEE_CENTS, type RecordOutcome } from '../lib/listens';
import { fetchListens } from '../lib/listenbrainz';
import { API_FETCH_FEE_CENTS, charge, meter, money } from '../lib/banking';

const app = new Hono<AppEnv>();


/** Session user with the central freeze answer enforced fresh. */
async function requireFreshUser(request: Request, env: Env): Promise<SessionUser> {
  const user = await session(request, env);
  if (!user) fail(401, 'Log in to do that.');
  const central = await centralStatus(env, user.id);
  if (central === 'unknown') fail(503, STATUS_UNKNOWN_TEXT);
  if (central !== 'off' && central.frozen) fail(423, FROZEN_TEXT);
  return user;
}

app.get('/me', async c => {
  const user = await session(c.req.raw, c.env);
  if (!user) return c.json({ authenticated: false });
  const lb = await c.env.DB.prepare(
    'SELECT lb_username, last_synced_at FROM scrobbler_listenbrainz_links WHERE user_id = ?').bind(user.id).first();
  return c.json({
    authenticated: true,
    user: { id: user.id, handle: user.handle, name: user.name, email: user.email },
    fee_per_track_cents: SCROBBLE_FEE_CENTS,
    listenbrainz: lb ? { username: lb.lb_username, synced_up_to: lb.last_synced_at } : null,
  });
});

// ── ListenBrainz sync: pull your upstream ListenBrainz history in, newest first ──

/** Link a ListenBrainz profile. Sync runs hourly from the link moment forward; fees apply. */
app.put('/listenbrainz', async c => {
  const user = await requireFreshUser(c.req.raw, c.env);
  const doc = await body<{ username?: string }>(c);
  const username = str(doc.username, 100);
  if (!username) fail(400, 'username is required');
  try {
    await fetchListens(username, 0, 1); // the profile must exist before we promise to watch it
  } catch (error) {
    fail(400, error instanceof Error ? error.message : 'ListenBrainz is unreachable; try again shortly.');
  }
  const now = Date.now();
  await c.env.DB.prepare(
    `INSERT INTO scrobbler_listenbrainz_links (user_id, lb_username, last_synced_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET lb_username = excluded.lb_username, updated_at = excluded.updated_at`)
    .bind(user.id, username, Math.floor(now / 1000), now, now).run();
  return c.json({
    linked: true,
    username,
    notice: `Sync runs hourly from now on, up to 25 tracks a run. Every track filed costs ${money(SCROBBLE_FEE_CENTS)}, the usual fee.`,
  });
});

app.delete('/listenbrainz', async c => {
  const user = await requireFreshUser(c.req.raw, c.env);
  const result = await c.env.DB.prepare(
    'DELETE FROM scrobbler_listenbrainz_links WHERE user_id = ?').bind(user.id).run();
  if (!result.meta.changes) fail(404, 'No ListenBrainz link on file.');
  return c.json({ unlinked: true });
});

app.get('/me/stats', async c => {
  const user = await requireFreshUser(c.req.raw, c.env);
  await meter(c.env, user, '/api/me/stats', API_FETCH_FEE_CENTS);
  const db = c.env.DB;
  const totals = await db.prepare(
    'SELECT COUNT(*) AS listens, COALESCE(SUM(fee_cents), 0) AS fees_paid_cents FROM scrobbler_listens WHERE user_id = ?')
    .bind(user.id).first<{ listens: number; fees_paid_cents: number }>();
  const apiFees = await db.prepare(
    'SELECT COALESCE(SUM(fee_cents), 0) AS api_fees_cents FROM scrobbler_api_fees WHERE user_id = ?')
    .bind(user.id).first<{ api_fees_cents: number }>();
  const apiFeesCents = (apiFees?.api_fees_cents ?? 0) + API_FETCH_FEE_CENTS; // this request included
  const since = Math.floor(Date.now() / 1000) - 7 * 86400;
  const topArtists = (await db.prepare(
    `SELECT artist_name AS name, COUNT(*) AS plays FROM scrobbler_listens WHERE user_id = ?
     GROUP BY artist_name ORDER BY plays DESC, name ASC LIMIT 10`).bind(user.id).all()).results;
  const topTracks = (await db.prepare(
    `SELECT artist_name AS artist, track_name AS track, COUNT(*) AS plays FROM scrobbler_listens WHERE user_id = ?
     GROUP BY artist_name, track_name ORDER BY plays DESC, track ASC LIMIT 10`).bind(user.id).all()).results;
  const weekArtists = (await db.prepare(
    `SELECT artist_name AS name, COUNT(*) AS plays FROM scrobbler_listens WHERE user_id = ? AND listened_at > ?
     GROUP BY artist_name ORDER BY plays DESC, name ASC LIMIT 10`).bind(user.id, since).all()).results;
  return c.json({
    listens: totals?.listens ?? 0,
    fees_paid_cents: (totals?.fees_paid_cents ?? 0) + apiFeesCents,
    fees_paid: money((totals?.fees_paid_cents ?? 0) + apiFeesCents),
    api_fees: money(apiFeesCents),
    fee_per_track_cents: SCROBBLE_FEE_CENTS,
    top_artists: topArtists,
    top_tracks: topTracks,
    top_artists_week: weekArtists,
  });
});

/** File one listen by hand from the website. The usual fee applies. */
app.post('/scrobble', async c => {
  const user = await requireFreshUser(c.req.raw, c.env);
  const doc = await body<{ artist_name?: string; track_name?: string; release_name?: string }>(c);
  const nowSec = Math.floor(Date.now() / 1000);
  const clean = cleanListen({
    listened_at: nowSec,
    track_metadata: {
      artist_name: doc.artist_name,
