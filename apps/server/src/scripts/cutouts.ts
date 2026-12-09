// Cut out the cover photos that have no cut-out yet (D-048). New covers are cut out as they
// arrive; this is for the ones from before. About 1.5 s each, one at a time.
//
//   pnpm --filter @burrow/server cutouts [--dry-run] [--limit N]
import { Store } from "@burrow/core";
import { config } from "../config.ts";
import { aiMigrations } from "../ai/gateway.ts";
import { Cutouts } from "../cutout.ts";
import { Media } from "../media.ts";

const args = process.argv.slice(2);
const dry = args.includes("--dry-run");
const limitAt = args.indexOf("--limit");
const limit = limitAt >= 0 ? Number(args[limitAt + 1]) : Infinity;

const store = Store.open(config.db, aiMigrations);
const cutouts = new Cutouts(store, new Media(config.mediaDir), config.modelsDir);
const ids = store.db.prepare("select id from things where archived_at is null order by seq").all() as {
  id: string;
}[];
const todo = ids
  .map(({ id }) => store.coverAsset(id))
  .filter((a) => a !== null && cutouts.wants(a))
  .slice(0, limit);
console.log(`${todo.length} cover photo(s) to cut out${dry ? " (dry run)" : ""}`);
let made = 0;
for (const a of todo) {
  if (dry) {
    console.log(`  ${a!.thingId} ${a!.id}`);
    continue;
  }
  const t = Date.now();
  const c = await cutouts.enqueue(a!.id, "cutouts-script").catch((e: Error) => {
    console.log(`  ${a!.thingId} ${a!.id}: ${e.message}`);
    return null;
  });
  if (c) made++;
  console.log(`  ${a!.thingId} ${a!.id} → ${c ? c.id : "nothing stood out"} (${Date.now() - t} ms)`);
}
console.log(`made ${made}`);
process.exit(0);
