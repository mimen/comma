/** How far something has got in the server's log of changes (convex/comma/copy.ts): the newest line it has seen of each shard. */
export type Place = readonly number[];

/** Whether `a` has seen everything `b` has. Places come from one log, so of two, one always has. */
export const reaches = (a: Place, b: Place): boolean => a.length === b.length && a.every((seq, shard) => seq >= b[shard]!);
