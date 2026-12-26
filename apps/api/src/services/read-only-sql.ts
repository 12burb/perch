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
 * setting; something left open) the answer is no. Every refusal names what it is about and says what
 * to write in its place.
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
 * SQL's own forms that are written like a call: `json_value(meta, '$.plan')`, `xmlelement(name a)`.
 * Without quotes these names are nothing else to PostgreSQL, from the version on that has the form.
 */
const FORMS = new Set(
  `json_array json_arrayagg json_exists json_objectagg json_query json_scalar json_serialize
  json_table json_value xmlattributes xmlconcat xmlelement xmlexists xmlforest xmlnamespaces xmlparse
  xmlpi xmlroot xmlserialize xmltable`.split(/\s+/),
);

/**
 * PostgreSQL's own functions that only compute from what they are given, or read what the server
 * knows: the chapter "Functions and Operators" of its manual gone through section by section
 * (ADR-0200 says how), with the types that are written as a function (`date(placed_at)`). Left out on
 * purpose: anything that changes state (`nextval`, `setval`, `set_config`), signals or locks
 * (`pg_terminate_backend`, `pg_advisory_lock`), waits (`pg_sleep`), reaches files, large objects or the
 * network, or runs SQL it is handed as text (`query_to_xml`, `ts_stat`, `ts_rewrite`). The test
 * "PostgreSQL's documented functions" holds both halves against the manual and a real server.
 */
const READING_FUNCTIONS = new Set(
  [
    // Comparison and mathematics.
    `num_nonnulls num_nulls
    abs cbrt ceil ceiling degrees div erf erfc exp factorial floor gamma gcd lcm lgamma ln log10
    min_scale mod pi pow power radians random random_normal round scale sign sqrt trim_scale trunc
    width_bucket
    acos acosd asin asind atan atan2 atan2d atand cos cosd cot cotd sin sind tan tand
    acosh asinh atanh cosh sinh tanh`,

    // Text, binary strings and patterns.
    `ascii bit_length btrim casefold char_length character_length chr concat concat_ws format initcap
    left length lower lpad ltrim md5 normalize octet_length overlay parse_ident pg_client_encoding
    position quote_ident quote_literal quote_nullable repeat replace reverse right rpad rtrim
    split_part starts_with string_to_array string_to_table strpos substr substring to_ascii to_bin
    to_hex to_oct translate unicode_assigned unistr upper
    regexp_count regexp_instr regexp_like regexp_match regexp_matches regexp_replace
    regexp_split_to_array regexp_split_to_table regexp_substr
    bit_count convert convert_from convert_to crc32 crc32c decode encode get_bit get_byte set_bit
    set_byte sha224 sha256 sha384 sha512`,

    // Formatting, dates and times.
    `to_char to_date to_number to_timestamp
    age clock_timestamp date_add date_bin date_part date_subtract date_trunc isfinite justify_days
    justify_hours justify_interval make_date make_interval make_time make_timestamp make_timestamptz
    now statement_timestamp timeofday timezone transaction_timestamp`,

    // Types written as a function.
    `bool bpchar date float4 float8 int2 int4 int8 json jsonb regclass regtype text timestamptz timetz
    uuid`,

    // Enums, geometry and network addresses.
    `enum_first enum_last enum_range
    area bound_box box center circle diagonal diameter height isclosed isopen line lseg npoints path
    pclose point polygon popen radius slope width
    abbrev family host hostmask inet_merge inet_same_family macaddr8_set7bit masklen netmask network
    set_masklen`,

    // Text search.
    `array_to_tsvector get_current_ts_config json_to_tsvector jsonb_to_tsvector numnode
    phraseto_tsquery plainto_tsquery querytree setweight strip to_tsquery to_tsvector ts_debug
    ts_delete ts_filter ts_headline ts_lexize ts_parse ts_rank ts_rank_cd ts_token_type tsquery_phrase
    tsvector_to_array websearch_to_tsquery`,

    // UUIDs and XML.
    `gen_random_uuid uuid_extract_timestamp uuid_extract_version uuidv4 uuidv7
    database_to_xml database_to_xml_and_xmlschema database_to_xmlschema schema_to_xml
    schema_to_xml_and_xmlschema schema_to_xmlschema table_to_xml table_to_xml_and_xmlschema
    table_to_xmlschema xml_is_well_formed xml_is_well_formed_content xml_is_well_formed_document
    xmlagg xmlcomment xmltext xpath xpath_exists`,

    // JSON.
    `array_to_json json_array_elements json_array_elements_text json_array_length json_build_array
    json_build_object json_each json_each_text json_extract_path json_extract_path_text json_object
    json_object_keys json_populate_record json_populate_recordset json_strip_nulls json_to_record
    json_to_recordset json_typeof row_to_json to_json
    jsonb_array_elements jsonb_array_elements_text jsonb_array_length jsonb_build_array
    jsonb_build_object jsonb_each jsonb_each_text jsonb_extract_path jsonb_extract_path_text
    jsonb_insert jsonb_object jsonb_object_keys jsonb_populate_record jsonb_populate_record_valid
    jsonb_populate_recordset jsonb_pretty jsonb_set jsonb_set_lax jsonb_strip_nulls jsonb_to_record
    jsonb_to_recordset jsonb_typeof to_jsonb
    jsonb_path_exists jsonb_path_exists_tz jsonb_path_match jsonb_path_match_tz jsonb_path_query
    jsonb_path_query_array jsonb_path_query_array_tz jsonb_path_query_first
    jsonb_path_query_first_tz jsonb_path_query_tz`,

    // Arrays, ranges, and rows out of nothing.
    `array_append array_cat array_dims array_fill array_length array_lower array_ndims array_position
    array_positions array_prepend array_remove array_replace array_reverse array_sample
    array_shuffle array_sort array_to_string array_upper cardinality trim_array unnest
    daterange int4range int8range numrange tsrange tstzrange
    datemultirange int4multirange int8multirange nummultirange tsmultirange tstzmultirange
    isempty lower_inc lower_inf multirange range_merge upper_inc upper_inf
    generate_series generate_subscripts`,

    // Aggregates and window functions.
    `any_value array_agg avg bit_and bit_or bit_xor bool_and bool_or count every max min mode
    percentile_cont percentile_disc range_agg range_intersect_agg string_agg sum
    json_agg json_agg_strict json_object_agg json_object_agg_strict json_object_agg_unique
    json_object_agg_unique_strict jsonb_agg jsonb_agg_strict jsonb_object_agg
    jsonb_object_agg_strict jsonb_object_agg_unique jsonb_object_agg_unique_strict
    corr covar_pop covar_samp regr_avgx regr_avgy regr_count regr_intercept regr_r2 regr_slope
    regr_sxx regr_sxy regr_syy stddev stddev_pop stddev_samp var_pop var_samp variance
    cume_dist dense_rank first_value lag last_value lead nth_value ntile percent_rank rank
    row_number`,

    // Sequences: where this session is, never the next number.
    `currval lastval`,

    // Who and where the session is, and what it may do.
    `current_database current_query current_schema current_schemas current_setting inet_client_addr
    inet_client_port inet_server_addr inet_server_port pg_backend_pid pg_blocking_pids
    pg_conf_load_time pg_get_loaded_modules pg_is_other_temp_schema pg_jit_available
    pg_listening_channels pg_my_temp_schema pg_notification_queue_usage pg_numa_available
    pg_postmaster_start_time pg_safe_snapshot_blocking_pids pg_settings_get_flags pg_trigger_depth
    icu_unicode_version unicode_version version
    acldefault aclexplode has_any_column_privilege has_column_privilege has_database_privilege
    has_foreign_data_wrapper_privilege has_function_privilege has_language_privilege
    has_largeobject_privilege has_parameter_privilege has_schema_privilege has_sequence_privilege
    has_server_privilege has_table_privilege has_tablespace_privilege has_type_privilege makeaclitem
    pg_get_acl pg_has_role row_security_active`,

    // What the catalogs say.
    `col_description format_type obj_description pg_basetype pg_char_to_encoding
    pg_collation_actual_version pg_database_collation_actual_version pg_describe_object
    pg_encoding_to_char pg_get_catalog_foreign_keys pg_get_constraintdef pg_get_expr
    pg_get_function_arguments pg_get_function_identity_arguments pg_get_function_result
    pg_get_functiondef pg_get_indexdef pg_get_keywords pg_get_object_address
    pg_get_partition_constraintdef pg_get_partkeydef pg_get_ruledef pg_get_serial_sequence
    pg_get_statisticsobjdef pg_get_triggerdef pg_get_userbyid pg_get_viewdef pg_identify_object
    pg_identify_object_as_address pg_index_column_has_property pg_index_has_property
    pg_indexam_has_property pg_input_error_info pg_input_is_valid pg_mcv_list_items
    pg_options_to_table pg_partition_ancestors pg_partition_root pg_partition_tree pg_typeof
    shobj_description to_regclass to_regcollation to_regnamespace to_regoper to_regoperator
    to_regproc to_regprocedure to_regrole to_regtype to_regtypemod
    pg_collation_is_visible pg_conversion_is_visible pg_function_is_visible pg_opclass_is_visible
    pg_operator_is_visible pg_opfamily_is_visible pg_statistics_obj_is_visible pg_table_is_visible
    pg_ts_config_is_visible pg_ts_dict_is_visible pg_ts_parser_is_visible pg_ts_template_is_visible
    pg_type_is_visible`,

    // Sizes and storage.
    `pg_column_compression pg_column_size pg_column_toast_chunk_id pg_database_size
    pg_filenode_relation pg_indexes_size pg_relation_filenode pg_relation_filepath pg_relation_size
    pg_size_bytes pg_size_pretty pg_table_size pg_tablespace_databases pg_tablespace_location
    pg_tablespace_size pg_total_relation_size`,

    // Transactions, the write-ahead log and replication, as they stand.
    `mxid_age pg_current_snapshot pg_current_xact_id_if_assigned pg_get_multixact_members
    pg_last_committed_xact pg_snapshot_xip pg_snapshot_xmax pg_snapshot_xmin pg_visible_in_snapshot
    pg_xact_commit_timestamp pg_xact_commit_timestamp_origin pg_xact_status
    txid_current_if_assigned txid_current_snapshot txid_snapshot_xip txid_snapshot_xmax
    txid_snapshot_xmin txid_status txid_visible_in_snapshot
    pg_current_wal_flush_lsn pg_current_wal_insert_lsn pg_current_wal_lsn
    pg_get_wal_replay_pause_state pg_get_wal_resource_managers pg_get_wal_summarizer_state
    pg_is_in_recovery pg_is_wal_replay_paused pg_last_wal_receive_lsn pg_last_wal_replay_lsn
    pg_last_xact_replay_timestamp pg_replication_origin_oid pg_replication_origin_session_is_setup
    pg_split_walfile_name pg_wal_lsn_diff pg_walfile_name pg_walfile_name_offset`,
  ].flatMap((family) => family.trim().split(/\s+/)),
);

/**
 * PostgreSQL's own as well, and they only compute. But many projects have a `log(…)` or a
 * `broadcast(…)` of their own that writes or sends, and that is the one a text would reach. So these
 * are called by their full name only, `pg_catalog.log(total)`, which can be nobody else's.
 */
const READING_BY_FULL_NAME = new Set(["log", "broadcast"]);

/** What to write in place of a function that is left out, where something else has the answer. */
const INSTEAD = new Map([
  ["nextval", "To see where a sequence is, select last_value from it"],
  ["pg_sequence_last_value", "To see where a sequence is, select last_value from it"],
  ["pg_current_xact_id", "Write pg_current_xact_id_if_assigned(), which takes no number"],
  ["txid_current", "Write txid_current_if_assigned(), which takes no number"],
]);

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

/** For a text the server could end in two places: what `'\'` means is a setting of its own. */
const BACKSLASH = `a backslash just before a quote can be taken two ways. Write E'…\\\\' for a text that ends in a backslash, with every backslash in it doubled, and '' for a quote inside a text. After LIKE leave escape '\\' out, since that is the default, or take another character, as in escape '!'`;

/** The statement's tokens or, where it cannot be read for certain, what cannot and what to write. */
function tokensOf(sql: string): Token[] | string {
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
      if (sql.startsWith("/*!", at)) {
        return "/*! begins a comment here and a statement in other databases. Put a space after /*";
      }
      const end = endOfComment(sql, at);
      if (end === null) return "a comment begins with /* and never ends. Close it with */";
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
      if (text === null) return "a text begins with a single quote and never ends. Close it";
      // `'\'` ends or goes on by a setting of the server's.
      if (!escaped && text.includes("\\'")) return BACKSLASH;
      tokens.push({ kind: "string", text });
      at += prefix.length + text.length;
      continue;
    }
    if (quote === '"') {
      if (prefix) return `U&"…" hides what a name says. Write the name itself in double quotes`;
      const text = take(QUOTED_NAME);
      if (text === null) return "a name in double quotes is empty or never ends. Close it";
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
      if (end < 0) return `a text begins with ${tag} and never ends. Close it with ${tag}`;
      tokens.push({ kind: "string", text: sql.slice(at, end + tag.length) });
      at = end + tag.length;
      continue;
    }
    const param = take(PARAM);
    const sign = param === null ? take(SIGN) : null;
    const text = param ?? sign;
    if (text === null) {
      const sign = String.fromCodePoint(sql.codePointAt(at) ?? 0);
      return `${sign} means nothing to PostgreSQL there. A text goes in single quotes, and a name in double ones`;
    }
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
 * Whether an expression, or a table, can have ended at `i`. A bracket ends one, except the brackets
 * of `distinct on (…)` and `operator(…)`: what follows those is an expression of its own, as in
 * `distinct on (id) f(id)`.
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
  const before = opening(tokens, i) - 1;
  if (isWord(tokens[before], "operator")) return false;
  return !(isWord(tokens[before], "on") && isWord(tokens[before - 1], "distinct"));
}

/** Where the name that ends at `i` begins: at its schema, when it has one. */
function startOfName(tokens: Token[], i: number): number {
  let from = i;
  while (isSign(tokens[from - 1], ".") && isName(tokens[from - 2])) from -= 2;
  return from;
}

/** The words a table in a FROM clause can come after, besides a comma and an opening bracket. */
const BEFORE_TABLES = ["from", "join", "lateral"];

/**
 * Whether the name at `i` is one a table is given, with names for its columns and no `as`:
 * `from (values (1, 'a')) v(id, label)`, `from unnest(tags) with ordinality t(tag, n)`. By its place:
 * straight after the bracket that ends a query, a list or a call in a FROM clause, where
 * PostgreSQL's grammar has no call. And by its own brackets, which hold names and types only.
 */
function namesColumns(tokens: Token[], i: number): boolean {
  const counted = isWord(tokens[i - 1], "ordinality") && isWord(tokens[i - 2], "with");
  const end = counted ? i - 3 : i - 1;
  if (!isSign(tokens[end], ")") || !endsSomething(tokens, end)) return false;
  let start = opening(tokens, end);
  const called = tokens[start - 1];
  if (isName(called) && !isWord(called, ...BEFORE_TABLES)) start = startOfName(tokens, start - 1);
  const before = tokens[start - 1];
  const inFrom = isWord(before, ...BEFORE_TABLES) || isSign(before, ",") || isSign(before, "(");
  const columns = tokens.slice(i + 2, closing(tokens, i + 1));
  return (
    inFrom &&
    columns.length > 0 &&
    columns.every((one) => isName(one) || one.kind === "number" || /^[,.[\]()]$/.test(one.text))
  );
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
  if (from === i && namesColumns(tokens, i)) return true;
  if (word?.kind !== "word") return false;
  if (KEYWORDS.has(word.text) || FORMS.has(word.text)) return true;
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
    // `json_table(items, '$[*]' as line passing 1 as n columns (…))`; a text has no call after it.
    case "passing":
      return before?.kind === "string";
    case "columns":
      return before?.kind === "string" || (isName(before) && isWord(tokens[i - 2], "as"));
    case "for":
      return isWord(before, "collation");
    case "bernoulli":
    case "system":
      return isWord(before, "tablesample");
    default:
      return false;
  }
}

/**
 * What EXPLAIN is given to explain: where that begins, and which words before it say to run it.
 * PostgreSQL has two spellings of that word, and an option may stand in double quotes.
 */
function explained(tokens: Token[]): { begins: number; runs: Set<number> } {
  const runs = new Set<number>();
  const analyzes = (i: number) =>
    /^analy[sz]e$/.test(isName(tokens[i]) ? (tokens[i]?.text ?? "") : "");
  if (!isWord(tokens[0], "explain")) return { begins: 0, runs };
  const option = tokens[2];
  if (isSign(tokens[1], "(") && isName(option) && !isWord(option, ...READ_STARTS)) {
    const end = closing(tokens, 1);
    for (let i = 2; i < end; i++) {
      if (analyzes(i) && (i === 2 || isSign(tokens[i - 1], ","))) runs.add(i);
    }
    return { begins: end + 1, runs };
  }
  let begins = 1;
  if (tokens[begins]?.kind === "word" && analyzes(begins)) runs.add(begins++);
  if (isWord(tokens[begins], "verbose")) begins += 1;
  return { begins, runs };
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
  if (typeof tokens === "string") {
    return { message: `the database panel could not read that statement for certain: ${tokens}` };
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
  const plan = explained(tokens);
  const names = queryNames(tokens);
  for (const [i, token] of tokens.entries()) {
    if (plan.runs.has(i)) {
      if (token.text === "analyze") continue;
      // The other spelling stays refused, as the test of ADR-0106 has it, and is told this one.
      return {
        message: `the database panel takes explain analyze in that spelling only: write "analyze" for "${token.text}"`,
      };
    }
    const next = tokens[i + 1];
    if (isWord(token, "for") && next?.kind === "word" && LOCKS.has(next.text)) {
      return {
        message: `the database panel reads, and "for ${next.text}" locks the rows for everybody else. Leave it out to read them; ${ELSEWHERE}`,
      };
    }
    if (token.kind === "word" && WRITES.has(token.text)) {
      return {
        message: `the database panel reads, and "${token.text}" makes a statement write or lock; ${ELSEWHERE}. If it is the name of a table or a column, put it in double quotes`,
      };
    }
    if (!isSign(next, "(") || !isName(token)) continue;
    // The name in full: a schema in front of a function says which one it is.
    const from = startOfName(tokens, i);
    if (isSyntax(tokens, from, i, names)) continue;
    const parts = tokens.slice(from, i + 1).filter((part) => !isSign(part, "."));
    const inFull = parts.length === 2 && parts[0]?.text === "pg_catalog";
    const builtIn = !isSign(tokens[from - 1], ".") && (parts.length === 1 || inFull);
    if (builtIn && READING_FUNCTIONS.has(token.text)) continue;
    const oftenTheirs = builtIn && READING_BY_FULL_NAME.has(token.text);
    if (oftenTheirs && inFull) continue;
    const called = parts.map((part) => part.text).join(".");
    // What a name after a table most likely is comes first, with what to write.
    const alias =
      from === i && endsSomething(tokens, i - 1)
        ? `if ${called} is the name you are giving a table, write "as ${called}(…)". If it is a function, `
        : "";
    const why = oftenTheirs
      ? `it cannot tell PostgreSQL's own from the ${called}() many projects have, which may write. Write pg_catalog.${called}(…) for PostgreSQL's; the other needs a session and a permission prompt`
      : `it is not on the list of PostgreSQL's own functions that only read, such as count, lower, now or date_trunc. Any other may write, and ${ELSEWHERE}`;
    const instead = builtIn ? INSTEAD.get(token.text) : undefined;
    return {
      function: called,
      message: `${alias}the database panel does not run ${called}(): ${why}${instead ? `. ${instead}` : ""}`,
    };
  }
  // EXPLAIN ANALYZE runs what it explains, so that is held to the same first word.
  if (plan.runs.size > 0) {
    let begins = plan.begins;
    while (isSign(tokens[begins], "(")) begins += 1;
    if (!isWord(tokens[begins], "select", "with", "table", "values")) {
      return {
        message:
          "explain analyze runs the statement after it, so that one has to be a read as well: it begins with select, with, table or values. Anything else needs a session and a permission prompt",
      };
    }
  }
  return null;
}

/** A statement that only reads. Anything else is refused, whatever the server would have allowed. */
export function isReadOnlySql(sql: string): boolean {
  return sqlRefusal(sql) === null;
}
