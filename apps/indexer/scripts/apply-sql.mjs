// Applies an additive migration file (statements split on drizzle's breakpoints). Usage: DATABASE_URL=… node scripts/apply-sql.mjs <file.sql>
import fs from 'node:fs';
import postgres from 'postgres';
const sql = postgres(process.env.DATABASE_URL, { max: 1, prepare: false, onnotice: () => {} });
for (const s of fs.readFileSync(process.argv[2], 'utf8').split('--> statement-breakpoint').map((x) => x.trim()).filter(Boolean)) await sql.unsafe(s);
console.log('applied', process.argv[2]);
await sql.end();
