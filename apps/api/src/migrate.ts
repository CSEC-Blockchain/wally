import { createPool, migrate } from "./db";

const url = process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
if (!url) throw new Error("Set MIGRATION_DATABASE_URL or DATABASE_URL");
const db = createPool(url);
const applied = await migrate(db);
console.log(applied.length ? `Applied ${applied.join(", ")}` : "Already up to date");
await db.end();
