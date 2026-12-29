import { readFileSync } from "node:fs";
import mysql, {
  type ExecuteValues,
  type PoolConnection,
  type ResultSetHeader,
  type RowDataPacket
} from "mysql2/promise";

let pool: mysql.Pool | null = null;

// caching_sha2_password needs the server's RSA public key for full authentication on a non-TLS
// connection. Pin a trusted copy instead of fetching it over the wire (allowPublicKeyRetrieval),
// which would let anyone on the network path substitute their own key and recover the password.
function readServerPublicKey() {
  const keyFile = process.env.MYSQL_SERVER_PUBLIC_KEY_FILE?.trim();
  if (!keyFile) {
    return undefined;
  }
  const key = readFileSync(keyFile, "utf8").trim();
  if (!/^-----BEGIN (RSA )?PUBLIC KEY-----[\s\S]+-----END (RSA )?PUBLIC KEY-----$/.test(key)) {
    throw new Error("MYSQL_SERVER_PUBLIC_KEY_FILE에 올바른 PEM 공개키가 없습니다.");
  }
  return key;
}

function getPool() {
  if (pool) {
    return pool;
  }

  const host = process.env.MYSQL_HOST;
  const user = process.env.MYSQL_USER;
  const database = process.env.MYSQL_DATABASE;
  if (!host || !user || !database) {
    throw new Error("MySQL 환경 변수를 설정하세요.");
  }

  pool = mysql.createPool({
    charset: "utf8mb4",
    connectionLimit: 10,
    database,
    host,
    password: process.env.MYSQL_PASSWORD ?? "",
    port: Number(process.env.MYSQL_PORT ?? 3306),
    serverPublicKey: readServerPublicKey(),
    supportBigNumbers: true,
    user,
    waitForConnections: true
  });
  return pool;
}

export async function query<T extends RowDataPacket>(sql: string, values: ExecuteValues[] = []) {
  const [rows] = await getPool().execute<T[]>(sql, values);
  return rows;
}

export async function execute(sql: string, values: ExecuteValues[] = []) {
  const [result] = await getPool().execute<ResultSetHeader>(sql, values);
  return result;
}

export async function withTransaction<T>(work: (connection: PoolConnection) => Promise<T>) {
  const connection = await getPool().getConnection();
  try {
    await connection.beginTransaction();
    const result = await work(connection);
    await connection.commit();
    return result;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}
