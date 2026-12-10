/* The Pile: every scrobble is also filed as an individual event with the central
 * customer-data system. Best effort, never blocks or fails a listen. */
import type { Env } from '../env';

const PILE_HOST = 'https://southbag-pile.southbag-104.workers.dev';

export async function pileEvent(env: Env, event: string, sub: string, properties: Record<string, unknown>, ts?: number): Promise<void> {
  const token = env.PILE_INGEST_TOKEN;
  if (typeof token !== 'string' || !token) return;
  try {
    const response = await fetch(`${PILE_HOST}/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({
        event,
        distinct_id: sub,
        timestamp: ts ? new Date(ts * 1000).toISOString() : undefined,
        properties: { southbag_app: 'scrobbler', $id_kind: 'southbag_sub', ...properties },
      }),
    });
    if (!response.ok) console.warn(`pile: snitch failed (${response.status})`);
  } catch (error) {
    console.warn('pile: snitch failed', error);
  }
}
