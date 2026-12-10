// Syncing listens FROM ListenBrainz: a user's upstream ListenBrainz account is polled once an
// hour (the scheduled handler) and anything new is filed here through the same path as an
// import - the per-track fee applies, Kevin does not grandfather paperwork. ListenBrainz
// serves public listen history without a token, so a username is all a link needs.

import type { Env, SessionUser } from '../env';
import { cleanListen, recordListen } from './listens';

const LB_ORIGIN = 'https://api.listenbrainz.org';
const SYNC_BATCH = 25; // listens per user per run, matching the import batch ceiling

export interface LinkRow {
  user_id: string;
  lb_username: string;
  last_synced_at: number;
}

interface LbListen {
  listened_at: number;
  track_metadata: {
    artist_name?: string;
    track_name?: string;
    release_name?: string;
    additional_info?: Record<string, unknown>;
  };
}

/** The newest listens on a ListenBrainz profile at or after `minTs` (unix seconds). */
export async function fetchListens(lbUsername: string, minTs: number, count: number): Promise<LbListen[]> {
  const res = await fetch(`${LB_ORIGIN}/1/user/${encodeURIComponent(lbUsername)}/listens?min_ts=${minTs}&count=${count}`, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(10_000),
  });
  if (res.status === 404) throw new Error(`ListenBrainz has no user "${lbUsername}"`);
  if (!res.ok) throw new Error(`ListenBrainz answered HTTP ${res.status}`);
  const doc = (await res.json()) as { payload?: { listens?: LbListen[] } };
  return doc.payload?.listens ?? [];
}

/**
 * Files every listen on the link's upstream profile since the cursor, newest batch only; the
 * cursor advances to the newest timestamp seen, so a backlog drains SYNC_BATCH per hourly run.
 * Dedupe in recordListen makes refetched listens free no-ops. Returns the count recorded.
 */
export async function syncLink(env: Env, user: SessionUser, link: LinkRow): Promise<number> {
  const listens = await fetchListens(link.lb_username, link.last_synced_at, SYNC_BATCH);
  const nowSec = Math.floor(Date.now() / 1000);
  let recorded = 0;
  let maxTs = link.last_synced_at;
  // Oldest first, so a mid-batch failure leaves the cursor behind the unfiled remainder.
  for (const raw of [...listens].reverse()) {
    const clean = cleanListen({
      listened_at: raw.listened_at,
      track_metadata: {
        ...raw.track_metadata,
        additional_info: {
          ...raw.track_metadata?.additional_info,
          submission_client: 'ListenBrainz sync',
          listenbrainz_username: link.lb_username,
        },
      },
    }, nowSec);
    if (typeof clean === 'string') continue; // malformed upstream row: skip it, keep the cursor moving
    const outcome = await recordListen(env, user, clean);
    if (outcome.status === 'recorded') recorded++;
    if (clean.listenedAt > maxTs) maxTs = clean.listenedAt;
  }
  await env.DB.prepare('UPDATE scrobbler_listenbrainz_links SET last_synced_at = ?, updated_at = ? WHERE user_id = ?')
    .bind(maxTs, Date.now(), link.user_id).run();
  return recorded;
}

/** One sync pass over every linked account; one bad apple never stops the rest. */
export async function syncAllLinks(env: Env): Promise<void> {
  const links = (await env.DB.prepare(
    `SELECT l.user_id, l.lb_username, l.last_synced_at, u.handle, u.name, u.email, u.identity_picture
     FROM scrobbler_listenbrainz_links l JOIN scrobbler_users u ON u.id = l.user_id`).all()).results;
  for (const row of links) {
    const link = { user_id: row.user_id as string, lb_username: row.lb_username as string, last_synced_at: row.last_synced_at as number };
    const user: SessionUser = {
      id: row.user_id as string,
      handle: row.handle as string,
      name: row.name as string,
      email: (row.email as string | null) ?? null,
      identity_picture: (row.identity_picture as string | null) ?? null,
    };
    try {
      const recorded = await syncLink(env, user, link);
      if (recorded) console.log(`listenbrainz sync: ${link.lb_username} -> ${user.handle}: ${recorded} filed`);
    } catch (error) {
      // A frozen bank, an upstream outage, a renamed profile: leave the cursor, retry next hour.
      console.warn(`listenbrainz sync: ${link.lb_username} failed`, error);
    }
  }
}
