/**
 * Whether one SQL statement only reads (spec §5.5; ADR-0106, ADR-0200), for the database panel.
 *
 * The statement is taken apart the way PostgreSQL's own scanner does it, so that what is judged is
 * what the server will run: comments and quoted strings are out of it, a quoted name is a name and
 * never a keyword. Then three things are asked. Is it one statement that begins with a read? Does
 * it hold a word that writes, or takes locks? And does it call a function nobody here can vouch
 * for? A `select` runs whatever it calls, and `select setval(…)` or a project's own
 * `delete_account(…)` are writes with a read's first word.
 *
 * Where the two readings could part ways (a quote behind a backslash, whose meaning is a server
 * setting; something left open) the answer is no.
 *
 * What this cannot see is what a name stands for in that database: a view, an operator or a column
 * computed by a function of the project's own. A provider with a read-only mode of its own is asked
 * for it as well (the manifest's `db.read_only_params`).
 */

type Token = {
  /** `word`: an unquoted name or keyword, in lower case. `name`: one that cannot be a keyword. */
  kind: "word" | "name" | "string" | "number" | "param" | "sign";
  text: string;
};

/** A statement that begins with one of these reads. */
const READ_STARTS = new Set(["select", "with", "explain", "show", "table", "values"]);

/**
 * Words that make a statement write, wherever they appear. A CTE can hide an INSERT behind a WITH,
 * so the test is the whole statement and not only how it begins — at the price of refusing a SELECT
 * whose own unquoted names spell one of these, which is a trade a read-only panel should take.
 */
const WRITES = new Set(
  `into insert update delete drop alter create truncate grant revoke copy call do vacuum analyze
  analyse merge refresh reindex cluster lock comment reset set begin commit rollback savepoint
  prepare execute listen notify discard`.split(/\s+/),
);

/** After `for`, these take row locks, which is a write to everybody waiting for the row. */
const LOCKS = new Set(["update", "share", "no", "key"]);

/**
 * Keywords that are followed by a bracket without calling anything a project could have defined:
 * SQL's own syntax, and the types that take a length (`cast(x as numeric(10, 2))`). A function
 * could only have one of these names in quotes, and a quoted name is never looked up here.
 */
const KEYWORDS = new Set(
  `all and any array as between bit both case cast char character coalesce current_time
  current_timestamp dec decimal distinct else except exists extract float from greatest group
  grouping having in intersect interval lateral leading least limit localtime
  localtimestamp not nullif numeric offset on only or overlay position row select some substring
  then time timestamp to trailing trim union using values varchar when where`.split(/\s+/),
);

/**
 * PostgreSQL's own functions that only read, and only what they are given or what the catalog says.
 * Left out on purpose: anything that changes state (`nextval`, `setval`, `set_config`), signals or
 * locks (`pg_terminate_backend`, `pg_advisory_lock`), waits (`pg_sleep`), reaches files, large
 * objects or the network, or runs SQL it is handed as text (`query_to_xml`, `ts_stat`). `log` is
 * left out because so many projects have one of their own, which is the one a text would reach.
 */
const READING_FUNCTIONS = new Set(
  `
  count sum avg min max array_agg string_agg json_agg jsonb_agg json_object_agg jsonb_object_agg
  bool_and bool_or every bit_and bit_or bit_xor any_value range_agg mode percentile_cont
  percentile_disc stddev stddev_pop stddev_samp variance var_pop var_samp corr covar_pop covar_samp
  regr_avgx regr_avgy regr_count regr_intercept regr_r2 regr_slope regr_sxx regr_sxy regr_syy

  row_number rank dense_rank percent_rank cume_dist ntile lag lead first_value last_value nth_value

  abs ceil ceiling floor round trunc sign sqrt cbrt exp ln log10 power pow mod div gcd lcm
  degrees radians pi sin cos tan cot asin acos atan atan2 random width_bucket factorial scale
  min_scale trim_scale

  lower upper initcap length char_length character_length octet_length bit_length ltrim rtrim btrim
  lpad rpad left right repeat replace reverse split_part starts_with strpos substr translate concat
  concat_ws format ascii chr md5 sha224 sha256 sha384 sha512 encode decode to_hex convert_from
  convert_to quote_ident quote_literal quote_nullable regexp_match regexp_matches regexp_replace
  regexp_split_to_array regexp_split_to_table regexp_count regexp_instr regexp_like regexp_substr
  string_to_array string_to_table array_to_string normalize

  now clock_timestamp statement_timestamp transaction_timestamp timeofday age date_trunc date_part
  date_bin to_char to_date to_timestamp to_number make_date make_time make_timestamp
  make_timestamptz make_interval justify_days justify_hours justify_interval isfinite

  date text bool int2 int4 int8 float4 float8 bpchar timestamptz timetz jsonb json uuid regclass
  regtype

  to_json to_jsonb row_to_json array_to_json json_build_object json_build_array jsonb_build_object
  jsonb_build_array json_object jsonb_object json_extract_path json_extract_path_text
  jsonb_extract_path jsonb_extract_path_text json_array_elements json_array_elements_text
  jsonb_array_elements jsonb_array_elements_text json_array_length jsonb_array_length json_each
  json_each_text jsonb_each jsonb_each_text json_object_keys jsonb_object_keys json_typeof
  jsonb_typeof json_strip_nulls jsonb_strip_nulls jsonb_set jsonb_insert jsonb_pretty
  jsonb_path_exists jsonb_path_match jsonb_path_query jsonb_path_query_array jsonb_path_query_first
  json_to_record json_to_recordset jsonb_to_record jsonb_to_recordset json_populate_record
  json_populate_recordset jsonb_populate_record jsonb_populate_recordset

  unnest array_length array_upper array_lower array_ndims array_dims cardinality array_append
  array_prepend array_cat array_position array_positions array_remove array_replace array_fill
  generate_series generate_subscripts

  isempty lower_inc upper_inc lower_inf upper_inf range_merge int4range int8range numrange tsrange
  tstzrange daterange

  to_tsvector to_tsquery plainto_tsquery phraseto_tsquery websearch_to_tsquery ts_rank ts_rank_cd
  ts_headline setweight strip numnode

  host network netmask masklen family gen_random_uuid

  version current_database current_schema current_schemas current_setting pg_typeof format_type
  obj_description col_description shobj_description pg_get_constraintdef pg_get_expr
  pg_get_functiondef pg_get_function_arguments pg_get_function_identity_arguments
  pg_get_function_result pg_get_indexdef pg_get_ruledef pg_get_serial_sequence pg_get_triggerdef
  pg_get_userbyid pg_get_viewdef pg_relation_size pg_table_size pg_indexes_size
  pg_total_relation_size pg_database_size pg_size_pretty pg_size_bytes pg_column_size to_regclass
  to_regtype pg_table_is_visible pg_has_role has_table_privilege has_schema_privilege
  has_column_privilege has_function_privilege pg_postmaster_start_time
  `
    .trim()
    .split(/\s+/),
);

const SPACE = /[ \t\n\r\f\v]+/y;
const LINE_COMMENT = /--[^\n\r]*/y;
const WORD = /[A-Za-z_\u0080-\uffff][A-Za-z0-9_$\u0080-\uffff]*/y;
const NUMBER = /(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?\d+)?/y;
const DOLLAR_TAG = /\$(?:[A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/y;
const PARAM = /\$\d+/y;
const PLAIN_STRING = /'(?:[^']|'')*'/y;
/** `E'…'`, where a backslash always escapes. */
const ESCAPE_STRING = /'(?:[^'\\]|''|\\[\s\S])*'/y;
const QUOTED_NAME = /"(?:[^"]|"")+"/y;
/** Every sign PostgreSQL's grammar or its operators are made of; a backtick is in neither. */
const SIGN = /::|[-+*/<>=~!@#%^&|?()[\],;:.]/y;

/** The statement's tokens, or null where it cannot be read for certain. */
function tokensOf(sql: string): Token[] | null {
  const tokens: Token[] = [];
  let at = 0;
  const take = (pattern: RegExp, from: number = at): string | null => {
    pattern.lastIndex = from;
    return pattern.exec(sql)?.[0] ?? null;
  };
  while (at < sql.length) {
    const blank = take(SPACE) ?? take(LINE_COMMENT);
    if (blank !== null) {
      at += blank.length;
      continue;
    }
    if (sql.startsWith("/*", at)) {
      // `/*!` is a comment here and a statement to some other databases.
      const end = sql.startsWith("/*!", at) ? null : endOfComment(sql, at);
      if (end === null) return null;
      at = end;
      continue;
    }
    // `E'…'`, `B'…'`, `X'…'`, `N'…'` and `U&'…'` are strings with a letter in front, and `U&"…"` a
    // name whose spelling hides what it says.
    const prefix = /^(?:[ebxn](?=')|u&(?=['"]))/i.exec(sql.slice(at, at + 3))?.[0] ?? "";
    const quote = sql[at + prefix.length];
    if (quote === "'") {
      const escaped = prefix.toLowerCase() === "e";
      const text = take(escaped ? ESCAPE_STRING : PLAIN_STRING, at + prefix.length);
      // `'\'` ends or goes on by a setting of the server's.
      if (text === null || (!escaped && text.includes("\\'"))) return null;
      tokens.push({ kind: "string", text });
      at += prefix.length + text.length;
      continue;
    }
    if (quote === '"') {
      const text = prefix ? null : take(QUOTED_NAME);
      if (text === null) return null;
      tokens.push({ kind: "name", text: text.slice(1, -1).replaceAll('""', '"') });
      at += text.length;
      continue;
    }
    const word = take(WORD);
    if (word !== null) {
      // After a dot any keyword is just a name: `notes.comment` is a column. Only A to Z have a
      // lower case to PostgreSQL.
      const label = isSign(tokens.at(-1), ".");
      const text = word.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
      tokens.push({ kind: label ? "name" : "word", text });
      at += word.length;
      continue;
    }
    const number = take(NUMBER);
    if (number !== null) {
      tokens.push({ kind: "number", text: number });
      at += number.length;
      continue;
    }
    const tag = take(DOLLAR_TAG);
    if (tag !== null) {
      const end = sql.indexOf(tag, at + tag.length);
      if (end < 0) return null;
      tokens.push({ kind: "string", text: sql.slice(at, end + tag.length) });
      at = end + tag.length;
      continue;
    }
    const param = take(PARAM);
    const sign = param === null ? take(SIGN) : null;
    const text = param ?? sign;
    if (text === null) return null;
    tokens.push({ kind: param === null ? "sign" : "param", text });
    at += text.length;
  }
  return tokens;
}

/** Where a block comment ends; they nest. Null when it never does. */
function endOfComment(sql: string, start: number): number | null {
  let depth = 0;
  for (let at = start; at < sql.length; ) {
    if (sql.startsWith("/*", at)) {
      depth += 1;
      at += 2;
    } else if (sql.startsWith("*/", at)) {
      depth -= 1;
      at += 2;
      if (depth === 0) return at;
    } else {
      at += 1;
    }
  }
  return null;
}

function isWord(token: Token | undefined, ...texts: string[]): boolean {
  return token?.kind === "word" && texts.includes(token.text);
}

function isSign(token: Token | undefined, text: string): boolean {
  return token?.kind === "sign" && token.text === text;
}

function isName(token: Token | undefined): boolean {
  return token?.kind === "word" || token?.kind === "name";
}

/** The index of the bracket that closes the one at `open`, or the end. */
function closing(tokens: Token[], open: number): number {
  let depth = 0;
  for (let i = open; i < tokens.length; i++) {
    if (isSign(tokens[i], "(")) depth += 1;
    else if (isSign(tokens[i], ")") && --depth === 0) return i;
  }
  return tokens.length;
}

/**
 * Which names are a WITH clause giving a query a name and its columns: `with t(a, b) as (…), u(c)
 * as (…)`. By its place only: `from f(1) as (a int)` looks the same and is a call.
 */
function queryNames(tokens: Token[]): Set<number> {
  const names = new Set<number>();
  for (let i = 0; i < tokens.length; i++) {
    if (!isWord(tokens[i], "with") || isWord(tokens[i + 1], "ordinality")) continue;
    let at = isWord(tokens[i + 1], "recursive") ? i + 2 : i + 1;
    for (;;) {
      const name = at;
      if (!isName(tokens[at++])) break;
      if (isSign(tokens[at], "(")) at = closing(tokens, at) + 1;
      if (!isWord(tokens[at++], "as")) break;
      if (isWord(tokens[at], "not")) at += 1;
      if (isWord(tokens[at], "materialized")) at += 1;
      if (!isSign(tokens[at], "(")) break;
      names.add(name);
      at = closing(tokens, at) + 1;
      if (!isSign(tokens[at++], ",")) break;
    }
  }
  return names;
}

/** Keywords an expression comes after, besides the ones in KEYWORDS. */
const BEFORE_EXPRESSIONS = new Set(
  `asymmetric by collate cross escape for full ilike inner is join lateral like natural placing
  symmetric variadic zone`.split(/\s+/),
);

/** The index of the bracket that opens what the one at `close` closes, or -1. */
function opening(tokens: Token[], close: number): number {
  let depth = 0;
  for (let i = close; i >= 0; i--) {
    if (isSign(tokens[i], ")")) depth += 1;
    else if (isSign(tokens[i], "(") && --depth === 0) return i;
  }
  return -1;
}

/**
 * Whether an expression, or a table, can have ended at `i`. A bracket ends one, except the bracket
 * of `distinct on (…)`: what follows that is an expression of its own, `distinct on (id) f(id)`.
 */
function endsSomething(tokens: Token[], i: number): boolean {
  const token = tokens[i];
  if (!token) return false;
  if (token.kind === "word") {
    return !KEYWORDS.has(token.text) && !BEFORE_EXPRESSIONS.has(token.text);
  }
  if (token.kind !== "sign") return true;
  if (token.text === "]") return true;
  if (token.text !== ")") return false;
  const open = opening(tokens, i);
  return !(isWord(tokens[open - 1], "on") && isWord(tokens[open - 2], "distinct"));
}

/**
 * Whether the name that is at `i`, and begins at `from` when it has a schema, is syntax there: it
 * has a bracket after it and calls nothing.
 */
function isSyntax(tokens: Token[], from: number, i: number, names: Set<number>): boolean {
  const word = tokens[i];
  const start = tokens[from - 1];
  // A type and its length after `::`, and an alias and its columns (or a type) after `as`.
  if (isSign(start, "::") || isWord(start, "as") || names.has(i)) return true;
  if (word?.kind !== "word") return false;
  if (KEYWORDS.has(word.text)) return true;
  // The rest are ordinary names everywhere but in the one place each of them belongs.
  const before = tokens[i - 1];
  switch (word.text) {
    case "over":
    case "filter":
    case "overlaps":
      return isSign(before, ")") && endsSomething(tokens, i - 1);
    case "like":
    case "ilike":
      return endsSomething(tokens, isWord(before, "not") ? i - 2 : i - 1);
    case "by":
      return isWord(before, "group", "order", "partition");
    case "join":
      return isWord(before, "cross", "full", "inner", "natural") || endsSomething(tokens, i - 1);
    case "sets":
      return isWord(before, "grouping");
    case "rollup":
    case "cube":
      return isWord(before, "by") && isWord(tokens[i - 2], "group");
    case "materialized":
      return isWord(before, "not") && isWord(tokens[i - 2], "as");
    case "varying":
      return isWord(before, "character", "char", "bit");
    case "explain":
      return i === 0;
    case "bernoulli":
    case "system":
      return isWord(before, "tablesample");
    default:
      return false;
  }
}

/** Why a statement is refused, for the person who wrote it. */
export type SqlRefusal = {
  message: string;
  /** The function it called, when that is why. */
  function?: string;
};

const ELSEWHERE = "that needs a session and a permission prompt";

/** What the statement does besides reading, or null when it only reads. */
export function sqlRefusal(sql: string): SqlRefusal | null {
  const tokens = tokensOf(sql);
  if (!tokens) {
    return {
      message:
        "the database panel could not read that statement for certain: a quote, a comment or a character in it can be taken two ways",
    };
  }
  while (isSign(tokens.at(-1), ";")) tokens.pop();
  const first = tokens[0];
  if (!first) return { message: "there is no statement to run" };
  // A read followed by a write is not a read.
  if (tokens.some((token) => isSign(token, ";"))) {
    return { message: "the database panel runs one statement at a time" };
  }
  if (first.kind !== "word" || !READ_STARTS.has(first.text)) {
    return {
      message: `the database panel reads: a statement begins with select, with, explain, show, table or values. Anything that writes is not for here; ${ELSEWHERE}`,
    };
  }
  const names = queryNames(tokens);
  for (const [i, token] of tokens.entries()) {
    const next = tokens[i + 1];
    const locks = isWord(token, "for") && next?.kind === "word" && LOCKS.has(next.text);
    if (locks || (token.kind === "word" && WRITES.has(token.text))) {
      const word = locks ? `for ${next?.text}` : token.text;
      return {
        message: `the database panel reads, and "${word}" makes a statement write or lock; ${ELSEWHERE}. If it is the name of a table or a column, put it in double quotes`,
      };
    }
    if (!isSign(next, "(") || !isName(token)) continue;
    // The name in full: a schema in front of a function says which one it is.
    let from = i;
    while (isSign(tokens[from - 1], ".") && isName(tokens[from - 2])) from -= 2;
    if (isSyntax(tokens, from, i, names)) continue;
    const parts = tokens.slice(from, i + 1).filter((part) => !isSign(part, "."));
    const builtIn =
      !isSign(tokens[from - 1], ".") &&
      (parts.length === 1 || (parts.length === 2 && parts[0]?.text === "pg_catalog"));
    if (builtIn && READING_FUNCTIONS.has(token.text)) continue;
    const called = parts.map((part) => part.text).join(".");
    const alias = endsSomething(tokens, from - 1)
      ? `. If ${called} is the name you are giving a table, write "as ${called}(…)"`
      : "";
    return {
      function: called,
      message: `the database panel reads, and it cannot tell what ${called}() does: only PostgreSQL's own functions that read, such as count, lower, now or date_trunc, are called from here. Any other may write, and ${ELSEWHERE}${alias}`,
    };
  }
  return null;
}

/** A statement that only reads. Anything else is refused, whatever the server would have allowed. */
export function isReadOnlySql(sql: string): boolean {
  return sqlRefusal(sql) === null;
}
