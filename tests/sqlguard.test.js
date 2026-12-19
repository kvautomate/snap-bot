import { describe, it, expect } from 'vitest';
import {
  stripSqlComments, normalizeLimit, extractTables, guardSql, sqlSystemPrompt, MAX_LIMIT,
} from '../packages/shared/src/sqlguard.js';

describe('normalizeLimit', () => {
  it('caps existing limits', () => {
    const r = normalizeLimit('SELECT * FROM t LIMIT 50000');
    expect(r.limit).toBe(MAX_LIMIT);
    expect(r.sql.endsWith('LIMIT ' + MAX_LIMIT)).toBe(true);
  });
  it('adds a default limit', () => {
    const r = normalizeLimit('SELECT * FROM t');
    expect(r.limit).toBe(20);
    expect(r.sql).toContain('LIMIT 20');
  });
  it('handles MySQL offset syntax', () => {
    const r = normalizeLimit('SELECT * FROM t LIMIT 10, 300');
    expect(r.limit).toBe(MAX_LIMIT);
  });
});

describe('extractTables', () => {
  it('finds FROM and JOIN tables', () => {
    const t = extractTables('SELECT a.name FROM products a JOIN prices p ON p.id = a.id');
    expect(t).toContain('products');
    expect(t).toContain('prices');
  });
  it('ignores quoted keywords', () => {
    const t = extractTables("SELECT 'from' FROM orders");
    expect(t).toEqual(['orders']);
  });
});

describe('guardSql', () => {
  const schema = [{ table: 'products', columns: ['name', 'price'] }, { table: 'orders', columns: ['id'] }];
  it('accepts a clean select with allow-listed tables', () => {
    const r = guardSql('SELECT name, price FROM products', schema);
    expect(r.ok).toBe(true);
    expect(r.sql).toContain('LIMIT');
  });
  it('rejects writes and DDL', () => {
    for (const sql of [
      'DELETE FROM products',
      'DROP TABLE products',
      'INSERT INTO products VALUES (1)',
      'UPDATE products SET price = 0',
      'CREATE TABLE x (id int)',
      'PRAGMA table_info(products)',
      'ATTACH DATABASE "x" AS y',
    ]) {
      expect(guardSql(sql, schema).ok).toBe(false);
    }
  });
  it('rejects multiple statements and comments tricks', () => {
    expect(guardSql('SELECT 1; DROP TABLE products', schema).ok).toBe(false);
    expect(guardSql('SELECT * FROM products -- \n; DROP TABLE x', schema).ok).toBe(false);
    expect(guardSql('/* hidden */ DELETE FROM products', schema).ok).toBe(false);
  });
  it('rejects non-allow-listed tables', () => {
    const r = guardSql('SELECT * FROM users', schema);
    expect(r.ok).toBe(false);
    expect(r.error).toContain('users');
  });
  it('rejects non-SELECT statements', () => {
    expect(guardSql('EXPLAIN SELECT * FROM products', schema).ok).toBe(false);
  });
  it('handles quoted string keywords safely', () => {
    const r = guardSql("SELECT name FROM products WHERE name = 'drop table'", schema);
    expect(r.ok).toBe(true);
  });
  it('builds a schema prompt', () => {
    const p = sqlSystemPrompt(schema, 'sqlite');
    expect(p).toContain('TABLE products');
    expect(p).toContain('LIMIT');
  });
});
