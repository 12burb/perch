/**
 * The functions PostgreSQL's manual documents, for the test that holds the database panel's list of
 * reading functions against them (ADR-0200).
 *
 * `DOCUMENTED` is every name with a signature in the chapter "Functions and Operators" of
 * PostgreSQL 18: in `doc/src/sgml/func.sgml` of its source, each `<function>name</function>` followed
 * by a bracket, by the section it is first in. `json_table`, `xmlparse`, `xmlserialize` and
 * `pg_sleep` are set in another way there and were added by hand. For a new version of PostgreSQL, do
 * the same again: the test names each function nobody has looked at yet, and it goes either on
 * `READING_FUNCTIONS` in `src/services/read-only-sql.ts` or in `LEFT_OUT` here, by what the manual
 * says it does.
 */

export const DOCUMENTED: Record<string, string> = {
  comparison: "num_nonnulls num_nulls",
  math: `
    abs cbrt ceil ceiling degrees div erf erfc exp factorial floor gamma gcd lcm lgamma ln log log10
    min_scale mod pi power radians round scale sign sqrt trim_scale trunc width_bucket random
    random_normal setseed acos acosd asin asind atan atand atan2 atan2d cos cosd cot cotd sin sind
    tan tand sinh cosh tanh asinh acosh atanh`,
  string: `
    btrim bit_length char_length character_length lower lpad ltrim normalize octet_length overlay
    position rpad rtrim substring trim unicode_assigned upper ascii chr concat concat_ws format
    initcap casefold left length md5 parse_ident pg_client_encoding quote_ident quote_literal
    quote_nullable regexp_count regexp_instr regexp_like regexp_match regexp_matches regexp_replace
    regexp_split_to_array regexp_split_to_table regexp_substr repeat replace reverse right
    split_part starts_with string_to_array string_to_table strpos substr to_ascii to_bin to_hex
    to_oct translate unistr`,
  binarystring: `
    bit_count crc32 crc32c get_bit get_byte set_bit set_byte sha224 sha256 sha384 sha512 convert
    convert_from convert_to encode decode`,
  formatting: "to_char to_date to_number to_timestamp",
  datetime: `
    age clock_timestamp current_time current_timestamp date_add date_bin date_part
    date_subtract date_trunc extract isfinite justify_days justify_hours justify_interval localtime
    localtimestamp make_date make_interval make_time make_timestamp make_timestamptz now
    statement_timestamp timeofday transaction_timestamp timezone pg_sleep pg_sleep_for
    pg_sleep_until`,
  enum: "enum_first enum_last enum_range",
  geometry: `
    area center diagonal diameter height isclosed isopen npoints pclose popen radius slope width box
    bound_box circle line lseg path point polygon`,
  net: `
    abbrev broadcast family host hostmask inet_merge inet_same_family masklen netmask network
    set_masklen text macaddr8_set7bit`,
  textsearch: `
    array_to_tsvector get_current_ts_config numnode plainto_tsquery phraseto_tsquery
    websearch_to_tsquery querytree setweight strip to_tsquery to_tsvector json_to_tsvector
    jsonb_to_tsvector ts_delete ts_filter ts_headline ts_rank ts_rank_cd ts_rewrite tsquery_phrase
    tsvector_to_array unnest ts_debug ts_lexize ts_parse ts_token_type ts_stat`,
  uuid: "gen_random_uuid uuidv4 uuidv7 uuid_extract_timestamp uuid_extract_version",
  xml: `
    xmltext xmlcomment xmlconcat xmlelement xmlforest xmlpi xmlroot xmlagg xmlexists
    xml_is_well_formed xml_is_well_formed_document xml_is_well_formed_content xpath xpath_exists
    xmltable table_to_xml query_to_xml cursor_to_xml table_to_xmlschema query_to_xmlschema
    cursor_to_xmlschema table_to_xml_and_xmlschema query_to_xml_and_xmlschema schema_to_xml
    schema_to_xmlschema schema_to_xml_and_xmlschema database_to_xml database_to_xmlschema
    database_to_xml_and_xmlschema xmlserialize xmlparse`,
  json: `
    to_json to_jsonb array_to_json json_array row_to_json json_build_array jsonb_build_array
    json_build_object jsonb_build_object json_object jsonb_object json json_scalar json_serialize
    json_array_elements jsonb_array_elements json_array_elements_text jsonb_array_elements_text
    json_array_length jsonb_array_length json_each jsonb_each json_each_text jsonb_each_text
    json_extract_path jsonb_extract_path json_extract_path_text jsonb_extract_path_text
    json_object_keys jsonb_object_keys json_populate_record jsonb_populate_record
    jsonb_populate_record_valid json_populate_recordset jsonb_populate_recordset json_to_record
    jsonb_to_record json_to_recordset jsonb_to_recordset jsonb_set jsonb_set_lax jsonb_insert
    json_strip_nulls jsonb_strip_nulls jsonb_path_exists jsonb_path_match jsonb_path_query
    jsonb_path_query_array jsonb_path_query_first jsonb_path_exists_tz jsonb_path_match_tz
    jsonb_path_query_tz jsonb_path_query_array_tz jsonb_path_query_first_tz jsonb_pretty json_typeof
    jsonb_typeof json_exists json_query json_value json_table`,
  sequence: "nextval setval currval lastval",
  conditional: "coalesce nullif greatest least",
  array: `
    array_append array_cat array_dims array_fill array_length array_lower array_ndims array_position
    array_positions array_prepend array_remove array_replace array_reverse array_sample
    array_shuffle array_sort array_to_string array_upper cardinality trim_array`,
  range: "isempty lower_inc upper_inc lower_inf upper_inf range_merge multirange",
  aggregate: `
    any_value array_agg avg bit_and bit_or bit_xor bool_and bool_or count every json_agg jsonb_agg
    json_agg_strict jsonb_agg_strict json_arrayagg json_objectagg json_object_agg jsonb_object_agg
    json_object_agg_strict jsonb_object_agg_strict json_object_agg_unique jsonb_object_agg_unique
    json_object_agg_unique_strict jsonb_object_agg_unique_strict max min range_agg
    range_intersect_agg string_agg sum corr covar_pop covar_samp regr_avgx regr_avgy regr_count
    regr_intercept regr_r2 regr_slope regr_sxx regr_sxy regr_syy stddev stddev_pop stddev_samp
    variance var_pop var_samp mode percentile_cont percentile_disc rank dense_rank percent_rank
    cume_dist grouping`,
  window: "row_number ntile lag lead first_value last_value nth_value",
  "merge-support": "merge_action",
  srf: "generate_series generate_subscripts",
  info: `
    current_database current_query current_schema current_schemas inet_client_addr inet_client_port
    inet_server_addr inet_server_port pg_backend_pid pg_blocking_pids pg_conf_load_time
    pg_current_logfile pg_get_loaded_modules pg_my_temp_schema pg_is_other_temp_schema
    pg_jit_available pg_numa_available pg_listening_channels pg_notification_queue_usage
    pg_postmaster_start_time pg_safe_snapshot_blocking_pids pg_trigger_depth
    has_any_column_privilege has_column_privilege has_database_privilege
    has_foreign_data_wrapper_privilege has_function_privilege has_language_privilege
    has_largeobject_privilege has_parameter_privilege has_schema_privilege has_sequence_privilege
    has_server_privilege has_table_privilege has_tablespace_privilege has_type_privilege pg_has_role
    row_security_active acldefault aclexplode makeaclitem pg_collation_is_visible
    pg_conversion_is_visible pg_function_is_visible pg_opclass_is_visible pg_operator_is_visible
    pg_opfamily_is_visible pg_statistics_obj_is_visible pg_table_is_visible pg_ts_config_is_visible
    pg_ts_dict_is_visible pg_ts_parser_is_visible pg_ts_template_is_visible pg_type_is_visible
    format_type pg_basetype pg_char_to_encoding pg_encoding_to_char pg_get_catalog_foreign_keys
    pg_get_constraintdef pg_get_expr pg_get_functiondef pg_get_function_arguments
    pg_get_function_identity_arguments pg_get_function_result pg_get_indexdef pg_get_keywords
    pg_get_partition_constraintdef pg_get_partkeydef pg_get_ruledef pg_get_serial_sequence
    pg_get_statisticsobjdef pg_get_triggerdef pg_get_userbyid pg_get_viewdef
    pg_index_column_has_property pg_index_has_property pg_indexam_has_property pg_options_to_table
    pg_settings_get_flags pg_tablespace_databases pg_tablespace_location pg_typeof to_regclass
    to_regcollation to_regnamespace to_regoper to_regoperator to_regproc to_regprocedure to_regrole
    to_regtype to_regtypemod pg_get_acl pg_describe_object pg_identify_object
    pg_identify_object_as_address pg_get_object_address col_description obj_description
    shobj_description pg_input_is_valid pg_input_error_info mxid_age pg_current_xact_id
    pg_current_xact_id_if_assigned pg_xact_status pg_current_snapshot pg_snapshot_xip
    pg_snapshot_xmax pg_snapshot_xmin pg_visible_in_snapshot pg_get_multixact_members txid_current
    txid_current_if_assigned txid_current_snapshot txid_snapshot_xip txid_snapshot_xmax
    txid_snapshot_xmin txid_visible_in_snapshot txid_status pg_xact_commit_timestamp
    pg_xact_commit_timestamp_origin pg_last_committed_xact pg_control_checkpoint pg_control_system
    pg_control_init pg_control_recovery version unicode_version icu_unicode_version
    pg_available_wal_summaries pg_wal_summary_contents pg_get_wal_summarizer_state`,
  admin: `
    current_setting set_config pg_cancel_backend pg_log_backend_memory_contexts pg_reload_conf
    pg_rotate_logfile pg_terminate_backend pg_create_restore_point pg_current_wal_flush_lsn
    pg_current_wal_insert_lsn pg_current_wal_lsn pg_backup_start pg_backup_stop pg_switch_wal
    pg_walfile_name pg_walfile_name_offset pg_split_walfile_name pg_wal_lsn_diff pg_is_in_recovery
    pg_last_wal_receive_lsn pg_last_wal_replay_lsn pg_last_xact_replay_timestamp
    pg_get_wal_resource_managers pg_is_wal_replay_paused pg_get_wal_replay_pause_state pg_promote
    pg_wal_replay_pause pg_wal_replay_resume pg_export_snapshot pg_log_standby_snapshot
    pg_create_physical_replication_slot pg_drop_replication_slot pg_create_logical_replication_slot
    pg_copy_physical_replication_slot pg_copy_logical_replication_slot pg_logical_slot_get_changes
    pg_logical_slot_peek_changes pg_logical_slot_get_binary_changes
    pg_logical_slot_peek_binary_changes pg_replication_slot_advance pg_replication_origin_create
    pg_replication_origin_drop pg_replication_origin_oid pg_replication_origin_session_setup
    pg_replication_origin_session_reset pg_replication_origin_session_is_setup
    pg_replication_origin_session_progress pg_replication_origin_xact_setup
    pg_replication_origin_xact_reset pg_replication_origin_advance pg_replication_origin_progress
    pg_logical_emit_message pg_sync_replication_slots pg_column_size pg_column_compression
    pg_column_toast_chunk_id pg_database_size pg_indexes_size pg_relation_size pg_size_bytes
    pg_size_pretty pg_table_size pg_tablespace_size pg_total_relation_size pg_relation_filenode
    pg_relation_filepath pg_filenode_relation pg_collation_actual_version
    pg_database_collation_actual_version pg_import_system_collations pg_restore_relation_stats
    pg_clear_relation_stats pg_restore_attribute_stats pg_clear_attribute_stats pg_partition_tree
    pg_partition_ancestors pg_partition_root brin_summarize_new_values brin_summarize_range
    brin_desummarize_range gin_clean_pending_list pg_ls_dir pg_ls_logdir pg_ls_waldir
    pg_ls_logicalmapdir pg_ls_logicalsnapdir pg_ls_replslotdir pg_ls_summariesdir
    pg_ls_archive_statusdir pg_ls_tmpdir pg_read_file pg_read_binary_file pg_stat_file
    pg_advisory_lock pg_advisory_lock_shared pg_advisory_unlock pg_advisory_unlock_all
    pg_advisory_unlock_shared pg_advisory_xact_lock pg_advisory_xact_lock_shared
    pg_try_advisory_lock pg_try_advisory_lock_shared pg_try_advisory_xact_lock
    pg_try_advisory_xact_lock_shared`,
  trigger: `
    suppress_redundant_updates_trigger tsvector_update_trigger tsvector_update_trigger_column`,
  "event-triggers": `
    pg_event_trigger_ddl_commands pg_event_trigger_dropped_objects
    pg_event_trigger_table_rewrite_oid pg_event_trigger_table_rewrite_reason`,
  statistics: "pg_mcv_list_items",
};

/** The ones the database panel does not call, by why. */
export const LEFT_OUT: Record<string, string> = {
  "changes something": `
    setseed nextval setval set_config pg_current_xact_id txid_current pg_create_restore_point
    pg_backup_start pg_backup_stop pg_switch_wal pg_promote pg_wal_replay_pause pg_wal_replay_resume
    pg_export_snapshot pg_log_standby_snapshot pg_create_physical_replication_slot
    pg_drop_replication_slot pg_create_logical_replication_slot pg_copy_physical_replication_slot
    pg_copy_logical_replication_slot pg_logical_slot_get_changes pg_logical_slot_get_binary_changes
    pg_replication_slot_advance pg_replication_origin_create pg_replication_origin_drop
    pg_replication_origin_session_setup pg_replication_origin_session_reset
    pg_replication_origin_xact_setup pg_replication_origin_xact_reset pg_replication_origin_advance
    pg_logical_emit_message pg_sync_replication_slots pg_import_system_collations
    pg_restore_relation_stats pg_clear_relation_stats pg_restore_attribute_stats
    pg_clear_attribute_stats brin_summarize_new_values brin_summarize_range brin_desummarize_range
    gin_clean_pending_list`,
  "signals another process": `
    pg_cancel_backend pg_terminate_backend pg_log_backend_memory_contexts pg_reload_conf
    pg_rotate_logfile`,
  "waits, or takes a lock": `
    pg_sleep pg_sleep_for pg_sleep_until pg_advisory_lock pg_advisory_lock_shared pg_advisory_unlock
    pg_advisory_unlock_all pg_advisory_unlock_shared pg_advisory_xact_lock
    pg_advisory_xact_lock_shared pg_try_advisory_lock pg_try_advisory_lock_shared
    pg_try_advisory_xact_lock pg_try_advisory_xact_lock_shared`,
  "reads the server's files": `
    pg_current_logfile pg_control_checkpoint pg_control_system pg_control_init pg_control_recovery
    pg_available_wal_summaries pg_wal_summary_contents pg_ls_dir pg_ls_logdir pg_ls_waldir
    pg_ls_logicalmapdir pg_ls_logicalsnapdir pg_ls_replslotdir pg_ls_summariesdir
    pg_ls_archive_statusdir pg_ls_tmpdir pg_read_file pg_read_binary_file pg_stat_file`,
  "runs text as SQL": `
    query_to_xml query_to_xmlschema query_to_xml_and_xmlschema ts_rewrite ts_stat`,
  "holds a replication slot, moves a cursor, or may flush the log to disk": `
    pg_logical_slot_peek_changes pg_logical_slot_peek_binary_changes cursor_to_xml
    cursor_to_xmlschema pg_replication_origin_progress pg_replication_origin_session_progress`,
  "answers only in a trigger or a MERGE": `
    suppress_redundant_updates_trigger tsvector_update_trigger tsvector_update_trigger_column
    pg_event_trigger_ddl_commands pg_event_trigger_dropped_objects
    pg_event_trigger_table_rewrite_oid pg_event_trigger_table_rewrite_reason merge_action`,
  "shares its name with a function many projects have": "log broadcast",
};

/**
 * The reading ones PostgreSQL calls volatile, each looked at: they read a clock, a source of random
 * numbers, a size or something else that changes by itself. A function that changes something is
 * volatile too, so a name that is new here is one to look up first. It does not work the other way
 * round: `txid_current` takes a number and is called stable, so the manual decides and not this.
 */
export const VOLATILE = `
  array_sample array_shuffle clock_timestamp current_query currval gen_random_uuid lastval
  pg_blocking_pids pg_collation_actual_version pg_current_wal_flush_lsn pg_current_wal_insert_lsn
  pg_current_wal_lsn pg_database_collation_actual_version pg_database_size pg_get_loaded_modules
  pg_get_multixact_members pg_get_wal_replay_pause_state pg_get_wal_resource_managers
  pg_get_wal_summarizer_state pg_indexes_size pg_is_in_recovery pg_is_wal_replay_paused
  pg_jit_available pg_last_committed_xact pg_last_wal_receive_lsn pg_last_wal_replay_lsn
  pg_last_xact_replay_timestamp pg_notification_queue_usage pg_partition_ancestors pg_partition_tree
  pg_relation_size pg_replication_origin_session_is_setup pg_safe_snapshot_blocking_pids
  pg_table_size pg_tablespace_size pg_total_relation_size pg_xact_commit_timestamp
  pg_xact_commit_timestamp_origin pg_xact_status random random_normal timeofday txid_status uuidv4
  uuidv7
`;
