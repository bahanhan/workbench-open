'use strict'
/**
 * demo/seed.js — 生成示例仓库的可运行数据
 *
 * 运行：node demo/seed.js
 * 作用：重建 workbench/data/workbench.db，写一套示例任务 / 学院 / 文件 / 收集器状态。
 * 所有数据都是虚构的，不含真实姓名、学号、账号或机构信息。
 */

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { writeXlsx } = require('../scripts/lib/xlsx-writer')
const dbx = require('../workbench/core/db')
const metadata = require('../workbench/core/metadata')

const ROOT = path.resolve(__dirname, '..')
const TASK_DIR = path.join(ROOT, 'sample-data', 'QQ_files', '26.12.1示例：课程统计材料收集')
const TEMPLATE = path.join(ROOT, 'collector', 'samples', '课程统计样表.xlsx')
const CONTACTS = path.join(ROOT, 'config', 'contacts.xlsx')
const DEMO_TASK_ID = 'task-demo-001'
const DEMO_COLLECTOR_ID = 't-demo-001'
const COLLEGES = ['示例A学院', '示例B学院', '示例C学院']
const HEADER = ['学院', '课程名称', '选课人数', '任课教师', '备注']

function ensureDir(p) { fs.mkdirSync(p, { recursive: true }) }
function sha(p) { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex') }

function writeSampleXlsx() {
  ensureDir(path.dirname(TEMPLATE))
  writeXlsx(TEMPLATE, [{ name: '课程统计', rows: [HEADER] }])

  ensureDir(path.join(ROOT, 'config'))
  writeXlsx(CONTACTS, [{
    name: 'user',
    rows: [
      ['学院', '负责人QQ', '负责人姓名', '发信顺序'],
      ['示例A学院', '100000001', '联系人甲', 1],
      ['示例B学院', '100000002', '联系人乙', 2],
      ['示例C学院', '100000003', '联系人丙', 3]
    ]
  }])

  for (const [i, college] of COLLEGES.entries()) {
    const dir = path.join(TASK_DIR, college)
    ensureDir(dir)
    const rows = [
      [`${college}课程统计表`],
      HEADER,
      [college, `示例课程${i + 1}-1`, 40 + i, `任课教师${i + 1}`, ''],
      [college, `示例课程${i + 1}-2`, 30 + i, `任课教师${i + 4}`, '']
    ]
    writeXlsx(path.join(dir, `${college}_课程统计.xlsx`), [{ name: '课程统计', rows }])
  }

  ensureDir(path.join(ROOT, 'sample-data', 'QQ_download'))
  fs.copyFileSync(
    path.join(TASK_DIR, '示例C学院', '示例C学院_课程统计.xlsx'),
    path.join(ROOT, 'sample-data', 'QQ_download', '示例C学院_课程统计_下载副本.xlsx')
  )
}

function resetDb() {
  const dbPath = path.join(ROOT, 'workbench', 'data', 'workbench.db')
  ensureDir(path.dirname(dbPath))
  for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    try { fs.rmSync(f, { force: true }) } catch { /* ignore */ }
  }
}

function seedDb() {
  const app = { projectRoot: ROOT, dbPath: 'workbench/data/workbench.db', contactsFile: 'config/contacts.xlsx', version: 'demo' }
  const db = dbx.openDb(app)
  dbx.ensureSchema(db)
  const at = dbx.now()

  metadata.seedAll(db, app)

  // 一条进行中的示例任务
  dbx.insert(db, 'tasks', {
    id: DEMO_TASK_ID,
    parent_id: '',
    template_id: 'tpl-collect-e-only',
    template_version: 1,
    title: '示例：课程统计材料收集',
    source: 'manual',
    source_ref: 'demo',
    status: 'doing',
    owner: '演示用户',
    start_at: at,
    due_at: '2026-12-10',
    closed_at: '',
    collector_task_id: DEMO_COLLECTOR_ID,
    schedule_id: '',
    note: '这是示例数据。打开工作台后可以直接看任务详情、学院矩阵和文件区。',
    progress_json: JSON.stringify({ collect_e: 'done' }),
    pinned: 0,
    created_at: at,
    updated_at: at
  })

  dbx.insert(db, 'task_phases', {
    id: 'ph-demo-collect-e', task_id: DEMO_TASK_ID, code: 'collect_e', name: '电子表收集',
    sort_order: 1, state: 'done', owner: '', due_at: '2026-12-05', note: '',
    created_at: at, updated_at: at
  })
  dbx.insert(db, 'task_phases', {
    id: 'ph-demo-deliver', task_id: DEMO_TASK_ID, code: 'deliver', name: '汇总报送',
    sort_order: 2, state: 'pending', owner: '', due_at: '2026-12-10', note: '',
    created_at: at, updated_at: at
  })

  const folder = path.relative(ROOT, TASK_DIR).replace(/\\/g, '/')
  dbx.insert(db, 'task_folders', {
    id: 'tf-demo-main', task_id: DEMO_TASK_ID, role: 'main', college: '',
    folder_path: folder, source: 'demo', exists_on_disk: 1, created_by: 'demo',
    created_at: at, note: '示例任务资料夹'
  })

  COLLEGES.forEach((college, i) => {
    dbx.insert(db, 'task_colleges', {
      id: `tc-demo-${i + 1}`, task_id: DEMO_TASK_ID, college, selected: 1, mode: 'electronic',
      electronic_status: i < 2 ? 'done' : 'unknown',
      paper_status: 'unknown', notify_status: 'unknown',
      electronic_synced_at: i < 2 ? at : '', paper_marked_by: '', paper_marked_at: '',
      note: '',
      created_at: at, updated_at: at
    })
  })

  COLLEGES.slice(0, 2).forEach((college, i) => {
    const file = path.join(TASK_DIR, college, `${college}_课程统计.xlsx`)
    dbx.insert(db, 'file_refs', {
      id: `fr-demo-${i + 1}`, task_id: DEMO_TASK_ID, folder_id: 'tf-demo-main',
      file_path: path.relative(ROOT, file).replace(/\\/g, '/'),
      original_name: path.basename(file), file_sha256: sha(file),
      size_bytes: fs.statSync(file).size, source: 'collector', source_ref: DEMO_COLLECTOR_ID,
      folder_role: 'college', college, version_tag: 'draft', selected_for_archive: 1,
      duplicate_of: '', registered_by: 'demo', registered_at: at,
      mtime: fs.statSync(file).mtime.toISOString(), note: '示例提交文件',
      file_kind: 'file', source_path: path.relative(ROOT, file).replace(/\\/g, '/')
    })
  })

  dbx.insert(db, 'events', {
    id: 'ev-demo-1', at, actor: 'demo', action: 'create', target_table: 'tasks',
    target_id: DEMO_TASK_ID, field: '', old_value: '', new_value: '示例任务', source_ref: 'demo', batch_id: ''
  })

  // 收集器状态：两个学院已交，第三个待交
  const collectorTasks = {
    tasks: [{
      id: DEMO_COLLECTOR_ID,
      name: '课程统计（示例）',
      active: true,
      priority: 0,
      samplePath: 'collector/samples/课程统计样表.xlsx',
      header: HEADER,
      headerRow: 'auto',
      fingerprint: 'demo-course-001',
      colleges: COLLEGES,
      autoAggregate: true,
      createdAt: at,
      folderPath: TASK_DIR,
      workbenchTaskId: DEMO_TASK_ID,
      mergeFolder: true
    }]
  }
  const progress = { tasks: { [DEMO_COLLECTOR_ID]: { status: 'collecting', colleges: {} } } }
  COLLEGES.slice(0, 2).forEach((college, i) => {
    const file = path.join(TASK_DIR, college, `${college}_课程统计.xlsx`)
    progress.tasks[DEMO_COLLECTOR_ID].colleges[college] = {
      status: 'submitted',
      filePath: file,
      fileName: path.basename(file),
      at,
      similarity: 1,
      headerRow: 2,
      files: [{ filePath: file, fileName: path.basename(file), at, similarity: 1 }]
    }
  })
  ensureDir(path.join(ROOT, 'collector'))
  fs.writeFileSync(path.join(ROOT, 'collector', 'tasks.json'), JSON.stringify(collectorTasks, null, 2), 'utf8')
  fs.writeFileSync(path.join(ROOT, 'collector', 'progress.json'), JSON.stringify(progress, null, 2), 'utf8')

  db.close()
}

function main() {
  writeSampleXlsx()
  resetDb()
  seedDb()
  console.log('示例仓库已生成：')
  console.log('  workbench/data/workbench.db')
  console.log('  collector/tasks.json, collector/progress.json')
  console.log('  sample-data/QQ_files/26.12.1示例：课程统计材料收集/')
}

if (require.main === module) main()
module.exports = { main }
