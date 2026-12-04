import type { Bucket } from "./model.ts";

/**
 * Moves an active bucket to position `to` in the fill order (an index into the other active buckets, 0 = first) and
 * renumbers priorities 1, 2, 3. Buckets that shared a priority still do. The moved bucket gets a priority of its own,
 * unless it lands between two buckets that share one, in which case it joins them. Archived buckets are left alone.
 */
export function moveBucket(buckets: Bucket[], id: string, to: number): Bucket[] {
  const order = buckets.filter((b) => !b.archived).sort((a, b) => a.tier - b.tier);
  const from = order.findIndex((b) => b.id === id);
  if (from < 0) return buckets;
  const rest = order.filter((b) => b.id !== id);
  const at = Math.max(0, Math.min(rest.length, Math.trunc(to)));
  if (at === from) return buckets;
  const prev = rest[at - 1], next = rest[at];
  const joins = prev && next && prev.tier === next.tier;
  const list = [...rest.slice(0, at), order[from]!, ...rest.slice(at)];
  const group = (b: Bucket): number | string => (b.id !== id ? b.tier : joins ? prev.tier : "own");
  let tier = 0, last: number | string | null = null;
  const moved = list.map((b) => { const g = group(b); if (g !== last) { tier++; last = g; } return { ...b, tier }; });
  return [...moved, ...buckets.filter((b) => b.archived)];
}
