// PG 连接池（六分支逐字节一致）：连接串只从 ATTACH_DB_URL 读，缺省为本地判分库。
import pg from "pg";

export function dbUrl(): string {
  return process.env.ATTACH_DB_URL || "postgres://postgres:clawhunt123@127.0.0.1:5433/attachhub";
}

export function makePool(appName: string): pg.Pool {
  return new pg.Pool({ connectionString: dbUrl(), max: 8, application_name: appName });
}
