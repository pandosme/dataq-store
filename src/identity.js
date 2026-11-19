// How a stored path is recognised again (re-delivery, migration, dedupe).
//
// DataQ gives every path a tracking `id`, and (serial, id, timestamp) is unique.
// DataQ Analyzer's stored history has no `id`, and DataQ has been seen to give
// several different objects the same `timestamp`, so for those documents the
// birth point and class are part of the key as well.

export function pathIdentity(doc) {
  if (doc.id !== undefined && doc.id !== null && doc.id !== '') {
    return { serial: doc.serial, id: doc.id, timestamp: doc.timestamp ?? null };
  }
  return { serial: doc.serial, id: { $exists: false }, timestamp: doc.timestamp ?? null,
    class: doc.class ?? null, bx: doc.bx ?? null, by: doc.by ?? null };
}

// Upsert that inserts the document only if no path with the same identity exists.
// Upsert copies the filter's equality fields into a new document itself, so they
// are left out of $setOnInsert ({id: {$exists: false}} is not an equality field).
export function pathUpsert(doc) {
  const filter = pathIdentity(doc);
  const insert = { ...doc };
  for (const [k, v] of Object.entries(filter)) if (v === null || typeof v !== 'object') delete insert[k];
  return { filter, update: { $setOnInsert: insert } };
}

// Fields that differ between copies of the same path without making them different paths.
const META = new Set(['_id', 'id', 'createdAt', 'updatedAt', '__v']);

export function samePathContent(a, b) {
  const strip = (d) => {
    const keys = Object.keys(d).filter((k) => !META.has(k)).sort();
    return JSON.stringify(keys.map((k) => [k, d[k]]));
  };
  return strip(a) === strip(b);
}
