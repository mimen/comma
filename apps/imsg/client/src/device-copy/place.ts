/** How far something has got in the server's log of changes (convex/comma/copy.ts): the newest line it has seen of each shard. */
export type Place = readonly number[];

/**
 * Whether `a` has seen everything `b` has. Of two moments of the log, one always has. An answer that was cut can end at a place
 * between them, further than another in one shard and less far in the next.
 */
export const reaches = (a: Place, b: Place): boolean => a.length === b.length && a.every((seq, shard) => seq >= b[shard]!);
