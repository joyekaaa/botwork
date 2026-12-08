/// <reference types="node" />
import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { fileURLToPath } from "node:url";

const CURRENT_DIR = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = resolve(CURRENT_DIR, "../../migrations");

function toSqlValue(value: unknown): SQLInputValue {
  if (value === undefined || value === null) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "bigint"
  ) {
    return value;
  }
  if (ArrayBuffer.isView(value)) {
    return value as SQLInputValue;
  }
  throw new TypeError(`Unsupported SQL parameter type: ${typeof value}`);
}

class SqliteD1PreparedStatement implements D1PreparedStatement {
  constructor(
    private readonly db: DatabaseSync,
    private readonly query: string,
    private readonly params: SQLInputValue[] = [],
  ) {}

  bind(...values: unknown[]): D1PreparedStatement {
    return new SqliteD1PreparedStatement(this.db, this.query, values.map(toSqlValue));
  }

  async first<T = unknown>(colName: string): Promise<T | null>;
  async first<T = Record<string, unknown>>(): Promise<T | null>;
  async first<T = unknown>(colName?: string): Promise<T | null> {
    const stmt = this.db.prepare(this.query);
    const row = stmt.get(...this.params) as Record<string, unknown> | undefined;
    if (!row) return null;
    if (colName !== undefined) {
      return (row[colName] ?? null) as T | null;
    }
    return row as T;
  }

  async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const stmt = this.db.prepare(this.query);
    const info = stmt.run(...this.params);
    const changes = Number(info.changes);
    return {
      success: true,
      meta: {
        duration: 0,
        changes,
        last_row_id: Number(info.lastInsertRowid),
        changed_db: changes > 0,
        size_after: 0,
        rows_read: 0,
        rows_written: changes,
      },
      results: [] as T[],
    };
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const stmt = this.db.prepare(this.query);
    const rows = stmt.all(...this.params) as T[];
    return {
      success: true,
      meta: {
        duration: 0,
        changes: 0,
        last_row_id: 0,
        changed_db: false,
        size_after: 0,
        rows_read: rows.length,
        rows_written: 0,
      },
      results: rows,
    };
  }

  async raw<T = unknown[]>(options: { columnNames: true }): Promise<[string[], ...T[]]>;
  async raw<T = unknown[]>(options?: { columnNames?: false }): Promise<T[]>;
  async raw<T = unknown[]>(
    options?: { columnNames?: boolean },
  ): Promise<T[] | [string[], ...T[]]> {
    const stmt = this.db.prepare(this.query);
    const rows = stmt.all(...this.params) as Record<string, unknown>[];
    const values = rows.map((row) => Object.values(row) as T);
    if (options?.columnNames) {
      const cols = rows.length > 0 ? Object.keys(rows[0]) : [];
      return [cols, ...values];
    }
    return values;
  }

  executeInBatch<T = unknown>(): D1Result<T> {
    const stmt = this.db.prepare(this.query);
    const isRead = /^\s*(SELECT|PRAGMA|WITH)\b/i.test(this.query) || /\bRETURNING\b/i.test(this.query);
    if (isRead) {
      const rows = stmt.all(...this.params) as T[];
      return {
        success: true,
        meta: {
          duration: 0,
          changes: 0,
          last_row_id: 0,
          changed_db: false,
          size_after: 0,
          rows_read: rows.length,
          rows_written: 0,
        },
        results: rows,
      };
    }
    const info = stmt.run(...this.params);
    const changes = Number(info.changes);
    return {
      success: true,
      meta: {
        duration: 0,
        changes,
        last_row_id: Number(info.lastInsertRowid),
        changed_db: changes > 0,
        size_after: 0,
        rows_read: 0,
        rows_written: changes,
      },
      results: [] as T[],
    };
  }
}

class SqliteD1Database implements D1Database {
  constructor(private readonly db: DatabaseSync) {}

  prepare(query: string): D1PreparedStatement {
    return new SqliteD1PreparedStatement(this.db, query);
  }

  async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    this.db.exec("BEGIN");
    try {
      const results = statements.map((stmt) => {
        if (!(stmt instanceof SqliteD1PreparedStatement)) {
          throw new TypeError("Statement must be created via db.prepare()");
        }
        return stmt.executeInBatch<T>();
      });
      this.db.exec("COMMIT");
      return results;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  async exec(query: string): Promise<D1ExecResult> {
    this.db.exec(query);
    return { count: 1, duration: 0 };
  }

  withSession(): D1DatabaseSession {
    return {
      prepare: (query: string) => this.prepare(query),
      batch: <T = unknown>(statements: D1PreparedStatement[]) => this.batch<T>(statements),
      getBookmark: () => null,
    };
  }

  async dump(): Promise<ArrayBuffer> {
    return new ArrayBuffer(0);
  }
}

export function createTestD1(migrationPath?: string): D1Database {
  const sqlite = new DatabaseSync(":memory:");
  if (migrationPath !== undefined) {
    const migrationSql = readFileSync(migrationPath, "utf8");
    sqlite.exec(migrationSql);
  } else {
    const files = readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith(".sql"))
      .sort((a, b) => a.localeCompare(b));
    for (const file of files) {
      sqlite.exec(readFileSync(resolve(MIGRATIONS_DIR, file), "utf8"));
    }
  }
  return new SqliteD1Database(sqlite);
}
