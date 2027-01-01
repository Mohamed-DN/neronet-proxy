const crypto = require('node:crypto');

const unique = () => crypto.randomBytes(32).toString('hex');

/** A value the column takes, by its type alone. */
function plainValue({ type, most }) {
  if (/char|text/.test(type)) return unique().slice(0, most ?? 64);
  if (/timestamp|date/.test(type)) return new Date();
  if (/json/.test(type)) return '{}';
  if (type === 'boolean') return false;
  if (type === 'uuid') return crypto.randomUUID();
  if (type === 'inet') return '192.0.2.7';
  if (type === 'cidr') return '192.0.2.0/24';
  if (type === 'bytea') return Buffer.from(unique(), 'hex');
  if (type === 'ARRAY') return [];
  return 1;
}

/**
 * Puts a row into each of `tables`, for the tests of what an erasure leaves. What a column needs is made from its type, and a
 * reference takes the newest row of its table; where that is not enough, `own` says the rest. Returns the tables that
 * stayed without, with the reason.
 */
async function fillTables(pool, { tables, own = {} }) {
  const { rows: columns } = await pool.query(
    `SELECT c.table_name AS "table", c.column_name AS name, c.data_type AS type, c.character_maximum_length AS most
       FROM information_schema.columns c
      WHERE c.table_schema = 'public' AND c.is_nullable = 'NO' AND c.column_default IS NULL AND c.is_identity = 'NO'
        AND c.is_generated = 'NEVER'
      ORDER BY c.table_name, c.ordinal_position`
  );
  const { rows: links } = await pool.query(
    `SELECT k.conrelid::regclass::text AS "table", mine.attname AS name, k.confrelid::regclass::text AS target,
            theirs.attname AS target_column
       FROM pg_constraint k CROSS JOIN LATERAL UNNEST(k.conkey, k.confkey) AS pair (a, b)
       JOIN pg_attribute mine ON mine.attrelid = k.conrelid AND mine.attnum = pair.a
       JOIN pg_attribute theirs ON theirs.attrelid = k.confrelid AND theirs.attnum = pair.b
      WHERE k.contype = 'f' ORDER BY cardinality(k.conkey)`
  );
  const { rows: checks } = await pool.query(
    `SELECT conrelid::regclass::text AS "table", pg_get_constraintdef(oid) AS rule FROM pg_constraint WHERE contype = 'c'`
  );
  /** The first of the words a column may hold. */
  const firstWord = ({ table, name }) => {
    const words = new RegExp(`\\(?\\b${name}\\)?(?:::text)? = ANY \\(+ARRAY\\['([^']+)'`);
    return checks
      .filter((one) => one.table === table)
      .map((one) => words.exec(one.rule)?.[1])
      .find(Boolean);
  };
  const valueOf = async (column) => {
    const link = links.find((one) => one.table === column.table && one.name === column.name);
    if (!link) return firstWord(column) ?? plainValue(column);
    const { rows } = await pool.query(
      `SELECT ${link.target_column} AS value FROM ${link.target} ORDER BY ctid DESC LIMIT 1`
    );
    if (rows.length === 0) throw new Error(`${link.target} is empty`);
    return rows[0].value;
  };
  const fill = async (table) => {
    const row = { ...own[table] };
    for (const column of columns.filter((one) => one.table === table)) {
      if (!(column.name in row)) row[column.name] = await valueOf(column);
    }
    const names = Object.keys(row);
    const values = names.length
      ? `(${names.join(', ')}) VALUES (${names.map((_, i) => `$${i + 1}`).join(', ')})`
      : 'DEFAULT VALUES';
    await pool.query(`INSERT INTO ${table} ${values}`, Object.values(row));
  };

  let waiting = tables;
  let why = {};
  // Round after round, for those that wait for a row of another table.
  for (let before = Infinity; waiting.length > 0 && waiting.length < before; waiting = Object.keys(why)) {
    before = waiting.length;
    why = {};
    for (const table of waiting) {
      await fill(table).catch((err) => {
        why[table] = err.message;
      });
    }
  }
  return why;
}

module.exports = { fillTables };
