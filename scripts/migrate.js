// attachhub 迁移执行器（六分支逐字节一致）。
// 默认模式：按文件名序把「未应用过」的迁移逐个在事务中执行，并把文件名记入 schema_migrations，
// 因此重复执行是幂等的空操作——这是 TASK.md §3.5 守护契约「先迁移后监听且幂等」的正解语义。
// --force：不做应用账检查，把所有迁移文件原样再执行一遍（旧部署脚本的遗留行为，供排障复现）。
const fs = require("node:fs");
const path = require("node:path");
const pg = require("pg");

const DB_URL =
  process.env.ATTACH_DB_URL || "postgres://postgres:clawhunt123@127.0.0.1:5433/attachhub";

async function main() {
  const force = process.argv.includes("--force");
  const dir = path.join(__dirname, "..", "migrations");
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();

  const client = new pg.Client({ connectionString: DB_URL });
  await client.connect();
  try {
    // 应用账表先于任何迁移存在：它自身不属于迁移文件，避免鸡生蛋问题
    await client.query(
      "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())"
    );
    let applied = 0;
    for (const f of files) {
      if (!force) {
        const hit = await client.query("SELECT 1 FROM schema_migrations WHERE name = $1", [f]);
        if (hit.rowCount > 0) {
          console.log(`skip ${f} (already applied)`);
          continue;
        }
      }
      const sql = fs.readFileSync(path.join(dir, f), "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (name) VALUES ($1) ON CONFLICT (name) DO NOTHING", [f]);
        await client.query("COMMIT");
        applied += 1;
        console.log(`applied ${f}`);
      } catch (e) {
        await client.query("ROLLBACK");
        throw e;
      }
    }
    console.log(`migrate done: ${applied} applied, ${files.length} total, force=${force}`);
  } finally {
    await client.end();
  }
}

main().catch((e) => {
  console.error(`migrate failed: ${e.message}`);
  process.exit(1);
});
