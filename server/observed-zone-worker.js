"use strict";
// Child process for one observed-zone capture (spawned by
// createObservedZoneSupervisor). Isolated from the CZDS universe worker: its
// own lease, its own health file, its own object-store keys.
const path = require("node:path");
const { createObservedZoneRunner } = require("./observed-zones");
const { startRefreshLeaseHeartbeat } = require("./refresh-lease");
const dataDir =
  process.env.RAILWAY_VOLUME_MOUNT_PATH ||
  process.env.DOMAINSCOUT_DATA_DIR ||
  path.join(__dirname, "../data");
const universeDir =
  process.env.DOMAINSCOUT_UNIVERSE_DIR || path.join(dataDir, "universe");
const [tld, day, mode] = process.argv.slice(2);
const stop = startRefreshLeaseHeartbeat();
const runner = createObservedZoneRunner({
  dataDir,
  universeDir,
  onPublished: async ({ directory }) => {
    const Database = require("better-sqlite3");
    const recon = require("./sale-watch-reconstruction");
    // Sale Watch waves hold the write lock for minutes at a time; a busy
    // database is waited out, never the reason a day's movement is not ingested.
    for (let attempt = 1; ; attempt += 1) {
      const db = new Database(path.join(dataDir, "sale_watch.db"));
      db.pragma("busy_timeout=120000");
      try {
        recon.ensureReconstructionSchema(db);
        await recon.ingestMovementCandidates(db, { directory });
        return;
      } catch (error) {
        if (attempt >= 6 || !/database is locked|SQLITE_BUSY/i.test(String(error?.message || error?.code))) throw error;
        console.error("[ObservedZones] Sale Watch ingest attempt " + attempt + " found the database locked; retrying");
      } finally {
        db.close();
      }
      await new Promise((resolve) => setTimeout(resolve, 60000));
    }
  },
});
runner
  .runZone({ tld, day: day || undefined, force: mode === "force" })
  .then((result) => {
    console.log("[ObservedZones] " + JSON.stringify(result));
    if (!result.complete) process.exitCode = 1;
  })
  .catch((error) => {
    console.error("[ObservedZones] " + error.message);
    process.exitCode = 1;
  })
  .finally(() => {
    stop();
    // The run is over; nothing may keep this process alive. A worker that
    // lingered after publishing (open sockets) stopped its heartbeat, was
    // reaped by the next lease check, and its SIGTERM exit was recorded as a
    // failed day (2026-11-29..12-02: every day was re-read at the next :50).
    setTimeout(() => process.exit(process.exitCode || 0), 2000).unref();
  });
