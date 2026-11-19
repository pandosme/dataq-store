// The API runs client-supplied Mongo queries and pipelines (that is what makes
// Grafana panels flexible), so it must stay read-only and stay inside the
// pathevents collection. Anything that writes, runs server-side JavaScript or
// reads other collections is rejected anywhere in the request.
const FORBIDDEN = new Set([
  '$where', '$function', '$accumulator',
  '$out', '$merge',
  '$lookup', '$graphLookup', '$unionWith',
  '$collStats', '$indexStats', '$currentOp', '$listSessions', '$listLocalSessions',
  '$planCacheStats', '$documents', '$changeStream', '$listSearchIndexes',
]);

const MAX_DEPTH = 64;

export class GuardError extends Error {}

export function assertSafe(value, path = 'body', depth = 0) {
  if (depth > MAX_DEPTH) throw new GuardError(`${path}: nested too deeply`);
  if (Array.isArray(value)) {
    value.forEach((item, i) => assertSafe(item, `${path}[${i}]`, depth + 1));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      if (FORBIDDEN.has(key)) throw new GuardError(`${path}: operator ${key} is not allowed`);
      assertSafe(child, `${path}.${key}`, depth + 1);
    }
  }
}

export function assertPipeline(pipeline) {
  if (!Array.isArray(pipeline)) throw new GuardError('pipeline must be an array');
  pipeline.forEach((stage, i) => {
    if (!stage || typeof stage !== 'object' || Array.isArray(stage) || Object.keys(stage).length !== 1) {
      throw new GuardError(`pipeline[${i}] must be an object with exactly one stage`);
    }
  });
  assertSafe(pipeline, 'pipeline');
}
