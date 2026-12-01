import { debug } from './debug.js';

/** @type {Promise<any|null>|null} */
let loading = null;

/**
 * Load `node:sqlite` (Node >= 22.13, or 22.5+ with --experimental-sqlite) if this runtime has it, without printing
 * its ExperimentalWarning. Resolves to null on older runtimes.
 * @returns {Promise<any|null>}
 */
export function loadSqlite() {
  if (!loading) {
    loading = (async () => {
      const original = process.emitWarning;
      // @ts-ignore - temporary filter for the one warning node:sqlite emits on load
      process.emitWarning = function (warning, ...rest) {
        if (String(warning && /** @type {any} */ (warning).message ? /** @type {any} */ (warning).message : warning).includes('SQLite')) return;
        // @ts-ignore
        return original.call(process, warning, ...rest);
      };
      try {
        const mod = await import('node:sqlite');
        return mod && mod.DatabaseSync ? mod : null;
      } catch (err) {
        debug('sqlite', `node:sqlite unavailable (${/** @type {Error} */ (err).message})`);
        return null;
      } finally {
        process.emitWarning = original;
      }
    })();
  }
  return loading;
}

/**
 * Open a SQLite database read-only, or return null.
 * @param {string} file
 */
export async function openReadOnly(file) {
  const sqlite = await loadSqlite();
  if (!sqlite) return null;
  try {
    return new sqlite.DatabaseSync(file, { readOnly: true });
  } catch (err) {
    debug('sqlite', `cannot open ${file.split(/[\\/]/).pop()} (${/** @type {Error} */ (err).message})`);
    return null;
  }
}

/**
 * Column names of a table (empty set when the table does not exist).
 * @param {any} db
 * @param {string} table
 * @returns {Set<string>}
 */
export function tableColumns(db, table) {
  try {
    return new Set(db.prepare(`PRAGMA table_info("${table.replace(/"/g, '')}")`).all().map((/** @type {any} */ r) => r.name));
  } catch {
    return new Set();
  }
}
