#!/usr/bin/env node
'use strict'
/**
 * db.js — 工作台 SQLite 单库（零依赖，Node 24 内置 node:sqlite）
 *
 * 规则（见 工作台规划/01-架构与数据字典.md 第六节）：
 *   · WAL + 单写者（只有 server.js 进程写主库）
 *   · 所有写走 BEGIN IMMEDIATE 事务，写前重读，避免「整份覆盖」
 *   · 所有写同时写 events（由 core/events.js 统一封装）
 *   · 本文件不含任何业务规则，只做连接、DDL、通用 CRUD 与自检
 */

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { DatabaseSync } = require('node:sqlite')

const DDL = [
  `CREATE TABLE IF NOT EXISTS field_defs (
    id TEXT PRIMARY KEY,
    entity_type TEXT NOT NULL,
    code TEXT NOT NULL,
    label TEXT NOT NULL,
    value_type TEXT NOT NULL DEFAULT 'text',
    enum_dict TEXT NOT NULL DEFAULT '',
    required INTEGER NOT NULL DEFAULT 0,
    "unique" INTEGER NOT NULL DEFAULT 0,
    sensitivity TEXT NOT NULL DEFAULT 'internal',
    filterable INTEGER NOT NULL DEFAULT 1,
    groupable INTEGER NOT NULL DEFAULT 1,
    sort_order INTEGER NOT NULL DEFAULT 0,
    source_hint TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(entity_type, code)
  )`,

  `CREATE TABLE IF NOT EXISTS dicts (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    code TEXT NOT NULL,
    label TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 1,
    UNIQUE(kind, code)
  )`,

  `CREATE TABLE IF NOT EXISTS task_templates (
    id TEXT PRIMARY KEY,
    code TEXT NOT NULL,
    name TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    phase_json TEXT NOT NULL DEFAULT '[]',
    check_json TEXT NOT NULL DEFAULT '[]',
    delivery_json TEXT NOT NULL DEFAULT '[]',
    college_default_rule TEXT NOT NULL DEFAULT '',
    schedule_default TEXT NOT NULL DEFAULT '',
    changelog TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    parent_id TEXT NOT NULL DEFAULT '',
    template_id TEXT NOT NULL DEFAULT '',
    template_version INTEGER NOT NULL DEFAULT 0,
    title TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'manual',
    source_ref TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'draft',
    owner TEXT NOT NULL DEFAULT '',
    start_at TEXT NOT NULL DEFAULT '',
    due_at TEXT NOT NULL DEFAULT '',
    closed_at TEXT NOT NULL DEFAULT '',
    collector_task_id TEXT NOT NULL DEFAULT '',
    schedule_id TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    progress_json TEXT NOT NULL DEFAULT '{}',
    pinned INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status)`,
  `CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_id)`,

  `CREATE TABLE IF NOT EXISTS task_phases (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    code TEXT NOT NULL,
    name TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL DEFAULT 'pending',
    owner TEXT NOT NULL DEFAULT '',
    due_at TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_phases_task ON task_phases(task_id)`,

  `CREATE TABLE IF NOT EXISTS check_items (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    phase_id TEXT NOT NULL DEFAULT '',
    delivery_target_id TEXT NOT NULL DEFAULT '',
    name TEXT NOT NULL,
    check_type TEXT NOT NULL DEFAULT 'manual',
    rule_json TEXT NOT NULL DEFAULT '{}',
    risk_id TEXT NOT NULL DEFAULT '',
    required INTEGER NOT NULL DEFAULT 1,
    state TEXT NOT NULL DEFAULT 'pending',
    checked_by TEXT NOT NULL DEFAULT '',
    checked_at TEXT NOT NULL DEFAULT '',
    evidence_ids TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_checks_task ON check_items(task_id)`,

  `CREATE TABLE IF NOT EXISTS risk_library (
    id TEXT PRIMARY KEY,
    code TEXT NOT NULL,
    title TEXT NOT NULL,
    symptom TEXT NOT NULL DEFAULT '',
    root_cause TEXT NOT NULL DEFAULT '',
    phase_code TEXT NOT NULL DEFAULT '',
    prevention_check_json TEXT NOT NULL DEFAULT '[]',
    happened_at TEXT NOT NULL DEFAULT '',
    happened_in_task TEXT NOT NULL DEFAULT '',
    hit_count INTEGER NOT NULL DEFAULT 1,
    enabled INTEGER NOT NULL DEFAULT 1,
    -- 是否在新建同类环节任务时自动复制一份；默认 0，只在风险库手动勾选后开启
    auto_add INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,

  // 任务级踩坑提醒：创建任务时按环节从风险库复制一份，之后可独立增删改；
  // 删掉只影响本任务，不回写风险库。source_risk_id 非空表示来源。
  `CREATE TABLE IF NOT EXISTS task_pitfalls (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    phase_code TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL,
    symptom TEXT NOT NULL DEFAULT '',
    root_cause TEXT NOT NULL DEFAULT '',
    prevention_check_json TEXT NOT NULL DEFAULT '[]',
    source_risk_id TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_task_pitfalls_task ON task_pitfalls(task_id)`,

  // SOP / 备忘卡：不是风险，也不进任务；用来放“经常要查、但不适合归档”的零散知识、
  // 文件夹/文件入口和账号口径。风险库继续独立存在，二者只是共用这个页面。
  `CREATE TABLE IF NOT EXISTS sop_cards (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL DEFAULT 'memo',
    title TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL DEFAULT '',
    link_path TEXT NOT NULL DEFAULT '',
    link_type TEXT NOT NULL DEFAULT '',
    tags TEXT NOT NULL DEFAULT '',
    pinned INTEGER NOT NULL DEFAULT 0,
    sort_order INTEGER NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,

  // 备忘卡附件：一张卡可以挂多个文件。文件本体复制到「备忘库/<卡片>/」，
  // original_path 只留作追溯；任务归档/移动不会影响这里的副本。
  `CREATE TABLE IF NOT EXISTS sop_card_files (
    id TEXT PRIMARY KEY,
    card_id TEXT NOT NULL,
    display_name TEXT NOT NULL DEFAULT '',
    category TEXT NOT NULL DEFAULT '',
    stored_path TEXT NOT NULL DEFAULT '',
    original_path TEXT NOT NULL DEFAULT '',
    file_sha256 TEXT NOT NULL DEFAULT '',
    size_bytes INTEGER NOT NULL DEFAULT 0,
    file_kind TEXT NOT NULL DEFAULT 'file',
    doc_key TEXT NOT NULL DEFAULT '',
    version INTEGER NOT NULL DEFAULT 1,
    link_task_id TEXT NOT NULL DEFAULT '',
    link_ref_id TEXT NOT NULL DEFAULT '',
    sync_mode TEXT NOT NULL DEFAULT 'copy',
    is_current INTEGER NOT NULL DEFAULT 1,
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_sop_card_files_card ON sop_card_files(card_id)`,

  // 资料库：通知 / 模板等「不属于某条任务，但经常要查」的文件条目。
  // 每个条目可以有多个版本文件；本地副本放在「资料库/通知|模板/」。
  `CREATE TABLE IF NOT EXISTS library_items (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL DEFAULT 'notice',
    title TEXT NOT NULL,
    number TEXT NOT NULL DEFAULT '',
    year TEXT NOT NULL DEFAULT '',
    tags TEXT NOT NULL DEFAULT '',
    summary TEXT NOT NULL DEFAULT '',
    doc_key TEXT NOT NULL DEFAULT '',
    source_task_id TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS library_files (
    id TEXT PRIMARY KEY,
    item_id TEXT NOT NULL,
    display_name TEXT NOT NULL DEFAULT '',
    category TEXT NOT NULL DEFAULT '',
    stored_path TEXT NOT NULL DEFAULT '',
    original_path TEXT NOT NULL DEFAULT '',
    file_sha256 TEXT NOT NULL DEFAULT '',
    size_bytes INTEGER NOT NULL DEFAULT 0,
    file_kind TEXT NOT NULL DEFAULT 'file',
    version INTEGER NOT NULL DEFAULT 1,
    is_current INTEGER NOT NULL DEFAULT 1,
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_library_files_item ON library_files(item_id)`,

  `CREATE TABLE IF NOT EXISTS delivery_targets (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    phase_id TEXT NOT NULL DEFAULT '',
    channel TEXT NOT NULL DEFAULT 'email',
    address TEXT NOT NULL DEFAULT '',
    address_label TEXT NOT NULL DEFAULT '',
    materials_json TEXT NOT NULL DEFAULT '[]',
    naming_rule TEXT NOT NULL DEFAULT '',
    deadline TEXT NOT NULL DEFAULT '',
    subject_rule TEXT NOT NULL DEFAULT '',
    evidence_ids TEXT NOT NULL DEFAULT '[]',
    state TEXT NOT NULL DEFAULT 'pending',
    sent_at TEXT NOT NULL DEFAULT '',
    cleared_at TEXT NOT NULL DEFAULT '',
    cleared_by TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_delivery_task ON delivery_targets(task_id)`,

  `CREATE TABLE IF NOT EXISTS task_colleges (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    college TEXT NOT NULL,
    selected INTEGER NOT NULL DEFAULT 1,
    mode TEXT NOT NULL DEFAULT 'electronic',
    electronic_status TEXT NOT NULL DEFAULT 'unknown',
    paper_status TEXT NOT NULL DEFAULT 'unknown',
    electronic_synced_at TEXT NOT NULL DEFAULT '',
    paper_marked_by TEXT NOT NULL DEFAULT '',
    paper_marked_at TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(task_id, college)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_colleges_task ON task_colleges(task_id)`,

  // 通讯新闻：一个任务下可以有通讯稿/官网通知/微信推文多篇
  `CREATE TABLE IF NOT EXISTS news_posts (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    form_type TEXT NOT NULL DEFAULT 'event_news',
    status TEXT NOT NULL DEFAULT 'draft',
    title TEXT NOT NULL DEFAULT '',
    body_text TEXT NOT NULL DEFAULT '',
    images_json TEXT NOT NULL DEFAULT '[]',
    layout_json TEXT NOT NULL DEFAULT '{}',
    footer_json TEXT NOT NULL DEFAULT '{}',
    webplus_url TEXT NOT NULL DEFAULT '',
    published_at TEXT NOT NULL DEFAULT '',
    registry_json TEXT NOT NULL DEFAULT '{}',
    registry_at TEXT NOT NULL DEFAULT '',
    docx_path TEXT NOT NULL DEFAULT '',
    html_path TEXT NOT NULL DEFAULT '',
    archive_docx_path TEXT NOT NULL DEFAULT '',
    archive_pdf_path TEXT NOT NULL DEFAULT '',
    archive_pages INTEGER NOT NULL DEFAULT 0,
    archive_printed_at TEXT NOT NULL DEFAULT '',
    print_printer TEXT NOT NULL DEFAULT '',
    print_job_id TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_news_task ON news_posts(task_id)`,

  `CREATE TABLE IF NOT EXISTS task_links (
    id TEXT PRIMARY KEY,
    from_task_id TEXT NOT NULL,
    to_task_id TEXT NOT NULL,
    link_type TEXT NOT NULL DEFAULT 'derived',
    created_from TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS attachments (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    phase_id TEXT NOT NULL DEFAULT '',
    delivery_target_id TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT 'other',
    file_path TEXT NOT NULL DEFAULT '',
    file_sha256 TEXT NOT NULL DEFAULT '',
    original_name TEXT NOT NULL DEFAULT '',
    uploaded_by TEXT NOT NULL DEFAULT '',
    uploaded_at TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT ''
  )`,

  `CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY,
    at TEXT NOT NULL,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    target_table TEXT NOT NULL DEFAULT '',
    target_id TEXT NOT NULL DEFAULT '',
    field TEXT NOT NULL DEFAULT '',
    old_value TEXT NOT NULL DEFAULT '',
    new_value TEXT NOT NULL DEFAULT '',
    source_ref TEXT NOT NULL DEFAULT '',
    batch_id TEXT NOT NULL DEFAULT ''
  )`,
  `CREATE INDEX IF NOT EXISTS idx_events_target ON events(target_table, target_id)`,
  `CREATE INDEX IF NOT EXISTS idx_events_at ON events(at)`,

  `CREATE TABLE IF NOT EXISTS links (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    url TEXT NOT NULL,
    grp TEXT NOT NULL DEFAULT '外部系统',
    health_check_url TEXT NOT NULL DEFAULT '',
    health_method TEXT NOT NULL DEFAULT 'GET',
    sort_order INTEGER NOT NULL DEFAULT 0,
    note TEXT NOT NULL DEFAULT ''
  )`,

  `CREATE TABLE IF NOT EXISTS reminders (
    id TEXT PRIMARY KEY,
    schedule_id TEXT NOT NULL DEFAULT '',
    task_id TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL DEFAULT '',
    due_at TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL DEFAULT 'unread',
    created_at TEXT NOT NULL
  )`,

  // ---- M1b 新增：任务文件夹绑定 / 文件登记与去重 / 归档 / 工具运行记录 ----
  `CREATE TABLE IF NOT EXISTS task_folders (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'main',
    college TEXT NOT NULL DEFAULT '',
    folder_path TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT 'workbench',
    exists_on_disk INTEGER NOT NULL DEFAULT 0,
    created_by TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    UNIQUE(task_id, role, college, folder_path)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_task_folders_task ON task_folders(task_id)`,

  `CREATE TABLE IF NOT EXISTS file_refs (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    folder_id TEXT NOT NULL DEFAULT '',
    file_path TEXT NOT NULL DEFAULT '',
    original_name TEXT NOT NULL DEFAULT '',
    file_sha256 TEXT NOT NULL DEFAULT '',
    size_bytes INTEGER NOT NULL DEFAULT 0,
    source TEXT NOT NULL DEFAULT 'scan',
    source_ref TEXT NOT NULL DEFAULT '',
    folder_role TEXT NOT NULL DEFAULT '',
    college TEXT NOT NULL DEFAULT '',
    version_tag TEXT NOT NULL DEFAULT 'draft',
    selected_for_archive INTEGER NOT NULL DEFAULT 1,
    duplicate_of TEXT NOT NULL DEFAULT '',
    registered_by TEXT NOT NULL DEFAULT '',
    registered_at TEXT NOT NULL,
    mtime TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    file_kind TEXT NOT NULL DEFAULT 'file',
    source_path TEXT NOT NULL DEFAULT ''
  )`,
  `CREATE INDEX IF NOT EXISTS idx_file_refs_task ON file_refs(task_id)`,
  `CREATE INDEX IF NOT EXISTS idx_file_refs_sha ON file_refs(task_id, file_sha256)`,

  // 手动取消登记后的“不再扫描”名单：同一任务、同一路径、同一内容才忽略。
  // 文件被改写（sha 变化）或换了新路径时，会重新成为候选。
  `CREATE TABLE IF NOT EXISTS file_ignores (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    file_path TEXT NOT NULL DEFAULT '',
    file_sha256 TEXT NOT NULL DEFAULT '',
    original_name TEXT NOT NULL DEFAULT '',
    ignored_by TEXT NOT NULL DEFAULT '',
    ignored_at TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT ''
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_file_ignores_key ON file_ignores(task_id, file_path, file_sha256)`,
  `CREATE INDEX IF NOT EXISTS idx_file_ignores_task ON file_ignores(task_id)`,

  `CREATE TABLE IF NOT EXISTS archive_records (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    archive_path TEXT NOT NULL DEFAULT '',
    file_count INTEGER NOT NULL DEFAULT 0,
    skipped_duplicates INTEGER NOT NULL DEFAULT 0,
    chain_length INTEGER NOT NULL DEFAULT 0,
    manifest_path TEXT NOT NULL DEFAULT '',
    clue_path TEXT NOT NULL DEFAULT '',
    ledger_path TEXT NOT NULL DEFAULT '',
    ledger_anchor TEXT NOT NULL DEFAULT '',
    archived_by TEXT NOT NULL DEFAULT '',
    archived_at TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT ''
  )`,

  `CREATE TABLE IF NOT EXISTS tool_runs (
    id TEXT PRIMARY KEY,
    tool_id TEXT NOT NULL DEFAULT '',
    task_id TEXT NOT NULL DEFAULT '',
    source_folder TEXT NOT NULL DEFAULT '',
    params_json TEXT NOT NULL DEFAULT '{}',
    state TEXT NOT NULL DEFAULT 'preview',
    dry_run INTEGER NOT NULL DEFAULT 1,
    started_at TEXT NOT NULL,
    finished_at TEXT NOT NULL DEFAULT '',
    output_files_json TEXT NOT NULL DEFAULT '[]',
    log_path TEXT NOT NULL DEFAULT '',
    error TEXT NOT NULL DEFAULT '',
    retry_of TEXT NOT NULL DEFAULT ''
  )`,

  // M1c：AI 待办的「暂存 → 逐条确认」队列。stage 只写这里，confirm 才真正建任务。
  `CREATE TABLE IF NOT EXISTS import_queue (
    id TEXT PRIMARY KEY,
    batch_id TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT 'qq',
    source_ref TEXT NOT NULL DEFAULT '',
    actor TEXT NOT NULL DEFAULT 'ai',
    payload_json TEXT NOT NULL DEFAULT '{}',
    suggested_kind TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',
    task_id TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    reviewed_at TEXT NOT NULL DEFAULT '',
    reviewed_by TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT ''
  )`,
  `CREATE INDEX IF NOT EXISTS idx_import_queue_status ON import_queue(status)`,
  `CREATE INDEX IF NOT EXISTS idx_import_queue_ref ON import_queue(source, source_ref)`,

  // -------------------------------------------------------------------------
  // M3：主数据域（字段级来源 / 学号唯一键 / 待匹配区 / 视图 / 凭证 / 镜像）
  // 表名与字段名严格取自 工作台规划/01-架构与数据字典.md 第二节
  // -------------------------------------------------------------------------
  `CREATE TABLE IF NOT EXISTS entities (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    biz_key TEXT NOT NULL DEFAULT '',
    display_name TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT '',
    data TEXT NOT NULL DEFAULT '{}',
    college TEXT NOT NULL DEFAULT '',
    matched_at TEXT NOT NULL DEFAULT '',
    match_state TEXT NOT NULL DEFAULT 'confirmed',
    sensitivity TEXT NOT NULL DEFAULT 'internal',
    source_batch TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    created_by TEXT NOT NULL DEFAULT 'user'
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_entities_type_key ON entities(type, biz_key) WHERE biz_key <> ''`,
  `CREATE INDEX IF NOT EXISTS idx_entities_type ON entities(type)`,
  `CREATE INDEX IF NOT EXISTS idx_entities_match ON entities(match_state)`,

  `CREATE TABLE IF NOT EXISTS field_sources (
    id TEXT PRIMARY KEY,
    entity_id TEXT NOT NULL,
    field_code TEXT NOT NULL,
    value TEXT NOT NULL DEFAULT '',
    source_batch TEXT NOT NULL DEFAULT '',
    source_file TEXT NOT NULL DEFAULT '',
    source_cell TEXT NOT NULL DEFAULT '',
    imported_at TEXT NOT NULL,
    locked_by_user INTEGER NOT NULL DEFAULT 0,
    confidence REAL NOT NULL DEFAULT 1
  )`,
  `CREATE INDEX IF NOT EXISTS idx_field_sources_entity ON field_sources(entity_id, field_code)`,

  `CREATE TABLE IF NOT EXISTS entity_contacts (
    id TEXT PRIMARY KEY,
    entity_id TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT '',
    value TEXT NOT NULL DEFAULT '',
    label TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT '',
    verified_at TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT ''
  )`,
  `CREATE INDEX IF NOT EXISTS idx_entity_contacts_entity ON entity_contacts(entity_id)`,

  `CREATE TABLE IF NOT EXISTS entity_candidates (
    id TEXT PRIMARY KEY,
    candidate_type TEXT NOT NULL DEFAULT '',
    value TEXT NOT NULL DEFAULT '',
    normalized_value TEXT NOT NULL DEFAULT '',
    source_type TEXT NOT NULL DEFAULT '',
    source_ref TEXT NOT NULL DEFAULT '',
    source_at TEXT NOT NULL,
    suggested_entity_id TEXT NOT NULL DEFAULT '',
    dedup_of TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL DEFAULT 'pending',
    decided_by TEXT NOT NULL DEFAULT '',
    decided_at TEXT NOT NULL DEFAULT ''
  )`,
  `CREATE INDEX IF NOT EXISTS idx_entity_candidates_state ON entity_candidates(state)`,

  `CREATE TABLE IF NOT EXISTS import_batches (
    id TEXT PRIMARY KEY,
    file_name TEXT NOT NULL DEFAULT '',
    file_path TEXT NOT NULL DEFAULT '',
    file_sha256 TEXT NOT NULL DEFAULT '',
    header_fingerprint TEXT NOT NULL DEFAULT '',
    mapping_template_id TEXT NOT NULL DEFAULT '',
    row_count INTEGER NOT NULL DEFAULT 0,
    matched_count INTEGER NOT NULL DEFAULT 0,
    pending_count INTEGER NOT NULL DEFAULT 0,
    conflict_count INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL DEFAULT 'preview',
    operator TEXT NOT NULL DEFAULT '',
    started_at TEXT NOT NULL,
    finished_at TEXT NOT NULL DEFAULT '',
    report_path TEXT NOT NULL DEFAULT ''
  )`,
  `CREATE INDEX IF NOT EXISTS idx_import_batches_state ON import_batches(state)`,

  `CREATE TABLE IF NOT EXISTS mapping_templates (
    id TEXT PRIMARY KEY,
    header_fingerprint TEXT NOT NULL,
    entity_type TEXT NOT NULL DEFAULT '',
    mapping_json TEXT NOT NULL DEFAULT '{}',
    created_by TEXT NOT NULL DEFAULT 'user',
    hit_count INTEGER NOT NULL DEFAULT 0,
    UNIQUE(header_fingerprint, entity_type)
  )`,

  `CREATE TABLE IF NOT EXISTS views (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    entity_type TEXT NOT NULL DEFAULT 'student',
    kind TEXT NOT NULL DEFAULT 'filter',
    spec_json TEXT NOT NULL DEFAULT '{}',
    created_by TEXT NOT NULL DEFAULT 'user',
    is_pinned INTEGER NOT NULL DEFAULT 0,
    sort_order INTEGER NOT NULL DEFAULT 0
  )`,

  // 用户自建的总览卡片（M5b）：一行＝一张「精确数值」卡，filters_json 支持多层 AND
  `CREATE TABLE IF NOT EXISTS stat_cards (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL DEFAULT '',
    entity_type TEXT NOT NULL DEFAULT 'student',
    filters_json TEXT NOT NULL DEFAULT '{}',
    hint TEXT NOT NULL DEFAULT '',
    tone TEXT NOT NULL DEFAULT '',
    sort_order INTEGER NOT NULL DEFAULT 100,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_by TEXT NOT NULL DEFAULT 'user',
    created_at TEXT NOT NULL DEFAULT ''
  )`,

  `CREATE TABLE IF NOT EXISTS credentials (
    id TEXT PRIMARY KEY,
    system_name TEXT NOT NULL DEFAULT '',
    url TEXT NOT NULL DEFAULT '',
    username TEXT NOT NULL DEFAULT '',
    secret TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    source_ref TEXT NOT NULL DEFAULT '',
    sensitivity TEXT NOT NULL DEFAULT 'secret',
    encrypted INTEGER NOT NULL DEFAULT 0,
    kdf_hint TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS sync_state (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    last_sync_at TEXT NOT NULL DEFAULT '',
    last_hash TEXT NOT NULL DEFAULT '',
    last_report_path TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL DEFAULT ''
  )`,
  // M4d：核对页「已处理 / 已忽略」清单。
  // signature 由「值集合」算哈希 —— 以后值变了签名就变，条目自动失效、重新回到清单，
  // 不会出现「忽略过一次就永远看不见」。
  `CREATE TABLE IF NOT EXISTS review_ignores (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    entity_id TEXT NOT NULL DEFAULT '',
    field_code TEXT NOT NULL DEFAULT '',
    signature TEXT NOT NULL DEFAULT '',
    label TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    created_by TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    hidden INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS idx_review_ignores_kind ON review_ignores(kind, signature)`,

  // M6c：例程日程。一个例程任务一条；一天多个启动时间存 JSON 数组。
  // 只登记“什么时候跑、跑哪个工具、产出放哪”，不存当天状态；当天状态落在子任务/矩阵里。
  `CREATE TABLE IF NOT EXISTS routine_schedules (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL UNIQUE,
    freq TEXT NOT NULL DEFAULT 'daily',
    month_day INTEGER NOT NULL DEFAULT 1,
    days_json TEXT NOT NULL DEFAULT '[1,2,3,4,5,6,0]',
    times_json TEXT NOT NULL DEFAULT '["09:00","15:00"]',
    timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
    enabled INTEGER NOT NULL DEFAULT 0,
    tool_id TEXT NOT NULL DEFAULT '',
    profile_code TEXT NOT NULL DEFAULT '',
    output_root TEXT NOT NULL DEFAULT '',
    data_offset_days INTEGER NOT NULL DEFAULT -1,
    catchup_days INTEGER NOT NULL DEFAULT 7,
    params_json TEXT NOT NULL DEFAULT '{}',
    next_run_at TEXT NOT NULL DEFAULT '',
    last_run_at TEXT NOT NULL DEFAULT '',
    last_error TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_routine_schedules_enabled ON routine_schedules(enabled, next_run_at)`,

  // M6c：每个「例程 + 日期 + 启动时刻」只跑一次；补跑也写一条，保证重启/重复触发不重复执行。
  `CREATE TABLE IF NOT EXISTS routine_runs (
    id TEXT PRIMARY KEY,
    schedule_id TEXT NOT NULL,
    routine_task_id TEXT NOT NULL,
    run_date TEXT NOT NULL,
    slot TEXT NOT NULL DEFAULT '',
    task_id TEXT NOT NULL DEFAULT '',
    tool_run_id TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL DEFAULT 'pending',
    output_count INTEGER NOT NULL DEFAULT 0,
    input_count INTEGER NOT NULL DEFAULT 0,
    period_label TEXT NOT NULL DEFAULT '',
    folder_path TEXT NOT NULL DEFAULT '',
    catchup INTEGER NOT NULL DEFAULT 0,
    error TEXT NOT NULL DEFAULT '',
    started_at TEXT NOT NULL,
    finished_at TEXT NOT NULL DEFAULT '',
    UNIQUE(schedule_id, run_date, slot)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_routine_runs_task ON routine_runs(routine_task_id, run_date)`
]

// M1b 补列：CREATE TABLE IF NOT EXISTS 不会改已存在的表，必须显式 ALTER（幂等）
const COLUMN_MIGRATIONS = {
  tasks: {
    due_text: "TEXT NOT NULL DEFAULT ''",
    due_precision: "TEXT NOT NULL DEFAULT ''",
    is_routine: 'INTEGER NOT NULL DEFAULT 0',
    routine_kind: "TEXT NOT NULL DEFAULT ''",
    archive_policy: "TEXT NOT NULL DEFAULT 'final'",
    keywords_json: "TEXT NOT NULL DEFAULT '[]'",
    folder_mode: "TEXT NOT NULL DEFAULT 'bind_existing'",
    folder_path: "TEXT NOT NULL DEFAULT ''",
    folder_source: "TEXT NOT NULL DEFAULT ''",
    college_subfolders: 'INTEGER NOT NULL DEFAULT 0',
    archived_at: "TEXT NOT NULL DEFAULT ''",
    archive_path: "TEXT NOT NULL DEFAULT ''",
    close_mode: "TEXT NOT NULL DEFAULT ''",
    chain_id: "TEXT NOT NULL DEFAULT ''",
    chain_seq: 'INTEGER NOT NULL DEFAULT 0',
    // 任务置顶：只影响待办列表排序，不改变结项/归档逻辑
    pinned: 'INTEGER NOT NULL DEFAULT 0',
    // 2026-11-24：任务级踩坑提醒是否已从风险库播种（1 后不再自动补，删了也不会复活）
    pitfalls_seeded: 'INTEGER NOT NULL DEFAULT 0',
    // M1c：三大类 flow / routine / blank；历史任务默认归为 flow
    task_kind: "TEXT NOT NULL DEFAULT 'flow'"
  },
  task_templates: {
    selection_mode: "TEXT NOT NULL DEFAULT 'additive'",
    default_phase_codes: "TEXT NOT NULL DEFAULT '[]'",
    is_routine: 'INTEGER NOT NULL DEFAULT 0',
    routine_kind: "TEXT NOT NULL DEFAULT ''",
    close_modes: "TEXT NOT NULL DEFAULT '[\"final\",\"derive\"]'"
  },
  delivery_targets: {
    deadline_text: "TEXT NOT NULL DEFAULT ''",
    deadline_precision: "TEXT NOT NULL DEFAULT ''",
    deadline_at: "TEXT NOT NULL DEFAULT ''"
  },
  task_links: {
    chain_id: "TEXT NOT NULL DEFAULT ''",
    chain_seq: 'INTEGER NOT NULL DEFAULT 0',
    close_mode: "TEXT NOT NULL DEFAULT ''"
  },
  // M5c：任务总账。归档记录指向「任务总账.md」里的那一条（无过程文件的任务也能归档）。
  archive_records: {
    ledger_path: "TEXT NOT NULL DEFAULT ''",
    ledger_anchor: "TEXT NOT NULL DEFAULT ''"
  },
  // 核对页「已处理 / 已忽略」：hidden=1 只从列表隐藏，签名仍继续压制同一个冲突。
  review_ignores: {
    hidden: 'INTEGER NOT NULL DEFAULT 0'
  },
  // M5e：学院矩阵的「通知」状态（只有任务里有通知环节才用得上）
  //   unknown 未通知 / done 已通知 / na 无需通知
  task_colleges: {
    notify_status: "TEXT NOT NULL DEFAULT 'na'"
  },
  // 例程频次：daily/weekly/monthly/manual；monthly 用 month_day 指定每月几号
  routine_schedules: {
    month_day: 'INTEGER NOT NULL DEFAULT 1'
  },
  // 例程每次运行：周期文件夹、运行前登记并归档的文件数
  routine_runs: {
    input_count: 'INTEGER NOT NULL DEFAULT 0',
    period_label: "TEXT NOT NULL DEFAULT ''",
    folder_path: "TEXT NOT NULL DEFAULT ''"
  },
  // 2026-11-25：经费报账登记。file_refs 现在既可登记文件，也可登记文件夹/压缩包。
  //   file_kind: file / dir / zip / rar；folder_role=receipt 表示票据材料。
  file_refs: {
    file_kind: "TEXT NOT NULL DEFAULT 'file'",
    // 任务文件与备忘卡附件的绑定：任务为主档，归档/同步时回写备忘副本。
    memo_file_id: "TEXT NOT NULL DEFAULT ''",
    doc_key: "TEXT NOT NULL DEFAULT ''",
    // 收进任务时的原始路径。file_path 指向任务文件夹副本，source_path 保留来源，
    // 归档前用它做最后一次版本校准，归档后用它把外部副本移入待清理。
    source_path: "TEXT NOT NULL DEFAULT ''",
    // 2026-12-18：三处副本判定「谁被改过」的基线：上一次登记/校准达成一致时的内容哈希。
    // 只在登记和副本校准写回时更新；「更新任务文件」跟进磁盘现状时只改 file_sha256，不动它，
    // 否则用户改完主档再校准会把旧副本当成「偏离基线的新版本」而回退。
    base_sha256: "TEXT NOT NULL DEFAULT ''"
  },
  // 通讯新闻：发布渠道（可多选；publish_channel/subchannel 保留第一项兼容旧数据）
  news_posts: {
    publish_channel: "TEXT NOT NULL DEFAULT ''",
    publish_subchannel: "TEXT NOT NULL DEFAULT ''",
    publish_channels_json: "TEXT NOT NULL DEFAULT '[]'"
  },
  // M4b：归一化值。冲突判定只看 norm_value（空则回落到 value），原始值永久保留。
  field_sources: {
    norm_value: "TEXT NOT NULL DEFAULT ''"
  },
  // M4b：默认显示列改由字段注册表驱动，不再写死在 UI 里。
  field_defs: {
    show_by_default: 'INTEGER NOT NULL DEFAULT 0',
    multi_value: 'INTEGER NOT NULL DEFAULT 0'
  },
  // M4b：联合培养登记（002 表）在建学生前无法确定学号，单独记录来源批次。
  entities: {
    person_kind: "TEXT NOT NULL DEFAULT ''"
  },
  // 2026-12-07：风险库默认不再向新任务自动播种；只有显式勾选“自动加入”的条目才播种。
  risk_library: {
    auto_add: 'INTEGER NOT NULL DEFAULT 0',
    // 2026-12-11：关键词（逗号分隔），任务端可跨环节按关键词搜到这条坑
    keywords: "TEXT NOT NULL DEFAULT ''"
  }
}

const EXPECTED_TABLES = [
  'field_defs', 'dicts', 'task_templates', 'tasks', 'task_phases', 'check_items',
  'risk_library', 'task_pitfalls', 'sop_cards', 'delivery_targets', 'task_colleges', 'task_links',
  'sop_card_files', 'library_items', 'library_files',
  'news_posts',
  'attachments', 'events', 'links', 'reminders',
  'task_folders', 'file_refs', 'file_ignores', 'archive_records', 'tool_runs', 'import_queue',
  // M3 主数据域
  'entities', 'field_sources', 'entity_contacts', 'entity_candidates',
  'import_batches', 'mapping_templates', 'views', 'credentials', 'sync_state',
  // M4d 核对页已处理清单
  'review_ignores',
  // M5b 总览自建卡片
  'stat_cards',
  // M6c 例程日程与运行记录
  'routine_schedules', 'routine_runs'
]
const M1_TABLES = EXPECTED_TABLES

function now() { return new Date().toISOString() }

function newId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`
}

function norm(v) {
  if (v === undefined || v === null) return ''
  if (typeof v === 'boolean') return v ? 1 : 0
  if (Array.isArray(v) || (typeof v === 'object' && !(v instanceof Date))) return JSON.stringify(v)
  return v
}

function openDb(app) {
  const p = path.isAbsolute(app.dbPath) ? app.dbPath : path.join(app.projectRoot, app.dbPath)
  fs.mkdirSync(path.dirname(p), { recursive: true })
  const db = new DatabaseSync(p)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA busy_timeout = 5000')
  db.exec('PRAGMA foreign_keys = ON')
  return db
}

/** 幂等补列：已存在的表加列，新表由 DDL 建好。返回本次新增的列清单。 */
function migrate(db) {
  const added = []
  for (const [table, cols] of Object.entries(COLUMN_MIGRATIONS)) {
    const existing = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(r => r.name))
    for (const [col, decl] of Object.entries(cols)) {
      if (existing.has(col)) continue
      db.exec(`ALTER TABLE ${table} ADD COLUMN "${col}" ${decl}`)
      added.push(`${table}.${col}`)
    }
  }
  // 新补的基线列：历史登记按「当前登记哈希」回填——那是旧逻辑下登记与校准的同一份内容。
  if (added.includes('file_refs.base_sha256')) {
    try { db.exec("UPDATE file_refs SET base_sha256 = file_sha256 WHERE (base_sha256 = '' OR base_sha256 IS NULL) AND file_sha256 <> ''") } catch { /* ignore */ }
  }
  // 清掉「主档已删、副本登记还挂着」的孤儿副本（旧版取消登记只删了主档留下的）。
  // 孤儿副本界面上看不见，却会被同内容判重命中，导致取消过的文件再也手动登记不回来。幂等，每次启动跑一遍。
  try {
    const dups = db.prepare("SELECT id, duplicate_of FROM file_refs WHERE duplicate_of <> '' AND duplicate_of IS NOT NULL").all()
    const find = db.prepare('SELECT 1 x FROM file_refs WHERE id=?')
    let cleaned = 0
    for (const r of dups) {
      if (find.get(r.duplicate_of)) continue
      db.prepare('DELETE FROM file_refs WHERE id=?').run(r.id)
      cleaned++
    }
    if (cleaned) console.log(`[migrate] 清理孤儿副本登记 ${cleaned} 条`)
  } catch { /* ignore */ }
  return added
}

function ensureSchema(db) {
  for (const sql of DDL) db.exec(sql)
  return migrate(db)
}

function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const r = fn()
    db.exec('COMMIT')
    return r
  } catch (e) {
    try { db.exec('ROLLBACK') } catch { /* ignore */ }
    throw e
  }
}

function insert(db, table, obj) {
  const keys = Object.keys(obj)
  const cols = keys.map(k => `"${k}"`).join(',')
  const ph = keys.map(() => '?').join(',')
  const vals = keys.map(k => norm(obj[k]))
  db.prepare(`INSERT INTO ${table} (${cols}) VALUES (${ph})`).run(...vals)
  return obj
}

function update(db, table, id, patch) {
  const keys = Object.keys(patch).filter(k => k !== 'id')
  if (!keys.length) return 0
  const sets = keys.map(k => `"${k}"=?`).join(',')
  const vals = keys.map(k => norm(patch[k]))
  return db.prepare(`UPDATE ${table} SET ${sets} WHERE id=?`).run(...vals, id).changes
}

function get(db, table, id) {
  return db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(id)
}

function all(db, sql, ...params) {
  return db.prepare(sql).all(...params)
}

function one(db, sql, ...params) {
  return db.prepare(sql).get(...params)
}

function check(db) {
  const existing = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name)
  const missing = EXPECTED_TABLES.filter(t => !existing.includes(t))
  const counts = {}
  for (const t of EXPECTED_TABLES) {
    if (existing.includes(t)) counts[t] = db.prepare(`SELECT count(*) c FROM ${t}`).get().c
  }
  const missingColumns = []
  for (const [table, cols] of Object.entries(COLUMN_MIGRATIONS)) {
    if (!existing.includes(table)) continue
    const have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(r => r.name))
    for (const col of Object.keys(cols)) if (!have.has(col)) missingColumns.push(`${table}.${col}`)
  }
  return {
    ok: missing.length === 0 && missingColumns.length === 0,
    missing, missingColumns, counts, existing
  }
}

module.exports = {
  DDL, M1_TABLES, EXPECTED_TABLES, COLUMN_MIGRATIONS, now, newId, norm,
  openDb, ensureSchema, migrate, tx, insert, update, get, all, one, check
}
