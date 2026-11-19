// Removes duplicate copies of the same path.
//
//   node src/dedupe.js [--dry-run] [--backup <file>]
//
// Candidates share (serial, timestamp, class, bx, by). A copy is only removed
// when its content is identical to the copy that is kept (ignoring _id, id,
// createdAt, updatedAt, __v), and never when both carry different DataQ ids:
// DataQ can give different objects the same timestamp, so a shared key alone
// proves nothing. The kept copy is the one with a DataQ id, else the oldest.
//
// --backup writes every removed document as one EJSON line before deleting it.
// Uses the service's MONGO_URL / MONGO_DB. Restart dataq-store afterwards if it
// had fallen back to a non-unique identity index.
import { parseArgs } from 'node:util';
import { createWriteStream } from 'node:fs';
import { MongoClient, BSON } from 'mongodb';
import { samePathContent } from './identity.js';

const { EJSON } = BSON;
const { values: args } = parseArgs({ options: {
  'dry-run': { type: 'boolean', default: false }, backup: { type: 'string' } } });
const dryRun = args['dry-run'];
const client = new MongoClient(process.env.MONGO_URL || 'mongodb://localhost:27017', { appName: 'dataq-store-dedupe' });
await client.connect();
const paths = client.db(process.env.MONGO_DB || 'dataq-store').collection('pathevents');
const backup = args.backup && !dryRun ? createWriteStream(args.backup, { flags: 'wx', mode: 0o600 }) : null;

const groups = paths.aggregate([
  { $group: { _id: { serial: '$serial', timestamp: '$timestamp', class: '$class', bx: '$bx', by: '$by' },
    ids: { $push: '$_id' }, n: { $sum: 1 } } },
  { $match: { n: { $gt: 1 } } },
], { allowDiskUse: true });

const stats = { candidateGroups: 0, removed: 0, keptDifferent: 0 };
for await (const g of groups) {
  stats.candidateGroups++;
  const docs = await paths.find({ _id: { $in: g.ids } }).sort({ _id: 1 }).toArray();
  const keeper = docs.find((d) => d.id) || docs[0];
  const remove = [];
  for (const d of docs) {
    if (d === keeper) continue;
    const differentIds = d.id && keeper.id && d.id !== keeper.id;
    if (!differentIds && samePathContent(keeper, d)) remove.push(d);
    else stats.keptDifferent++;
  }
  if (!remove.length) continue;
  stats.removed += remove.length;
  if (dryRun) continue;
  for (const d of remove) backup?.write(EJSON.stringify(d, { relaxed: false }) + '\n');
  await paths.deleteMany({ _id: { $in: remove.map((d) => d._id) } });
}
if (backup) await new Promise((r) => backup.end(r));
console.log(`${stats.candidateGroups} groups sharing serial/timestamp/class/birth point; `
  + `${stats.removed} identical copies ${dryRun ? 'would be ' : ''}removed; `
  + `${stats.keptDifferent} different paths kept${backup ? `; backup in ${args.backup}` : ''}`);
await client.close();
