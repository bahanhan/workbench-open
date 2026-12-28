'use strict'
/* 本地工作台 M1b 前端：零依赖，按 meta / phase-catalog 动态渲染。
   所有写操作点击＝确认（dry_run:false）；所有创建目录/复制文件默认预览。 */

const S = {
  meta: null, tasks: [], current: null, detail: null, tab: 'tasks',
  links: [], risks: [], sopCards: [], sopExpanded: {}, library: [], libraryQuery: '', libraryKind: 'notice', libraryPage: 1,
  // W20：备忘卡按标题 / 关键词过滤；风险库关键词挑选；运行日志统计
  sopQuery: '', riskPickQuery: '', logStat: null, logKeepDays: 7,
  closePreview: null, health: null,
  closeMode: 'final', closeTarget: '', closeTargetQuery: '', archives: null, archiveQuery: '',
  // M5c：任务总账（一个任务一条记录，含经过与过程文件地址）
  ledger: null,
  archivePreview: null, importPreview: null, importItems: null, importSource: 'qq',
  // M1c
  calendar: null, calRange: '', calFrom: '', calTo: '',
  queue: [], queueCount: 0, queueIndex: 0, queueEditing: false,
  // M2 / M2b 工具台：工作台只存注册表与全局运行记录，工具表单状态归独立页
  tools: [], toolRuns: [], toolRunLimit: 5,
  archiveLimit: 10, ignoreLimit: 10, fileLimit: 10, filePage: 1, archivePage: 1,
  // M3 主数据：只存查询结果，字段列与筛选项全部来自 /api/meta 与 /api/views
  d: {
    overview: null, cards: [], views: [], viewResult: null, entities: null, entityType: 'student',
    q: '', qs: [], pending: [], conflicts: [], batches: [], candidates: [], credentials: [], dups: [],
    preview: null, mirror: null, entityDetail: null, cols: [], loading: false,
    page: 1, pageSize: 10, viewPage: 1, viewPageSize: 10, pick: null
  },
  // M4 核对：统一清单 + 收集器同步预览 + 纸质多选
  conflicts: null, syncPreview: null, collectorTasks: null,
  // 三处副本校准：打开任务时 dry-run 的检查结果
  copyCheck: null,
  // M5d：学院候选（学院矩阵的“还能加”列表）与默认 6 院
  collegeCandidates: [], collegeDefaults: []
}
const $ = s => document.querySelector(s)
const esc = v => String(v === undefined || v === null ? '' : v)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;')
const iso = () => new Date().toISOString()
const jparse = (s, f) => { try { return JSON.parse(s || '') } catch { return f } }
/** 超长文本截断（用于任务名、文件名这类要挤在胶囊里的场景） */
const clip = (s, n) => {
  const t = String(s === undefined || s === null ? '' : s)
  return t.length > n ? t.slice(0, Math.max(1, n - 1)) + '…' : t
}

async function api(p, { method = 'GET', body = null, apply = false } = {}) {
  const o = { method, headers: { 'Content-Type': 'application/json' } }
  // DELETE 等没有请求体的接口，apply 也必须显式带 dry_run:false；否则服务端会当成预览，
  // 返回「已删除」但实际一行没删。
  const payload = apply ? { ...(body || {}), dry_run: false } : body
  if (payload !== null) o.body = JSON.stringify(payload)
  const r = await fetch(p, o)
  let j
  try { j = await r.json() } catch { throw new Error('响应不是 JSON') }
  if (!r.ok || j.ok === false) throw new Error(j.reason || j.error || ('HTTP ' + r.status))
  return j
}

let toastTimer = null
function toast(msg, kind = '') {
  const t = $('#toast')
  t.textContent = msg
  t.className = 'toast ' + kind
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => t.classList.add('hidden'), 4200)
}

// ---------------------------------------------------------------------------
// 通用表单弹窗
// ---------------------------------------------------------------------------
let currentFields = []
let modalCb = null
let modalMode = 'form'
let customActions = null

/** 多行路径文本 → 数组 */
function splitPathLines(v) {
  return String(v || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean)
}

function collectFormVals(root, fields) {  const out = {}
  for (const f of fields) {
    if (f.type === 'static') continue
    if (f.type === 'segmented') {
      const el = root.querySelector(`input[data-k="${f.key}"]:checked`)
      out[f.key] = el ? el.value : ''
      continue
    }
    if (f.type === 'checkbox-group') {
      out[f.key] = [...root.querySelectorAll(`[data-cb="${f.key}"]`)]
        .filter(x => x.checked).map(x => x.value)
      continue
    }
    const el = root.querySelector(`[data-k="${f.key}"]`)
    if (!el) continue
    out[f.key] = f.type === 'checkbox' ? (el.checked ? 1 : 0) : el.value
  }
  return out
}
/** 按大类等条件显示/隐藏字段；新增大类只需改配置，不用改这里 */
function syncFieldVisibility(root, fields) {
  const vals = collectFormVals(root, fields)
  for (const f of fields) {
    const box = root.querySelector(`[data-field="${f.key}"]`)
    if (box) box.style.display = (f.showIf && !f.showIf(vals)) ? 'none' : ''
  }
}
function fieldHtml(f) {
  const v = f.default === undefined ? '' : f.default
  const tip = f.tip ? `<div class="tip">${esc(f.tip)}</div>` : ''
  let inner
  if (f.type === 'segmented') {
    inner = `<div class="seg">${(f.options || []).map(o =>
      `<label class="seg-item ${String(o.value) === String(v) ? 'active' : ''}">
        <input type="radio" name="seg-${esc(f.key)}" data-k="${esc(f.key)}" value="${esc(o.value)}" ${String(o.value) === String(v) ? 'checked' : ''}>
        <span class="seg-t">${esc(o.label)}</span>${o.desc ? `<span class="seg-d">${esc(o.desc)}</span>` : ''}
      </label>`).join('')}</div>`
  } else if (f.type === 'checkbox-group') {
    inner = `<div class="cbgroup">${(f.options || []).map(o =>
      `<label class="cb"><input type="checkbox" data-cb="${esc(f.key)}" value="${esc(o.value)}" ${Array.isArray(v) && v.includes(o.value) ? 'checked' : ''}> ${esc(o.label)}</label>`).join('')}</div>`
  } else if (f.type === 'select') {
    inner = `<select data-k="${esc(f.key)}">${(f.options || []).map(o =>
      `<option value="${esc(o.value)}" ${String(o.value) === String(v) ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}</select>`
  } else if (f.type === 'textarea') {
    inner = `<textarea data-k="${esc(f.key)}" placeholder="${esc(f.placeholder || '')}">${esc(v)}</textarea>`
  } else if (f.type === 'filepath') {
    inner = `<div class="path-row"><input type="text" data-k="${esc(f.key)}" value="${esc(v)}"
      placeholder="${esc(f.placeholder || '')}"><button class="btn sm" data-act="pick-path" data-key="${esc(f.key)}" data-allow-dir="${f.allowDir ? '1' : ''}">浏览…</button></div>`
  } else if (f.type === 'filepaths') {
    inner = `<div class="paths-box"><textarea data-k="${esc(f.key)}" rows="3"
      placeholder="${esc(f.placeholder || '一行一个文件路径，也可以用「浏览添加」一次选多个')}">${esc(v)}</textarea>
      <div class="row-actions"><button class="btn sm" data-act="pick-paths" data-key="${esc(f.key)}">＋ 浏览添加</button>
        <span class="hint">可一次选多个文件；一行一个路径</span></div></div>`
  } else if (f.type === 'checkbox') {
    return `<div class="field field-check" data-field="${esc(f.key)}"><label class="checkline"><input type="checkbox" data-k="${esc(f.key)}" ${v ? 'checked' : ''}> <span>${esc(f.label)}</span></label>${tip}</div>`
  } else if (f.type === 'static') {
    inner = `<div class="static-val">${esc(v)}</div>`
  } else {
    inner = `<input type="${esc(f.type || 'text')}" data-k="${esc(f.key)}" value="${esc(v)}" placeholder="${esc(f.placeholder || '')}">`
  }
  return `<div class="field" data-field="${esc(f.key)}"><label>${esc(f.label)}</label>${inner}${tip}</div>`
}
function openForm(title, fields, cb) {
  modalMode = 'form'
  $('#modal').classList.remove('wide')
  $('#modal-ok').style.display = ''
  $('#modal-ok').textContent = '确定'
  $('#modal-cancel').textContent = '取消'
  currentFields = fields
  modalCb = cb
  $('#modal-title').textContent = title
  const root = $('#modal-fields')
  root.innerHTML = fields.map(fieldHtml).join('')
  root.onchange = () => syncFieldVisibility(root, currentFields)
  root.oninput = () => syncFieldVisibility(root, currentFields)
  for (const f of fields) {
    if (typeof f.onChange === 'function') {
      root.querySelectorAll(`[data-k="${f.key}"]`).forEach(el =>
        el.addEventListener('change', () => f.onChange(el.value, root, collectFormVals(root, fields))))
    }
  }
  syncFieldVisibility(root, fields)
  $('#modal').classList.remove('hidden')
}
/** 自定义弹窗（AI 待确认队列）：内部按钮走 data-mact，不收集表单 */
function openCustomModal(title, html, actions) {
  modalMode = 'custom'
  customActions = actions
  S.queueEditing = false
  $('#modal').classList.add('wide')
  $('#modal-title').textContent = title
  const root = $('#modal-fields')
  root.innerHTML = html
  root.onchange = null
  root.oninput = null
  $('#modal-ok').style.display = 'none'
  $('#modal-cancel').textContent = '关闭'
  $('#modal').classList.remove('hidden')
}
function closeModal() {
  $('#modal').classList.add('hidden')
  modalCb = null
  customActions = null
}
$('#modal-cancel').onclick = () => {
  const back = !!S.queueEditing
  closeModal()
  if (back) openQueueModal()
}
$('#modal-ok').onclick = () => {
  const out = collectFormVals($('#modal-fields'), currentFields)
  // 必须先取回调再关闭：closeModal() 会把 modalCb 置空，
  // 以前的写法「先 close 再读」等于永远读到 null —— 所有表单点确定都静默无效。
  const cb = modalCb
  closeModal()
  if (!cb) return
  // 回调多为 async，异常必须显式提示，否则又是「点了没反应」
  Promise.resolve(cb(out)).catch(err => toast(err.message || String(err), 'err'))
}
$('#modal-fields').addEventListener('click', async e => {  // 表单里的「浏览…」按钮：弹只读文件浏览器，回填到对应输入框（不关表单）
  const pk = e.target.closest('[data-act="pick-path"]')
  if (pk) {
    openPathPicker(p => {
      const inp = $('#modal-fields').querySelector(`[data-k="${pk.dataset.key}"]`)
      if (inp) inp.value = p
    })
    return
  }
  const pps = e.target.closest('[data-act="pick-paths"]')
  if (pps) {
    openPathPicker(paths => {
      const inp = $('#modal-fields').querySelector(`[data-k="${pps.dataset.key}"]`)
      if (!inp) return
      const old = String(inp.value || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean)
      for (const p of (Array.isArray(paths) ? paths : [paths])) if (p && !old.includes(p)) old.push(p)
      inp.value = old.join('\n')
    }, { multi: true, title: '选择文件（可多选）' })
    return
  }
  if (modalMode !== 'custom' || !customActions) return
  const el = e.target.closest('[data-mact]')
  if (!el) return
  const fn = customActions[el.dataset.mact]
  if (!fn) return
  try { await fn(el, el.dataset.id) } catch (err) { toast(err.message, 'err') }
})

/**
 * 只读文件浏览弹窗：独立 overlay，不占 #modal，所以不会打断正在填的表单。
 * 走 /api/fs/browse（列本机目录，只读名字/大小），选中文件后回填绝对路径。
 */
function openPathPicker(cb, opts = {}) {
  const mask = document.createElement('div')
  mask.className = 'picker-mask'
  mask.innerHTML = `<div class="picker-box">
    <div class="picker-head"><b>${esc(opts.title || '选择过程文件')}</b>
      <span class="mono small" id="pk-path"></span>
      ${opts.multi ? '<button class="btn xs primary" data-pk="pickmulti">加入选中（0）</button>' : ''}
      ${opts.allowDir ? '<button class="btn xs primary" data-pk="pickdir">选中当前文件夹</button>' : ''}
      <button class="btn xs" data-pk="close">关闭</button></div>
    <div class="picker-shortcuts" id="pk-shortcuts"></div>
    <div class="picker-types" id="pk-types"></div>
    <div class="picker-list" id="pk-list"><div class="empty sm">加载中…</div></div>
    <div class="hint">能浏览整台电脑；选好文件后路径自动填回去。${opts.allowDir ? '要整夹登记，就进到目标文件夹点「选中当前文件夹」。' : ''}</div>
  </div>`
  document.body.appendChild(mask)
  const listEl = mask.querySelector('#pk-list')
  const pathEl = mask.querySelector('#pk-path')
  const shortcutsEl = mask.querySelector('#pk-shortcuts')
  const typesEl = mask.querySelector('#pk-types')
  let current = opts.path || ''
  let entries = []
  let typeKey = 'all'
  let childKey = ''
  const selected = new Map()
  const close = () => mask.remove()

  // 配置来自 config/file-types.json（由 /api/meta 的 fileTypes 带回）；
  // 没有配置时退化为「全部」，浏览功能仍然可用。
  const groups = ((S.meta && S.meta.fileTypes && S.meta.fileTypes.groups) || [])
    .filter(g => g && g.key && g.label)
  if (!groups.length) groups.push({ key: 'all', label: '全部', all: true, extensions: [] })
  const groupOf = key => groups.find(g => g.key === key) || groups[0]
  const extOf = name => String(name || '').split('.').pop().toLowerCase()
  const matchGroup = (name, group) => {
    if (!group || group.all) return true
    const ext = extOf(name)
    const exts = Array.isArray(group.extensions) ? group.extensions : []
    if (exts.length) return exts.some(x => String(x).toLowerCase() === ext)
    return !!group.fallback
  }
  const matchChild = (name, group, child) => {
    if (!child) return true
    const ext = extOf(name)
    const exts = Array.isArray(child.extensions) ? child.extensions : []
    return exts.some(x => String(x).toLowerCase() === ext)
  }
  const matchedFiles = () => {
    const group = groupOf(typeKey)
    const child = (group.children || []).find(c => c.key === childKey)
    return (entries || []).filter(e => e.type === 'file' && matchGroup(e.name, group) && matchChild(e.name, group, child))
  }

  function renderTypes() {
    if (!typesEl) return
    const group = groupOf(typeKey)
    const main = groups.map(g =>
      `<button class="type-chip${g.key === typeKey ? ' on' : ''}" data-pk-type="${esc(g.key)}">${esc(g.label)}</button>`).join('')
    const children = (group.children || []).map(c =>
      `<button class="type-chip sub${c.key === childKey ? ' on' : ''}" data-pk-child="${esc(c.key)}">${esc(c.label)}</button>`).join('')
    const total = (entries || []).filter(e => e.type === 'file').length
    const shown = matchedFiles().length
    typesEl.innerHTML = `<div class="type-row">${main}</div>` +
      (children ? `<div class="type-row sub-row">${children}</div>` : '') +
      `<div class="type-count small">${total} 个文件${group && !group.all ? ` · 筛出 ${shown} 个` : ''}</div>`
  }

  function updateMultiBtn() {
    if (!opts.multi) return
    const btn = mask.querySelector('[data-pk="pickmulti"]')
    if (btn) btn.textContent = `加入选中（${selected.size}）`
  }

  function renderList() {
    const rows = []
    if (entries.__parent) rows.push(`<div class="pk-item dir" data-p="${esc(entries.__parent)}" data-t="dir">⬆ 上一级</div>`)
    for (const e of entries) {
      if (e.type === 'dir') {
        rows.push(`<div class="pk-item dir" data-p="${esc(e.path)}" data-t="dir">目录 · ${esc(e.name)}</div>`)
        continue
      }
      if (!matchGroup(e.name, groupOf(typeKey)) || !matchChild(e.name, groupOf(typeKey), (groupOf(typeKey).children || []).find(c => c.key === childKey))) continue
      const on = selected.has(String(e.path).toLowerCase())
      rows.push(`<div class="pk-item ${e.type}${on ? ' sel' : ''}" data-p="${esc(e.path)}" data-t="${e.type}">文件 · ${esc(e.name)}
        <span class="pk-size">${on ? '✓ 已选 · ' : ''}${e.size ? (e.size / 1024).toFixed(1) + ' KB' : ''}</span></div>`)
    }
    listEl.innerHTML = rows.join('') || '<div class="empty sm">这个目录没有匹配的文件</div>'
    updateMultiBtn()
  }

  async function load(p) {
    try {
      const r = await api('/api/fs/browse?show_all=1&path=' + encodeURIComponent(p || ''))
      current = r.path || current
      pathEl.textContent = current || '.'
      if (r.roots) shortcutsEl.innerHTML = r.roots.map(x =>
        `<button class="btn xs" data-p="${esc(x.path)}" title="${esc(x.note || '')}">${esc(x.label)}</button>`).join('')
      entries = (r.entries || []).slice()
      entries.__parent = r.parent || ''
      renderTypes()
      renderList()
    } catch (err) {
      entries = []
      typesEl.innerHTML = ''
      listEl.innerHTML = `<div class="empty sm">${esc(err.message)}</div>`
    }
  }

  typesEl && typesEl.addEventListener('click', e => {
    const main = e.target.closest('[data-pk-type]')
    if (main) {
      typeKey = main.dataset.pkType
      childKey = ''
      renderTypes(); renderList(); return
    }
    const child = e.target.closest('[data-pk-child]')
    if (child) { childKey = child.dataset.pkChild; renderTypes(); renderList() }
  })
  mask.addEventListener('click', e => {
    if (e.target.closest('[data-pk="close"]') || e.target === mask) { close(); return }
    if (e.target.closest('[data-pk="pickmulti"]')) {
      if (!selected.size) return
      const out = [...selected.values()]
      close(); cb(opts.multi ? out : out[0]); return
    }
    if (e.target.closest('[data-pk="pickdir"]')) {
      if (!current) return
      close(); cb(current); return
    }
    const sc = e.target.closest('#pk-shortcuts [data-p]')
    if (sc) { load(sc.dataset.p); return }
    const it = e.target.closest('.pk-item')
    if (!it) return
    if (it.dataset.t === 'file') {
      if (opts.multi) {
        const key = String(it.dataset.p).toLowerCase()
        if (selected.has(key)) selected.delete(key)
        else selected.set(key, it.dataset.p)
        renderList()
        return
      }
      close(); cb(it.dataset.p); return
    }
    load(it.dataset.p)
  })
  load(opts.path || '')
}

/** 只读文件浏览弹窗（旧名保留：内部实现见 openPathPicker） */

// ---------------------------------------------------------------------------
// M4：收集器进度预览 → 确认写入（更新电子表状态，并把收集器原表登记到任务文件区）
// ---------------------------------------------------------------------------
function openCollectorModal() {
  const p = S.syncPreview
  if (!p || !p.ok) { toast((p && p.reason) || '没有可预览的数据', 'err'); return }
  const tasks = S.collectorTasks || []
  const chosen = (p.collector && p.collector.collector_task_id) || ''
  const sug = new Set((p.suggestions || []).map(s => s.collector_task_id))
  const options = ['<option value="">— 选择对应的收集器任务 —</option>'].concat(tasks.map(t =>
    `<option value="${esc(t.collector_task_id)}" ${t.collector_task_id === chosen ? 'selected' : ''}>${esc((sug.has(t.collector_task_id) ? '★ ' : '') + t.label)} · ${t.submitted}/${t.total}</option>`
  )).join('')
  const badge = a => a === 'update' ? '<span class="badge warn">将更新</span>'
    : a === 'keep' ? '<span class="badge ok">保留人工确认</span>'
    : a === 'missing' ? '<span class="badge gray">收集器无记录</span>'
    : '<span class="badge gray">无变化</span>'
  const html = `
    <div class="hint">预览不会写任何东西；确认后才回写电子表状态。

      · 更新于 ${esc((p.files && p.files.progress && p.files.progress.mtime) || '')}</div>
    <div class="field"><label>对应收集器任务</label><select data-k="sync-target" id="sync-target">${options}</select>
      <div class="tip">★ 是按「任务名 + 学院重合」算出的建议，<b>需要你确认</b>；确认一次后会记在任务上，下次自动沿用。</div></div>
    <div class="pv-sum">
      <span><b>学院</b> ${esc(p.summary.colleges)}</span>
      <span><b>将更新</b> ${esc(p.summary.update)}</span>
      <span><b>保留</b> ${esc(p.summary.keep)}</span>
      <span><b>无记录</b> ${esc(p.summary.missing)}</span>
      <span><b>收集器多出</b> ${esc(p.summary.extras)}</span>
    </div>
    <div class="table-scroll" style="max-height:44vh"><table class="grid"><thead><tr>
      <th>学院</th><th>当前</th><th>收集器</th><th>将改为</th><th>文件</th><th>动作</th></tr></thead><tbody>
      ${(p.rows || []).map(r => `<tr><td>${esc(r.college)}</td>
        <td>${esc(dictLabel('electronic_status', r.current))}</td>
        <td>${esc(r.collector_status || '—')}</td>
        <td>${esc(dictLabel('electronic_status', r.mapped))}</td>
        <td class="small">${esc(String(r.file_name || '—').slice(0, 30))}</td>
        <td>${badge(r.action)}</td></tr>`).join('')}
    </tbody></table></div>
    ${(p.extras || []).length ? `<div class="hint">收集器里有、本任务矩阵没有的学院：${(p.extras || []).map(x => esc(x.college)).join('、')}
      （不会自动加，需要你点「加载候选学院」再勾选）</div>` : ''}
    <div class="row-actions" style="margin-top:10px">
      <button class="btn sm" data-mact="sync-load">按所选任务重新预览</button>
      <button class="btn sm primary" data-mact="sync-apply">确认写入</button>
    </div>`
  openCustomModal(`收集器进度同步 · ${(p.task && p.task.title) || ''}`, html, {
    'sync-load': async () => {
      const sel = $('#modal-fields').querySelector('#sync-target')
      const next = await api('/api/sync/collector/preview', { method: 'POST',
        body: { task_id: S.current, collector_task_id: sel ? sel.value : '' } })
      S.syncPreview = next
      openCollectorModal()
    },
    'sync-apply': async () => {
      const sel = $('#modal-fields').querySelector('#sync-target')
      if (!sel || !sel.value) { toast('先选一个收集器任务', 'warn'); return }
      const r = await api('/api/sync/collector/apply', { method: 'POST',
        body: { task_id: S.current, collector_task_id: sel.value }, apply: true })
      closeModal()
      S.syncPreview = null
      const fsync = r.file_sync || {}
      toast(`已同步：更新 ${(r.changed || []).length} 个学院，保留 ${(r.kept || []).length} 个人工确认；文件登记 ${fsync.registered || 0} 个、刷新 ${fsync.updated || 0} 个、旧副本降级 ${fsync.deduped || 0} 个`, 'ok')
      await openTask(S.current)
    }
  })
}

// ---------------------------------------------------------------------------
// 数据加载
// ---------------------------------------------------------------------------
async function refresh({ keepDetail = true } = {}) {
  const [meta, tasks, health, queue, cols] = await Promise.all([
    api('/api/meta'), api('/api/tasks?hide_routine_children=1'),
    api('/api/links/health').catch(() => ({ items: [] })),
    api('/api/tasks/stage').catch(() => ({ items: [], count: 0 })),
    api('/api/colleges/candidates').catch(() => ({ items: [], defaults: [] }))
  ])
  S.meta = meta; S.tasks = tasks.items; S.links = health.items
  S.collegeCandidates = cols.items || []; S.collegeDefaults = cols.defaults || []
  S.queueCount = queue.count || 0
  if (!S.calRange) S.calRange = meta.calendar.default_range || '30d'
  if (keepDetail && S.current) {
    try { S.detail = (await api('/api/tasks/' + S.current)).item }
    catch { S.current = null; S.detail = null }
  }
  render()
}
async function loadRisks() {
  const [r, c, l] = await Promise.all([api('/api/risks'), api('/api/sop-cards'), api('/api/library-items').catch(() => ({ items: [] }))])
  S.risks = r.items || []
  S.sopCards = c.items || []
  S.library = l.items || []
  render()
}
async function loadArchives() {
  const [a, l] = await Promise.all([
    api('/api/archive/tasks'),
    api('/api/archive/ledger').catch(() => null)
  ])
  S.archives = a.items
  S.ledger = l
  render()
}
async function loadLogs() {
  S.logStat = await api('/api/logs/stat')
  render()
}
async function loadTools() {
  const [t, r] = await Promise.all([
    api('/api/tools').catch(() => ({ items: [] })),
    api('/api/tool-runs').catch(() => ({ items: [] }))
  ])
  S.tools = t.items || []
  S.toolRuns = r.items || []
  render()
}
/** M3：一次拉齐主数据页所需数据（全部只读 API） */
async function loadData() {
  const d = S.d
  d.loading = true
  const pg = Number(d.pageSize) > 0
    ? `page_size=${d.pageSize}&page=${d.page || 1}`
    : 'all=1'
  const [ov, cards, vw, en, pm, cf, bt, cd, cr, mc, dn] = await Promise.all([
    api('/api/stats/overview').catch(() => null),
    api('/api/stats/cards').catch(() => ({ cards: [] })),
    api('/api/views').catch(() => ({ items: [], field_options: [] })),
    api(`/api/entities?entity_type=${encodeURIComponent(d.entityType)}&q=${encodeURIComponent(d.q || '')}`
      + (d.qs || []).map(s => `&qs=${encodeURIComponent(s)}`).join('') + `&${pg}`)
      .catch(() => ({ items: [], fields: [], total: 0 })),
    api('/api/entities/pending-match').catch(() => ({ items: [], count: 0 })),
    api('/api/conflicts').catch(() => ({ items: [], count: 0 })),
    api('/api/import/batches').catch(() => ({ items: [] })),
    api('/api/entity-candidates?state=pending').catch(() => ({ items: [] })),
    api('/api/credentials?include_secret=1').catch(() => ({ items: [] })),
    api('/api/mirror/check').catch(() => null),
    api('/api/entities/dup-names').catch(() => ({ items: [] }))
  ])
  d.overview = ov; d.cards = cards.cards || []; d.views = vw.items || []; d.entities = en
  d.pending = pm.items || []; d.conflicts = cf.items || []; d.batches = bt.items || []
  d.candidates = cd.items || []; d.credentials = cr.items || []; d.mirror = mc
  d.dups = dn.items || []
  // 默认列 = 字段注册表里 show_by_default=1 的字段（不再写死在代码里）
  // 教师没有工号，唯一键就是姓名，与「姓名」列完全重复 → 默认只显示一个
  if (!d.cols.length) {
    const defs = (en.fields || []).filter(f => f.show_by_default).map(f => f.code)
    const base = d.entityType === 'teacher' ? ['display_name'] : ['biz_key', 'display_name']
    d.cols = [...base, ...defs.filter(c => !base.includes(c)), 'status']
      .filter(c => c !== 'status' || !base.includes('status'))
  }
  d.loading = false
  render()
}

async function loadConflicts() {
  S.conflicts = await api('/api/conflicts/unified').catch(() => null)
  render()
}
async function openTask(id) {
  S.current = id
  S.tab = 'tasks'
  S.filePage = 1; S.archivePage = 1
  S.closePreview = null; S.archivePreview = null
  S.closeMode = 'final'; S.closeTarget = ''; S.closeTargetQuery = ''
  S.syncPreview = null
  S.copyCheck = null
  S.detail = (await api('/api/tasks/' + id)).item
  // 例程卡要列可选工具；只在打开例程时补拉，不增加普通任务开销
  if (S.detail && isRoutineTask(S.detail)) {
    S.tools = (await api('/api/tools').catch(() => ({ items: [] }))).items || []
  } else if (S.detail) {
    // 打开任务文件区时只做 dry-run：发现三处副本不一致就提示，不自动改文件
    S.copyCheck = await api(`/api/tasks/${id}/copies/check`).catch(() => null)
  }
  render()
}

// ---------------------------------------------------------------------------
// 渲染
// ---------------------------------------------------------------------------
const TABS = [
  { id: 'tasks', label: '任务工作台' }, { id: 'calendar', label: '日历' },
  { id: 'archive', label: '最终归档库' }, { id: 'tools', label: '工具与链接' },
  { id: 'data', label: '主数据' }, { id: 'conflicts', label: '核对' }, { id: 'sop', label: 'SOP / 备忘' },
  { id: 'logs', label: '运行日志' }
]

function render() {
  const online = S.links.filter(l => l.online).length
  $('#hdr-sub').textContent = `v${esc(S.meta ? S.meta.version : '')} · 全本地 · ${S.tasks.length} 条任务 · :6920`
  const hb = $('#health-badge')
  hb.textContent = `外部链接 ${online}/${S.links.length} 在线`
  hb.className = 'badge ' + (online === S.links.length ? 'ok' : 'warn')
  $('#nav').innerHTML = TABS.map(t =>
    `<button data-tab="${t.id}" class="${S.tab === t.id ? 'active' : ''}">${esc(t.label)}</button>`).join('')
  const views = { tasks: tasksView, calendar: calendarView, archive: archiveView,
    tools: toolsView, data: dataView, conflicts: conflictsView, sop: sopView, logs: logsView }
  $('#main').innerHTML = (views[S.tab] || tasksView)()
}

function dictLabel(kind, code) {
  return (S.meta.dicts[kind] || []).find(d => d.code === code)?.label || code || ''
}
const EVENT_ACTION = { create: '创建', delete: '删除', update: '更新', close: '结项', archive: '最终归档',
  'register-file': '登记文件', 'scan-register': '扫描登记', 'intake-task-files': '收进任务', 'bind-folder': '绑定文件夹',
  'ensure-folder': '创建文件夹', 'reparse-due': '补解析截止', 'sync-candidates': '同步候选', 'clear-intake-trash': '清空待清理',
  'calibrate-copies': '校准三处副本', unarchive: '恢复编辑' }
const EVENT_FIELD = { status: '状态', close_mode: '结项出口', due_at: '截止时间', selected_for_archive: '是否归档',
  version_tag: '版本', note: '备注', folder_path: '文件夹路径', closed_at: '结项时间', created_at: '创建时间' }
function eventActionLabel(code) { return EVENT_ACTION[code] || '其他操作' }
function eventFieldLabel(code) { return EVENT_FIELD[code] || '其他字段' }
function eventValueText(field, value) {
  const v = String(value == null ? '' : value)
  if (field === 'status') return ({ doing: '进行中', done: '已完成', cancelled: '已取消', pending: '待办' }[v] || '已更新')
  if (field === 'close_mode') return ({ final: '直接结项', derive: '延伸到其他任务' }[v] || '已更新')
  if (field === 'selected_for_archive' || field === 'selected') return Number(v) ? '是' : '否'
  return v
}

/** task_kind 是三类任务的权威；旧数据里的 is_routine 仅作兜底，避免流程任务被误显示成例程 */
function isRoutineTask(t) {
  return t && (t.task_kind ? t.task_kind === 'routine' : !!t.is_routine)
}

function kindBadge(t) {
  const code = t.task_kind || (t.is_routine ? 'routine' : 'flow')
  const k = ((S.meta.task_kinds || {}).kinds || []).find(x => x.code === code)
  return k ? `<span class="kind">${esc(k.name)}</span>` : ''
}

/** 状态只有三个（进行中 / 已完成 / 已取消）；历史值一律按进行中显示，不再有灰字草稿 */
function statusPill(code) {
  const key = ({ draft: 'doing', planned: 'doing', blocked: 'doing', reviewing: 'doing' }[code]) || code
  const label = dictLabel('task_status', key) || '进行中'
  const cls = key === 'done' ? 'done' : key === 'cancelled' ? 'cancel' : 'doing'
  return `<span class="st ${cls}">${esc(label)}</span>`
}

function taskRowHtml(t) {
  const archived = !!(t.archived_at || t.archive_path)
  const pinned = !!t.pinned
  const phases = t.phase_total ? `${t.phase_done || 0}/${t.phase_total} 环节` : ''
  return `<div class="task-item ${S.current === t.id ? 'active' : ''} ${archived ? 'archived' : ''} ${pinned ? 'pinned' : ''}" data-act="select-task" data-id="${esc(t.id)}">
    <div class="ti-t"><button class="btn xs ti-pin ${pinned ? 'on' : ''}" data-act="task-pin" data-id="${esc(t.id)}"
      title="${pinned ? '取消置顶' : '置顶任务'}">${pinned ? '★' : '☆'}</button>${esc(t.title)}</div>
    <div class="ti-s">${statusPill(t.status)} ${kindBadge(t)}
      ${archived ? '<span class="st archived">已归档</span>' : ''}
      ${isRoutineTask(t)
        ? '<span class="muted small">例程 · 无截止</span>'
        : (t.due_at
          ? `<span class="due" title="原话：${esc(t.due_text || '')}">截止 ${esc(String(t.due_at).slice(5, 16))}${t.due_precision === 'approx' || t.due_precision === 'calendar' ? '（模糊）' : ''}</span>`
          : (t.due_text ? `<span class="st need">截止未识别：${esc(t.due_text)}</span>` : `<span class="muted small">未填截止</span>`))}
    </div>
    <div class="ti-m">
      ${phases ? `<span>${phases}</span>` : ''}
      ${t.file_count ? `<span>${t.file_count} 个过程文件</span>` : ''}
      ${archived ? '' : (t.blockers ? `<span class="st need">${t.blockers} 项未完成</span>` : `<span class="st okc">可以结项</span>`)}
      ${t.status === 'done' && !archived ? `<button class="btn sm primary" data-act="quick-archive" data-id="${esc(t.id)}">归档 →</button>` : ''}
    </div></div>`
}

function tasksView() {
  const all = S.tasks || []
  const isArch = t => !!(t.archived_at || t.archive_path)
  const open = all.filter(t => !isArch(t) && (t.status === 'doing' || ['draft', 'planned', 'blocked', 'reviewing'].includes(t.status)))
    .sort((a, b) => (Number(b.pinned) || 0) - (Number(a.pinned) || 0)
      || String(a.due_at || '9999').localeCompare(String(b.due_at || '9999')))
  // 待办只放流程任务和即时任务；例程按周期自动跑，单独成一个小列表，
  // 否则每天/每周的例程会把真正要干的流程任务挤下去。
  const openTodo = open.filter(t => !isRoutineTask(t))
  const openRoutine = open.filter(t => isRoutineTask(t))
    .sort((a, b) => (Number(b.pinned) || 0) - (Number(a.pinned) || 0)
      || String(a.title || '').localeCompare(String(b.title || ''), 'zh-Hans-CN'))
  const done = all.filter(t => !isArch(t) && t.status === 'done')
    .sort((a, b) => (Number(b.pinned) || 0) - (Number(a.pinned) || 0))
  const cancelled = all.filter(t => !isArch(t) && t.status === 'cancelled')
    .sort((a, b) => (Number(b.pinned) || 0) - (Number(a.pinned) || 0))
  const arch = all.filter(isArch)
  const group = (title, sub, items, emptyText) => `<div class="task-group">
      <div class="tg-head"><span class="tg-t">${title}</span><span class="tg-n">${items.length}</span><span class="tg-sub">${sub}</span></div>
      ${items.length ? `<div class="task-list">${items.map(taskRowHtml).join('')}</div>`
        : `<div class="empty sm">${emptyText}</div>`}
    </div>`
  const queueBar = S.queueCount ? `<div class="queue-bar">
      <b>AI 待确认 ${S.queueCount} 条</b><span>还在队列里，没有写进工作台</span>
      <button class="btn sm primary" data-act="open-queue">逐条确认 →</button></div>` : ''
  return `${queueBar}<div class="two-col">
    <div>
      <div class="card">
        <h2>任务 <span><button class="btn sm" data-act="open-queue">AI 提交待办${S.queueCount ? ` · ${S.queueCount}` : ''}</button>
          <button class="btn primary sm" data-act="new-task">＋ 新建任务</button></span></h2>
        <div class="task-list-wrap">
          ${group('待办任务', '流程 / 即时任务，没结项的先干这些', openTodo, '没有待办任务，点「＋ 新建任务」')}
          ${openRoutine.length ? group('例程任务', '按天/周/月自动跑，不占待办', openRoutine, '') : ''}
          ${group('已完成任务', '还没归档；可以补文件、做检查，确认无误再归档', done, '还没有已完成任务')}
          ${cancelled.length ? group('已取消', '不做了的留着备查，直接归档或删除', cancelled, '') : ''}
        </div>
        ${arch.length ? `<div class="arch-foot">已归档 ${arch.length} 条，不再占任务台的位置
          <button class="btn sm" data-act="goto-archive">去最终归档库 →</button></div>` : ''}
      </div>
      <div class="card"><h2>风险速查</h2>
        <div class="hint">这个任务的坑记在这里；风险库里的条目需要时再拉进任务。</div>
        <button class="btn sm" data-act="goto-sop">打开 SOP / 备忘 →</button>
      </div>
    </div>
    <div>${S.detail ? detailHtml(S.detail) : '<div class="card"><div class="empty">从左侧选一条任务，或新建一条</div></div>'}</div>
  </div>`
}

function dueText(d) {
  if (!d.due_text && !d.due_at) return '未填'
  if (d.due_text && d.due_at && d.due_text !== d.due_at) {
    return `${esc(d.due_text)} → <b>${esc(d.due_at)}</b> <span class="badge gray">${esc(dictLabel('due_precision', d.due_precision))}</span>`
  }
  if (d.due_text && !d.due_at) {
    return `${esc(d.due_text)} <span class="badge warn">未识别 → 不会进日历，请改成具体日期</span>`
  }
  return esc(d.due_at || d.due_text)
}

function routineResultCard(runs) {
  const r = (runs || [])[0]
  if (!r) {
    return `<div class="card routine-result-card"><h2>运行结果</h2>
      <div class="empty">还没有运行记录。到点或点「立即运行」后，这里会显示最近一次运行结果和文件。</div></div>`
  }
  const files = r.output_files || []
  const stateLabel = r.state === 'success' ? '<span class="st done">成功</span>'
    : r.state === 'failed' ? '<span class="st need">失败</span>' : esc(r.state)
  return `<div class="card routine-result-card">
    <h2>运行结果 <span class="badge gray">最近一次</span></h2>
    <div class="kv">
      <div><span>运行日 / 时刻</span>${esc(r.run_date || '—')}${r.slot ? ' · ' + esc(r.slot) : ''}${r.catchup ? ' · 补跑' : ''}</div>
      <div><span>运行记录</span>已自动保存（后台），不需要单独处理</div>
      <div><span>结果</span>${stateLabel} · 归档登记文件 ${Number(r.input_count || 0)} 个 · 工具产出 ${files.length} 个文件</div>
      <div><span>周期文件夹</span><span class="mono small">${esc(r.folder_path || r.period_label || '—')}</span></div>
      <div><span>完成时间</span>${esc(r.finished_display || r.started_display || '—')}</div>
    </div>
    ${r.error ? `<div class="blockers">${esc(r.error)}</div>` : ''}
    ${files.length ? `<table class="grid routine-result-files"><thead><tr><th>结果文件</th><th>路径</th><th>操作</th></tr></thead><tbody>
      ${files.map(f => `<tr><td>${esc(f.original_name)}</td><td class="mono small">${esc(f.file_path)}</td>
        <td class="row-actions"><button class="btn sm" data-act="open-file" data-path="${esc(f.file_path)}">打开</button>
        <button class="btn sm" data-act="open-file" data-path="${esc(f.file_path)}" data-reveal="1">文件夹</button></td></tr>`).join('')}
    </tbody></table>` : `<div class="hint">${Number(r.input_count || 0) ? `本次 ${Number(r.input_count)} 个登记文件已收进周期文件夹，可在上面的「任务文件与运行归档」查看。` : '本次没有登记结果文件；如果工具还在运行，稍后刷新再看。'}</div>`}
  </div>`
}

function localYmd(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
function ymdAdd(s, n) {
  const d = new Date(`${s}T12:00:00`)
  d.setDate(d.getDate() + n)
  return localYmd(d)
}
function mondayOfYmd(s) {
  const d = new Date(`${s}T12:00:00`)
  const day = d.getDay() || 7
  d.setDate(d.getDate() - (day - 1))
  return localYmd(d)
}
function weekNoOf(s, semesterStart) {
  const start = mondayOfYmd(String(semesterStart || ''))
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start)) return 0
  const a = new Date(`${start}T12:00:00`)
  const b = new Date(`${mondayOfYmd(s)}T12:00:00`)
  const n = Math.floor((b - a) / 86400000 / 7) + 1
  return n > 0 ? n : 0
}
/** 手动归档周期：按周给最近 10 周，默认本周；选上周即把整轮归到上一个周次。 */
function routinePeriodOptions(s) {
  if (String(s.period_kind || '') !== 'weekly') return null
  const today = localYmd(new Date())
  const monday = mondayOfYmd(today)
  const semStart = s.semester_start || (s.params && s.params.semester_start) || ''
  return Array.from({ length: 10 }, (_, i) => {
    const mon = ymdAdd(monday, -7 * i)
    const fri = ymdAdd(mon, 4)
    const wn = weekNoOf(mon, semStart)
    const range = `${mon.slice(5).replace('-', '.')}-${fri.slice(5).replace('-', '.')}`
    const prefix = i === 0 ? '本周 · ' : i === 1 ? '上周 · ' : ''
    return {
      value: i === 0 ? today : mon,
      label: `${prefix}${wn ? `第${wn}周 ` : ''}（${range}）`
    }
  })
}

function routineCards(d) {
  const s = d.routine
  if (!s) {
    return `<div class="card routine-card"><h2>例程运行规则 <span class="st need">未配置</span></h2>
      <div class="hint">按天 / 周 / 月自动跑；手动例程只记录，需要时点「立即运行」。每次运行把登记的文件收进周期子文件夹。</div>
      <button class="btn sm primary" data-act="routine-edit">配置运行规则</button></div>`
  }
  const tool = (S.tools || []).find(x => x.id === s.tool_id)
  const runs = d.routine_runs || []
  const freq = s.freq || 'daily'
  const manual = freq === 'manual'
  const times = (s.times || []).map(t =>
    `<span class="time-chip">${esc(t)}<button class="chip-x" data-act="routine-del-time" data-id="${esc(t)}" title="删掉这个启动时间">×</button></span>`).join('')
  const dayLabel = freq === 'monthly'
    ? `每月 ${Number(s.month_day || 1)} 日`
    : ((s.days || []).length === 7 ? '每天' : (s.days || []).map(x => ['周日','周一','周二','周三','周四','周五','周六'][x]).join('、'))
  const last = runs[0]
  const badge = manual ? '<span class="st">手动例程 · 不自动运行</span>' : (s.enabled ? '<span class="st okc">自动运行</span>' : '<span class="st need">已暂停</span>')
  return `<div class="card routine-card">
    <h2>例程运行规则 ${badge}</h2>
    <div class="kv routine-kv">
      <div><span>运行频次</span>${esc(s.freq_label || freq)}</div>
      ${manual ? '' : `<div><span>启动时间</span><span class="times-wrap">${times || '<span class="hint">未设置</span>'}
        <button class="btn xs" data-act="routine-add-time">＋ 时间</button></span></div>
      <div><span>${freq === 'monthly' ? '每月日期' : '运行日'}</span>${esc(dayLabel)}</div>
      <div><span>下次运行</span>${esc(s.next_run_display || '—')}</div>`}
      <div><span>上次运行</span>${esc(s.last_run_display || '—')}</div>
      <div><span>主文件夹</span><span class="mono small">${esc(s.output_root || '未配置')}</span></div>
      <div><span>本次周期</span><span class="mono small">${esc(s.period_today || '—')}</span></div>
      <div><span>校历第 1 周</span><span class="mono small">${esc(s.semester_start || '未设置')}</span></div>
    </div>
    <div class="row-actions">
      <button class="btn sm" data-act="routine-edit">改规则</button>
      <button class="btn sm primary" data-act="routine-run" title="归档本次登记文件并复位父任务状态">运行并归档本次</button>
      ${manual ? '' : `<button class="btn sm ${s.enabled ? '' : 'primary routine-toggle-start'}" data-act="routine-toggle">${s.enabled ? '暂停例程' : '开始例程'}</button>`}
    </div>
    ${s.last_error ? `<div class="blockers">上次失败：${esc(s.last_error)}</div>` : ''}
  </div>
  <div class="card routine-tool-card">
    <h2>工具调度</h2>
    <div class="kv">
      <div><span>绑定工具</span>${tool ? esc(tool.name || tool.id) : (s.tool_id ? esc(s.tool_id) : '未绑定（只记录运行）')}</div>
      <div><span>规则 / profile</span>${esc(s.profile_code || (s.tool_id === 'group-stats' ? 'dorm-return' : '—'))}</div>
      <div><span>最近结果</span>${last ? `${esc(last.state === 'success' ? '成功' : '失败')} · 产出 ${Number(last.output_count || 0)} 个 · ${esc(last.finished_display || last.started_display)}` : '还没有运行记录'}</div>
    </div>
    <div class="hint">${manual ? '手动例程不会自动运行；需要时点“立即运行”，或只登记收材料进度。' : '到点自动运行并调用工具。'}</div>
    ${s.tool_id ? `<div class="row-actions"><button class="btn sm" data-act="routine-open-tool" data-id="${esc(s.tool_id)}">打开工具页</button></div>` : ''}
    ${runs.length ? `<div class="routine-runs"><table class="grid"><thead><tr><th>运行日</th><th>时刻</th><th>结果</th><th>产出</th></tr></thead><tbody>
      ${runs.map(r => `<tr><td class="mono">${esc(r.run_date)}</td><td class="mono">${esc(r.slot || '')}${r.catchup ? ' · 补跑' : ''}</td>
        <td>${r.state === 'success' ? '<span class="st done">成功</span>' : (r.state === 'failed' ? '<span class="st need">失败</span>' : esc(r.state))}</td>
        <td>${Number(r.output_count || 0)}</td></tr>`).join('')}
    </tbody></table></div>` : ''}
  </div>
  ${routineResultCard(runs)}`
}

const NEWS_KIND_LABEL = { event_news: '通讯稿', official_notice: '官网通知', wechat: '微信推文' }
const NEWS_STATUS_LABEL = { draft: '待发布', ready: '待发布', published: '已发布', archive_pending: '待备案', archived: '已备案' }

function publishChannelLabel(parentId, childId) {
  const channels = (S.meta && S.meta.publish_channels) || []
  const p = channels.find(x => x.id === parentId)
  if (!p) return '未选渠道'
  const c = (p.children || []).find(x => x.id === childId)
  return c ? `${p.label} · ${c.label}` : p.label
}

function publishChannelList(p) {
  const state = p.publish_channels_json
  const raw = Array.isArray(state) ? state : jparse(state, [])
  if (Array.isArray(raw) && raw.length) {
    return raw.map(x => ({
      channel: String((x && x.channel) || (x && x.id) || ''),
      subchannel: String((x && x.subchannel) || '')
    })).filter(x => x.channel)
  }
  if (p.publish_channel) return [{ channel: p.publish_channel, subchannel: p.publish_subchannel || '' }]
  return []
}

function publishChannelLabels(p) {
  const list = publishChannelList(p)
  return list.length ? list.map(x => publishChannelLabel(x.channel, x.subchannel)).join('、') : '未选渠道'
}

/**
 * 通讯新闻卡：只在有 news 环节时出现。
 * 一个任务可以同时有多篇（通讯稿/通知/推文），每篇都在这里留下一行线索。
 */
function newsCard(d) {
  const posts = d.news_posts || []
  const phase = (d.phases || []).find(p => p.code === 'news' || p.name === '通讯新闻')
  const base = `/tools/comm-publish/ui.html?task_id=${encodeURIComponent(d.id)}`
  const rows = posts.map(p => {
    const footer = jparse(p.footer_json, {})
    const registry = jparse(p.registry_json, {})
    const registered = !!(registry.registered || registry.registered_at || p.registry_at)
    const kind = p.form_type || 'event_news'
    const status = NEWS_STATUS_LABEL[p.status] || '待发布'
    const canArchive = kind === 'event_news'
    const hasUrl = !!String(p.webplus_url || '').trim()
    const archived = !!p.archive_docx_path || p.status === 'archived'
    const channel = kind === 'wechat' ? '不适用（推文只记链接）' : publishChannelLabels(p)
    return `<div class="delivery">
      <div class="dh"><div class="addr">${esc(NEWS_KIND_LABEL[kind] || kind)}｜${esc(p.title || '（未填标题）')}</div>
        <span class="badge ${p.status === 'archived' ? 'ok' : (p.status === 'draft' || p.status === 'ready' ? 'gray' : 'warn')}">${esc(status)}</span></div>
      <div class="news-flags">
        <button class="flag ${hasUrl ? 'ok' : 'need'}" data-act="news-url" data-id="${esc(p.id)}">发布链接：${hasUrl ? '已回填' : '未回填'}</button>
        ${canArchive ? `<a class="flag ${archived ? 'ok' : 'need'}" href="${base}&post_id=${encodeURIComponent(p.id)}" target="_blank" rel="noopener">备案稿：${archived ? '已生成' : '未生成'}</a>` : ''}
        ${kind === 'official_notice' ? `<button class="flag ${registered ? 'ok' : 'need'}" data-act="news-registry" data-id="${esc(p.id)}">电子备案表：${registered ? '已填写' : '未填写'}</button>` : ''}
        <a class="flag" href="${base}&post_id=${encodeURIComponent(p.id)}" target="_blank" rel="noopener">渠道：${esc(channel)}</a>
      </div>
      <div class="dl">${hasUrl ? `发布链接：<a href="${esc(p.webplus_url)}" target="_blank" rel="noopener">${esc(p.webplus_url)}</a>` : '发布链接：未回填'}${footer.text ? ` ｜ 落款 ${esc(footer.text)}` : ''}</div>
      ${p.archive_docx_path ? `<div class="dl">备案稿：<span class="mono small">${esc(p.archive_docx_path)}</span>${p.archive_pages ? ` · ${p.archive_pages} 页` : ''}${p.archive_printed_at ? ' · 已打印' : ''}</div>` : ''}
      <div class="row-actions">
        <a class="btn sm primary" href="${base}&post_id=${encodeURIComponent(p.id)}" target="_blank" rel="noopener">打开编辑</a>
        ${canArchive ? `<a class="btn sm" href="${base}&post_id=${encodeURIComponent(p.id)}" target="_blank" rel="noopener">备案 / 打印</a>` : ''}
      </div>
    </div>`
  }).join('')
  const doneCount = posts.filter(p => {
    const kind = p.form_type || 'event_news'
    const registry = jparse(p.registry_json, {})
    const registered = !!(registry.registered || registry.registered_at || p.registry_at)
    const hasUrl = !!String(p.webplus_url || '').trim()
    if (kind === 'event_news') return hasUrl && p.status === 'archived'
    if (kind === 'official_notice') return hasUrl && registered
    return hasUrl
  }).length
  return `<div class="card">
    <h2>通讯新闻 <span class="badge ${posts.length && doneCount === posts.length ? 'ok' : 'gray'}">${posts.length ? `${doneCount}/${posts.length} 已发布` : '0 篇'}</span>
      <a class="btn sm" href="${base}" target="_blank" rel="noopener">＋ 新建稿件</a></h2>
    <div class="hint">通讯稿、官网通知、微信推文可以同时登记；落款在编辑时选。</div>
    ${posts.length ? rows : `<div class="empty">还没有稿件。点「＋ 新建稿件」开始；只有确实发了新闻的任务才需要建。</div>`}
  </div>`
}

function detailHtml(d) {
  const cc = d.close_check || { blockers: [], warnings: [], summary: {} }
  const syncedAt = (d.colleges || []).map(c => c.electronic_synced_at).filter(Boolean).sort().pop() || ''
  const st = dictLabel('task_status', d.status)
  // 卡片跟着环节走：没有对应环节、也没有对应数据，就不显示这张卡（D89）
  const phaseCodes = new Set((d.phases || []).map(p => p.code))
  const phaseNames = new Set((d.phases || []).map(p => p.name))
  const hasPhase = c => phaseCodes.has(c) || phaseNames.has(c)
  const isInstant = !(d.phases || []).length
  const prof = { hasE: false, hasP: false, hasNotify: false }
  for (const p of (d.phases || [])) {
    const code = String(p.code || ''), name = String(p.name || '')
    if (code === 'collect' || (/汇总/.test(name) && !/电子表|纸质表/.test(name))) { prof.hasE = true; prof.hasP = true }
    if (code === 'collect_e' || /电子表/.test(name)) prof.hasE = true
    if (code === 'collect_p' || /纸质表/.test(name)) prof.hasP = true
    if (code === 'notify' || /通知/.test(name)) prof.hasNotify = true
  }
  const showDeliver = hasPhase('deliver') || hasPhase('材料报送') || (d.deliveries || []).length > 0
  // 只有存在「通讯新闻」环节（或已经建过稿件）才显示；普通任务不受影响
  const showNews = !isInstant && (hasPhase('news') || hasPhase('通讯新闻') || (d.news_posts || []).length > 0)
  // 有任一矩阵环节才出矩阵；材料报送本身不需要学院矩阵（即使库里还留着旧学院条目）
  const showColleges = !isInstant && (prof.hasE || prof.hasP || prof.hasNotify)
  const showMemo = !isRoutineTask(d)
  const targetQ = String(S.closeTargetQuery || '').trim().toLowerCase()
  const isArchivedTask = t => !!(t.archived_at || t.archive_path)
  const clueAt = t => String(t.created_at || t.start_at || t.updated_at || '')
  const targetMatch = t => !targetQ ||
    [t.title, t.note, t.keywords_json, t.owner].some(x => String(x || '').toLowerCase().includes(targetQ))
  const targetCandidates = S.tasks.filter(t => t.id !== d.id && targetMatch(t))
    .sort((a, b) => clueAt(b).localeCompare(clueAt(a)) || String(a.title).localeCompare(String(b.title)))
  const targetOption = t => `<option value="${esc(t.id)}" ${S.closeTarget === t.id ? 'selected' : ''}>${esc(t.title)}${t.status === 'done' && !isArchivedTask(t) ? '（已完成未归档）' : ''}</option>`
  const pendingTargets = targetCandidates.filter(t => !isArchivedTask(t) && t.status !== 'cancelled')
  const archivedTargets = targetCandidates.filter(t => isArchivedTask(t) || t.status === 'cancelled')
  const targetOptions = `${pendingTargets.length ? `<optgroup label="待办（${pendingTargets.length}）">${pendingTargets.map(targetOption).join('')}</optgroup>` : ''}${archivedTargets.length ? `<optgroup label="已归档 / 已取消（${archivedTargets.length}）">${archivedTargets.map(targetOption).join('')}</optgroup>` : ''}`
  const preview = S.closePreview ? `
    <div class="card"><h2>结项预览 ${S.closePreview.ok ? '<span class="badge ok">闸门通过</span>' : '<span class="badge err">未通过</span>'}</h2>
      ${S.closePreview.ok
        ? `<div class="hint">全部环节、报送口、通讯新闻都已满足。出口：${S.closePreview.mode === 'derive' ? '延伸到其他任务' : '直接结项'}。确认后才真正写入。</div>
           <button class="btn primary sm" data-act="close-confirm">确认结项</button>`
        : `<div class="blockers"><b>还有 ${S.closePreview.blockers.length} 项未通过：</b><ul>${S.closePreview.blockers.map(b =>
            `<li>${esc(b.label)} <span class="dt">— ${esc(b.detail || b.type)}</span></li>`).join('')}</ul></div>`}
    </div>` : ''
  return `
  <div class="card detail-head">
    <h2>${esc(d.title)} ${statusPill(d.status)}
      ${isRoutineTask(d) ? '<span class="st routine">例程 · ' + esc(dictLabel('routine_kind', d.routine_kind)) + '</span>' : ''}
      ${(d.archive_path || d.archived_at) ? '<span class="st archived">已归档</span>' : ''}</h2>
    <div class="kv">
      <div><span>来源</span>${esc(dictLabel('task_source', d.source))}</div>
      <div><span>${isRoutineTask(d) ? '运行' : '截止'}</span>${isRoutineTask(d) ? '按例程时间（无截止）' : dueText(d)}</div>
      <div><span>负责人</span>${esc(d.owner || '未填')}</div>
      <div><span>模板</span>${esc((S.meta.templates.find(t => t.id === d.template_id) || {}).name || '即时任务')}</div>
      ${isRoutineTask(d) ? '' : `<div><span>归档策略</span>${esc(dictLabel('archive_policy', d.archive_policy))}</div>`}
      ${isRoutineTask(d) ? '' : `<div><span>结项出口</span>${esc(dictLabel('close_mode', d.close_mode) || '未记录')}</div>`}
      ${showDeliver ? `<div><span>报送口</span>${cc.summary.delivery_targets || 0}</div>` : ''}
      ${showColleges ? `<div><span>参与学院</span>${cc.summary.colleges_selected || 0}</div>` : ''}
      <div><span>文件登记</span>${(d.file_refs || []).length}</div>
      <div><span>任务文件夹</span><span class="mono small">${d.archive_path ? '已归档，任务文件夹已移除' : esc(d.folder_path || '未创建（首个过程文件时自动建）')}</span></div>
    </div>
    ${isRoutineTask(d) ? '' : `<div class="close-inline">
      <span class="ci-label">结项出口</span>
      <label class="cb"><input type="radio" name="close-mode" data-change="close-mode" value="final" ${S.closeMode === 'final' ? 'checked' : ''}> 直接结项</label>
      <label class="cb"><input type="radio" name="close-mode" data-change="close-mode" value="derive" ${S.closeMode === 'derive' ? 'checked' : ''}> 延伸</label>
      ${S.closeMode === 'derive' ? `<div class="close-target-pick">
        <input class="mini" id="close-target-q" data-change="close-target-q" value="${esc(S.closeTargetQuery || '')}" placeholder="搜索任务标题 / 关键词">
        <button class="btn sm" data-act="close-target-search">筛选</button>
        ${targetQ ? `<button class="btn sm" data-act="close-target-clear">清除</button>` : ''}
        <select class="mini" data-change="close-target"><option value="">— 选任务（${pendingTargets.length + archivedTargets.length}）—</option>${targetOptions}</select>
      </div>` : ''}
      <span class="ci-tip">${S.closeMode === 'derive' ? '串成连续线索' : '线索到此为止'}</span>
    </div>`}
    ${d.note ? `<div class="hint">${esc(d.note)}</div>` : ''}
    ${d.keywords_json && d.keywords_json !== '[]' ? `<div class="hint">匹配关键词：${esc(d.keywords_json)}</div>` : ''}
    <div class="row-actions">
      <button class="btn sm" data-act="edit-task">编辑</button>
      ${isRoutineTask(d)
        ? '<span class="hint">例程本身不结项；每次运行会自动把登记文件收进周期文件夹，并记录工具产出。运行成功后，父任务的环节和学院缴纳状态会复位到下一轮起点。</span>'
        : (d.archived_at || d.archive_path)
          ? `<span class="hint">已归档。要返工改东西：到「最终归档库」点「恢复编辑」。</span>`
          : (d.status === 'done'
            ? '<button class="btn sm primary" data-act="archive-preview">最终归档</button>'
            : '<button class="btn sm primary" data-act="close-task">检查并结项</button>')}
      <button class="btn sm" data-act="backup" title="把整个 workbench.db 复制一份到 workbench/data/backups/，只留最近 30 份；出错时可用它恢复">备份数据库（整库复制）</button>
      <button class="btn sm danger" data-act="delete-task">删除</button>
    </div>
  </div>

  ${preview}
  ${isRoutineTask(d) ? routineCards(d) : ''}
  ${isRoutineTask(d) ? '' : gateCard(cc)}

  <div class="card">
    <h2>环节 <button class="btn sm" data-act="add-phase">＋ 加环节</button></h2>
    ${isInstant
      ? `<div class="hint">即时任务默认一个「业务对接」环节；要报送、汇总就再点「＋ 加环节」。</div>`
      : `<div class="hint">点环节切状态；↑↓ 调顺序，用不上的直接 × 删掉。</div>`}
    <div class="phase-row">${(d.phases || []).length ? d.phases.map((p, i) =>
      `<div class="phase-wrap">
        <div class="phase ${esc(p.state)}" data-act="phase-cycle" data-id="${esc(p.id)}" data-state="${esc(p.state)}"
          title="点击切换状态">${esc(p.sort_order ? p.sort_order + '. ' : '')}${esc(p.name)}<span class="ph-st">${esc(dictLabel('phase_state', p.state))}</span></div>
        <div class="phase-ops">
          <button class="btn xs" data-act="phase-move" data-id="${esc(p.id)}" data-dir="-1" title="上移" ${i === 0 ? 'disabled' : ''}>↑</button>
          <button class="btn xs" data-act="phase-move" data-id="${esc(p.id)}" data-dir="1" title="下移" ${i === d.phases.length - 1 ? 'disabled' : ''}>↓</button>
          <button class="btn xs danger" data-act="del-phase" data-id="${esc(p.id)}" title="删除环节">×</button>
        </div>
      </div>`).join('')
      : '<span class="hint">（还没有环节）</span>'}</div>
  </div>

  ${showNews ? newsCard(d) : ''}

  ${showDeliver ? deliveryCard(d) : ''}

  ${showColleges ? collegesCard(d) : ''}

  ${showMemo ? memoCard(d) : ''}

  ${chainCard(d)}
  ${isRoutineTask(d) ? '' : expenseCard(d)}
  ${filesCard(d)}

  <div class="card"><h2>最近事件 <span class="badge gray">${d.events.length}</span></h2>
    ${d.events.length ? `<table class="grid"><thead><tr><th>时间</th><th>操作者</th><th>动作</th><th>对象</th></tr></thead><tbody>
      ${d.events.slice(0, 12).map(e => `<tr><td class="mono">${esc(e.at.slice(0, 19).replace('T', ' '))}</td>
        <td>${esc(e.actor)}</td><td>${esc(e.action)}</td><td>${esc(e.target_table)} ${esc(e.field ? '· ' + e.field : '')}</td></tr>`)}
      </tbody></table>` : '<div class="hint">暂无事件</div>'}
  </div>`
}

/**
 * 结项检查卡：只核「环节 / 报送口 / 通讯新闻」，逐行给状态。
 * 环节是唯一的手工闸门；学院矩阵、踩坑提醒都只是参考，不挡结项。
 */
function gateCard(cc) {
  const rows = cc.rows || []
  const left = rows.filter(r => !r.done).length
  const head = left ? `<span class="st need">${left} 项未完成</span>` : '<span class="st okc">全部完成</span>'
  return `<div class="card gate-card"><h2>结项检查 ${head}</h2>
    ${rows.length ? `<div class="gate-list">${rows.map(r => `<div class="gate-row ${r.done ? 'ok' : 'need'}">
      <span class="st ${r.done ? 'done' : 'need'}">${r.done ? '已完成' : '未完成'}</span>
      <span class="gr-t">${esc(r.label)}</span>
      <span class="gr-k">${esc(r.detail || '')}</span></div>`).join('')}</div>`
      : '<div class="hint">这条任务没有环节、报送口和通讯新闻，直接点「检查并结项」就行。</div>'}
    <div class="hint">只核环节、报送口、通讯新闻这三样；学院矩阵和踩坑提醒不挡结项。</div>
    ${(cc.warnings || []).length ? `<div class="gate-warn">${cc.warnings.slice(0, 4).map(w => `<div>· ${esc(w.label)}</div>`).join('')}</div>` : ''}
  </div>`
}

function deliveryLabel(x) {
  const label = String(x.address_label || '').trim()
  const channel = String(x.channel || '').trim()
  const addr = String(x.address || '').trim() || '未填地址'
  const prefix = label || ((channel && !/^(email|邮箱|邮件)$/i.test(channel)) ? channel : '')
  return prefix ? `${prefix} · ${addr}` : addr
}

function deliveryCard(d) {
  const rows = d.deliveries || []
  return `<div class="card">
    <h2>报送口 <button class="btn sm primary" data-act="add-delivery">＋ 报送口</button></h2>
    <div class="hint">一行一个报送口，逐个核销，全部核销才放行。截止可以直接写「下周三」这种说法。</div>
    ${rows.length ? rows.map(x => {
      const mats = jparse(x.materials_json, [])
      return `<div class="delivery ${x.state === 'cleared' ? 'cleared' : ''}">
        <div class="dh"><div class="addr">${esc(deliveryLabel(x))}</div>
          <span class="st ${x.state === 'cleared' ? 'done' : 'need'}">${esc(dictLabel('delivery_state', x.state))}</span></div>
        <div class="dl">截止 ${esc(x.deadline || '未填')}${x.deadline_text && x.deadline_text !== x.deadline ? `（原话：${esc(x.deadline_text)}）` : ''} ｜ 主题/命名 ${esc(x.subject_rule || x.naming_rule || '未填')}</div>
        ${mats.length ? `<div class="mat">材料：${mats.map(m => esc(typeof m === 'string' ? m : (m.name || JSON.stringify(m)))).join('、')}</div>` : ''}
        ${x.note ? `<div class="dl">${esc(x.note)}</div>` : ''}
        <div class="row-actions">
          ${x.state !== 'cleared' ? `<button class="btn sm" data-act="clear-delivery" data-id="${esc(x.id)}">标记已核销</button>` : ''}
          <button class="btn sm" data-act="edit-delivery" data-id="${esc(x.id)}">编辑</button>
          <button class="btn sm danger" data-act="del-row" data-kind="deliveries" data-id="${esc(x.id)}">删除</button>
        </div>
      </div>` }).join('') : '<div class="empty">还没有报送口。双邮箱通知就在这里拆成两行</div>'}
  </div>`
}

function collegesCard(d) {
  // units 表是唯一顺序源：候选接口返回的 42 个单位顺序，别名也映射到同一排位。
  const cands = S.collegeCandidates || []
  const orderMap = new Map()
  const canonicalMap = new Map()
  cands.forEach((c, i) => {
    if (!c || !c.college) return
    if (!orderMap.has(c.college)) orderMap.set(c.college, i)
    canonicalMap.set(c.college, c.college)
    for (const a of (c.aliases || [])) {
      if (a && !orderMap.has(a)) orderMap.set(a, i)
      if (a && !canonicalMap.has(a)) canonicalMap.set(a, c.college)
    }
  })
  const rank = n => orderMap.has(n) ? orderMap.get(n) : 9999
  const canonName = n => canonicalMap.get(n) || n
  const byRank = (a, b) => rank(a.college) - rank(b.college) || String(a.college).localeCompare(String(b.college), 'zh')
  const all = (d.colleges || []).slice().sort(byRank)
  const chosen = all.filter(c => c.selected)
  const unsel = all.filter(c => !c.selected)
  const inTask = new Set(all.map(c => canonName(c.college)))
  const candsMissing = cands.filter(c => !inTask.has(c.college)).sort(byRank)
  const syncedAt = all.map(c => c.electronic_synced_at).filter(Boolean).sort().pop() || ''
  const hasNotify = (d.phases || []).some(p => p.code === 'notify' || /通知/.test(p.name || ''))
  const hasE = (d.phases || []).some(p => p.code === 'collect_e' || p.code === 'collect' || /电子表/.test(p.name || ''))
  const hasP = (d.phases || []).some(p => p.code === 'collect_p' || p.code === 'collect' || /纸质表/.test(p.name || ''))
  // 二元状态：只认「未交 / 已交」「未通知 / 已通知」；历史 na 归到未交
  const eNorm = v => (v === 'done' || v === 'submitted') ? 'done' : 'unknown'
  const pNorm = v => v === 'done' ? 'done' : 'unknown'
  const nNorm = v => v === 'done' ? 'done' : 'unknown'
  const seg = (id, field, cur, opts) => `<div class="cseg">${opts.map(o =>
    `<button class="seg-btn ${cur === o.v ? 'on ' + o.cls : ''}" data-act="college-state"
      data-id="${esc(id)}" data-field="${field}" data-value="${o.v}" title="${esc(o.tip)}">${o.t}</button>`).join('')}</div>`
  const stE = [ { v: 'unknown', t: '未交', cls: 'need', tip: '还没收到' },
    { v: 'done', t: '已交', cls: 'ok', tip: '已经收到' } ]
  const stN = [ { v: 'unknown', t: '未通知', cls: 'need', tip: '还没通知这个学院' },
    { v: 'done', t: '已通知', cls: 'ok', tip: '已经通知到' } ]
  return `<div class="card">
    <h2>学院矩阵 <span class="tg-n">${chosen.length} 个参与</span>
      <span><button class="btn sm" data-act="sync-candidates">加载全部候选单位</button>
      <button class="btn sm" data-act="collector-refresh">刷新收集器</button></span></h2>
    <div class="hint">候选单位来自联系人表的「单位」页；默认参选的已勾上，其余点「＋」加进来。</div>
    ${chosen.length ? `<div class="college-list">${chosen.map(c => `<div class="college-item">
        <label class="ci-name"><input type="checkbox" data-change="college-selected" data-id="${esc(c.id)}" checked>${esc(c.college)}</label>
        ${hasE ? `<div class="ci-line"><span class="ci-k">电子表</span>${seg(c.id, 'electronic_status', eNorm(c.electronic_status), stE)}</div>` : ''}
        ${hasP ? `<div class="ci-line"><span class="ci-k">纸质表</span>${seg(c.id, 'paper_status', pNorm(c.paper_status), stE)}</div>` : ''}
        ${hasNotify ? `<div class="ci-line"><span class="ci-k">通知</span>${seg(c.id, 'notify_status', nNorm(c.notify_status), stN)}</div>` : ''}
        ${c.electronic_synced_at ? `<div class="hint tiny">收集器同步 ${esc(String(c.electronic_synced_at).slice(5, 16).replace('T', ' '))}</div>` : ''}
      </div>`).join('')}</div>`
      : `<div class="empty">还没有单位条目。${hasE || hasP || hasNotify ? '点「加载全部候选单位」会带出 contacts.xlsx 的 units 表里的全部候选' : '加「电子表 / 纸质表 / 通知」环节会自动带出全部候选单位'}</div>`}
    ${unsel.length ? `<div class="chip-row"><span class="chip-l">已加载但没参与：</span>${unsel.map(c =>
      `<span class="chip">${esc(c.college)}<button class="btn xs" data-act="college-enable" data-id="${esc(c.id)}" title="勾上参与">＋</button></span>`).join('')}</div>` : ''}
    ${candsMissing.length ? `<div class="chip-row"><span class="chip-l">还能加：</span>${candsMissing.map(c =>
      `<span class="chip ghost">${esc(c.college)}<button class="btn xs" data-act="college-add" data-name="${esc(c.college)}" title="加进来并参与">＋</button></span>`).join('')}</div>` : ''}
    <div class="hint tiny">点一下切「未交 / 已交」；没绑定的环节不显示。${syncedAt ? ` 电子表上次同步 ${esc(String(syncedAt).slice(5, 16).replace('T', ' '))}。` : ''}</div>
  </div>`
}
/**
 * 踩坑提醒 / 本任务备忘：
 * 风险库按 phase_code 自动匹配当前任务已有环节，只提醒、不进闸门；
 * 下面的 textarea 是这条任务的自由备忘（存 tasks.note）。
 */
function memoCard(d) {
  const pitfalls = d.pitfalls || []
  const phaseLabel = code => {
    const p = (d.phases || []).find(x => x.code === code || x.name === code)
    return p ? p.name : (code || '通用')
  }
  return `<div class="card memo-card">
    <h2><span class="memo-title">踩坑提醒 / 本任务备忘 <span class="badge gray">${pitfalls.length} 条提醒</span></span>
      <span class="memo-actions"><button class="btn sm" data-act="pitfall-from-risk">从风险库添加</button>
      <button class="btn sm" data-act="pitfall-new">＋ 添加提醒</button></span></h2>
    <div class="hint">本任务的提醒，随手加、改、删；要复用的坑从「从风险库添加」挑。</div>
    ${pitfalls.length ? pitfalls.map(r => {
      const checks = jparse(r.prevention_check_json, [])
      return `<div class="pitfall">
        <div class="pit-head"><b>${esc(r.title)}</b><span class="badge gray">${esc(phaseLabel(r.phase_code))}</span>
          ${r.source_risk_id ? '<span class="badge gray">来自风险库</span>' : ''}
          <span class="grow"></span>
          <button class="btn xs" data-act="pitfall-edit" data-id="${esc(r.id)}">编辑</button>
          <button class="btn xs danger" data-act="pitfall-del" data-id="${esc(r.id)}">删除</button></div>
        ${r.symptom ? `<div class="pit-l"><span>现象</span>${esc(r.symptom)}</div>` : ''}
        ${r.root_cause ? `<div class="pit-l"><span>根因</span>${esc(r.root_cause)}</div>` : ''}
        ${checks.length ? `<div class="pit-l"><span>防错要点</span><ul>${checks.map(x =>
          `<li>${esc(typeof x === 'string' ? x : (x.label || x.name || JSON.stringify(x)))}</li>`).join('')}</ul></div>` : ''}
      </div>`
    }).join('') : '<div class="empty sm">本任务还没有踩坑提醒。可以「从风险库添加」，也可以直接「＋ 添加提醒」。</div>'}
    <div class="memo-edit">
      <label>本任务备忘（自由填写，保存后写进任务）</label>
      <textarea id="task-memo" rows="4" placeholder="这次踩到的坑、临时口径、要跟谁确认……">${esc(d.note || '')}</textarea>
      <div class="row-actions">
        <button class="btn sm primary" data-act="save-task-memo">保存备忘</button>
        <button class="btn sm" data-act="goto-sop">去风险库管理 →</button>
      </div>
    </div>
  </div>`
}

/** 任务级踩坑表单；同时存入风险库由 checkbox 控制 */
function pitfallFields(p = {}) {
  const checks = jparse(p.prevention_check_json, [])
  return [
    { key: 'title', label: '提醒标题', default: p.title || '', placeholder: '如：双邮箱通知只发了第一个' },
    { key: 'phase_code', label: '所属环节', type: 'select', default: p.phase_code || 'deliver',
      options: (((S.detail && S.detail.phases) || []).map(x => ({ value: x.code, label: x.name })))
        .concat([{ value: '', label: '通用 / 不挂环节' }]) },
    { key: 'symptom', label: '现象', default: p.symptom || '' },
    { key: 'root_cause', label: '根因', default: p.root_cause || '' },
    { key: 'prevention', label: '防错要点（一行一条）', type: 'textarea',
      default: checks.map(x => typeof x === 'string' ? x : (x.label || x.name || '')).filter(Boolean).join('\n') },
    { key: 'also_risk', label: '同时存入风险库（以后同类环节任务可复用）', type: 'checkbox', default: p.source_risk_id ? 0 : 0 }
  ]
}
function pitfallBody(v) {
  return {
    title: String(v.title || '').trim(), phase_code: v.phase_code || '',
    symptom: v.symptom || '', root_cause: v.root_cause || '',
    prevention_check_json: String(v.prevention || '').split(/\n+/).map(s => s.trim()).filter(Boolean)
  }
}

function chainCard(d) {
  const c = d.chain || { nodes: [], edges: [], length: 0, is_linear: true }
  return `<div class="card"><h2>任务线索 <span class="badge gray">${c.length} 节点 / ${c.edges.length} 连接</span></h2>
    <div class="hint">结项时可以延伸到后续任务，串成一条线。</div>
    ${c.nodes.length ? c.nodes.map(n => `<div class="chain-node" style="margin-left:${n.depth * 18}px">
      ${n.depth ? '└─ ' : ''}${esc(n.task.title)}
      <span class="badge gray">${esc(n.task.status)}</span>
      ${n.task.id === d.id ? '<span class="badge">当前</span>' : ''}
      <button class="btn sm" data-act="select-task" data-id="${esc(n.task.id)}">打开</button>
    </div>`).join('') : '<div class="empty">单条任务，尚无延伸链</div>'}
    <div class="row-actions"><button class="btn sm" data-act="export-clue">导出线索 md</button></div>
  </div>`
}

function archiveConfirmCard(ap) {
  if (!ap) return ''
  return `<div class="archive-preview">
    <h3>归档确认
      <span class="badge ${ap.warnings && ap.warnings.length ? 'warn' : 'ok'}">${ap.file_count ? ap.file_count + ' 个过程文件' : '无过程文件 · 仅记总账'}</span></h3>
    <div class="hint">过程文件目录：<span class="mono">${esc(ap.archive_path || '（无过程文件，不建目录）')}</span>
      ｜任务总账：<span class="mono">${esc(ap.ledger_path || '任务总账.md')}</span>
      ｜线索 ${ap.chain_length || 1} 节点
      ｜任务文件夹里的文件会移进「任务归档」，原夹清空后移除${ap.ignored_outside && ap.ignored_outside.length ? `；另有 ${ap.ignored_outside.length} 条任务文件夹外的旧登记不进归档` : ''}</div>
    ${(ap.warnings || []).map(w => `<div class="badge warn">${esc(w)}</div>`).join(' ')}
    ${ap.copy_sync && ap.copy_sync.plans && ap.copy_sync.plans.length ? `<div class="hint">归档前会校准：${ap.copy_sync.plans.slice(0, 6).map(p => esc(p.source_path)).join('、')}${ap.copy_sync.plans.length > 6 ? ' …' : ''}（取最后修改的那份）</div>` : ''}
    ${ap.copy_cleanup && ap.copy_cleanup.moved && ap.copy_cleanup.moved.length ? `<div class="hint">归档后会移入待清理的副本：${ap.copy_cleanup.moved.length} 个；仍被其他任务/收集器引用的会留在原处。</div>` : ''}
    ${ap.copy_cleanup && ap.copy_cleanup.partial && ap.copy_cleanup.partial.length ? `<div class="hint">有 ${ap.copy_cleanup.partial.length} 个源文件被占用：会先把副本放进待清理，原件留到下次重试。</div>` : ''}
    ${ap.internal_duplicates && ap.internal_duplicates.length ? `<div class="hint">任务文件夹内有 ${ap.internal_duplicates.length} 个同内容重复副本，会先移入 <span class="mono">_待清理/重复副本</span>，再归档保留的那一份。</div>` : ''}
    ${ap.file_count ? `<ul>${(ap.files || []).map(f => `<li>${esc(f.original_name)} ${esc(dictLabel('file_version', f.version_tag))}</li>`).join('')}</ul>`
      : '<div class="hint">不复制文件，把任务记录和经过写进总账。</div>'}
    <div class="row-actions">
      <button class="btn primary sm" data-act="archive-apply">确认归档（${ap.file_count ? '移动文件 + 记入总账' : '仅记入任务总账'}）</button>
      <button class="btn sm" data-act="archive-cancel">取消</button>
    </div></div>`
}

function filesCard(d) {
  const ownRefs = d.file_refs || []
  const ownKeys = new Set(ownRefs.flatMap(x => [
    String(x.file_sha256 || '').toLowerCase(),
    String(x.file_path || '').replace(/\\/g, '/').toLowerCase()
  ].filter(Boolean)))
  const runRefs = (d.routine_run_refs || []).filter(x => {
    if (ownRefs.some(y => y.id === x.id)) return false
    const sha = String(x.file_sha256 || '').toLowerCase()
    const p = String(x.file_path || '').replace(/\\/g, '/').toLowerCase()
    return !(sha && ownKeys.has(sha)) && !(p && ownKeys.has(p))
  })
  const refs = [...ownRefs, ...runRefs]
  const receiptRefs = refs.filter(f => f.folder_role === 'receipt')
  const duplicateRefs = refs.filter(f => f.duplicate_of && f.folder_role !== 'receipt')
  const fileRefs = refs.filter(f => f.folder_role !== 'receipt' && !f.duplicate_of)
  const folders = d.folders || []
  const routineMode = isRoutineTask(d)
  const ap = S.archivePreview
  const archived = d.archive_path || d.archived_at
  const taskFolderPath = (folders.find(f => f.exists_on_disk) || {}).folder_path
    || (d.routine && d.routine.output_root)
    || (archived && d.archive_path)
    || (d.folder_path && !folders.length ? d.folder_path : '')
    || ''
  const normPath = p => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '')
  const taskRoot = normPath(taskFolderPath)
  const inTaskFolder = f => !!taskRoot && (normPath(f.file_path) === taskRoot || normPath(f.file_path).startsWith(taskRoot + '/'))
  const outsideRefs = fileRefs.filter(f => !inTaskFolder(f))
  const insideRefs = fileRefs.filter(f => inTaskFolder(f))
  const pageSize = Math.max(1, Number(S.fileLimit || 10))
  const totalPages = Math.max(1, Math.ceil(fileRefs.length / pageSize))
  const page = Math.min(Math.max(1, Number(S.filePage || 1)), totalPages)
  const shownRefs = fileRefs.slice((page - 1) * pageSize, page * pageSize)
  const pager = fileRefs.length > pageSize ? `<div class="row-actions">
      <button class="btn sm" data-act="file-page" data-page="${page - 1}" ${page <= 1 ? 'disabled' : ''}>上一页</button>
      <span class="hint">第 ${page} / ${totalPages} 页 · 每页 ${pageSize} 条</span>
      <button class="btn sm" data-act="file-page" data-page="${page + 1}" ${page >= totalPages ? 'disabled' : ''}>下一页</button>
      <select class="mini" data-change="file-limit">
        <option value="5" ${pageSize === 5 ? 'selected' : ''}>每页 5</option>
        <option value="10" ${pageSize === 10 ? 'selected' : ''}>每页 10</option>
        <option value="20" ${pageSize === 20 ? 'selected' : ''}>每页 20</option>
      </select>
    </div>` : ''
  const title = routineMode ? '任务文件与运行归档' : '文件与最终归档'
  return `<div class="card"><h2>${title} <span class="badge gray">${fileRefs.length} 条登记${routineMode && runRefs.length ? ` · 含 ${runRefs.length} 个工具产出` : ''}${insideRefs.length !== fileRefs.length ? ` · ${insideRefs.length} 个在任务文件夹` : ''}${duplicateRefs.length ? ` · ${duplicateRefs.length} 条同内容副本` : ''}</span></h2>
    <div class="hint">${routineMode
      ? '运行前把这次的材料登记进来，点「运行并归档本次」会收进长期任务下按周期命名的子文件夹；跑完自动复位到下一轮。'
      : '登记只是记下文件在哪；点「收进任务」才复制一份到任务文件夹，原件不动。归档时以最后修改的那份为准，多余的副本挪到 <span class="mono">研究生处/_待清理/</span>，不删原文件。'}</div>
    ${folders.length ? `<div class="hint">已绑定文件夹：${folders.map(f => `<span class="mono small">${esc(f.folder_path)}</span>${f.exists_on_disk ? ' ✓' : '（未创建）'}`).join('　')}</div>` : ''}
    <div class="row-actions">
      <button class="btn sm" data-act="scan-files" title="学院文件夹、研究生处、QQ下载、本地图片目录；视频按单独的体积上限">扫描文件</button>
      <label class="muted small" style="display:inline-flex;align-items:center;gap:5px;margin:0 4px">
        最近 <input type="number" id="scanDays" value="5" min="1" max="3650" step="1"
          style="width:54px;padding:3px 5px" title="只扫描这个天数内修改过的文件"> 天
      </label>
      <button class="btn sm" data-act="register-file">手动登记文件</button>
      ${!routineMode && !archived ? '<button class="btn sm" data-act="sync-task-folder" title="你在任务文件夹里手动新建子目录、移动或改名后，用它把登记跟上磁盘现状；归档会保留子目录层级">更新任务文件</button>' : ''}
      <button class="btn sm" data-act="intake-files">收进任务</button>
      ${taskFolderPath ? `<button class="btn sm" data-act="open-file" data-path="${esc(taskFolderPath)}" data-reveal="0">打开任务文件夹</button>` : ''}
      ${!routineMode && fileRefs.length ? '<button class="btn sm" data-act="copy-check">检查三处副本</button>' : ''}
      <button class="btn sm" data-act="intake-clean">清空待清理</button>
      ${fileRefs.some(f => f.memo_file_id) ? '<button class="btn sm" data-act="sync-memo">同步备忘副本</button>' : ''}
      ${routineMode
        ? `<button class="btn sm primary" data-act="routine-run">运行并归档本次</button>
           ${d.routine && d.routine.period_today ? `<span class="badge gray">本次周期 ${esc(d.routine.period_today)}</span>` : ''}`
        : `<button class="btn sm primary" data-act="archive-preview">${archived ? '重新归档预览' : '最终归档预览'}</button>`}
    </div>
    ${routineMode ? `<div class="hint">${d.routine
      ? `当前周期：<span class="mono">${esc(d.routine.period_today || '—')}</span>；主文件夹：<span class="mono">${esc(d.routine.output_root || '未配置')}</span>；校历第 1 周起点：<span class="mono">${esc(d.routine.semester_start || '未设置')}</span>。`
      : '还没有配置运行规则；先点右上「配置运行规则」设置频次、主文件夹和学期第 1 周起点。'}</div>` : ''}
    ${!routineMode && outsideRefs.length ? `<div class="hint">有 ${outsideRefs.length} 条登记不在任务文件夹里，归档时不动它们。</div>` : ''}
    ${!routineMode && S.copyCheck && (S.copyCheck.moved || []).length ? `<div class="hint copy-hint">
      有 ${S.copyCheck.moved.length} 个文件被你挪到了任务文件夹里的新位置；点「立即校准」跟随新路径。
    </div>` : ''}
    ${!routineMode && S.copyCheck && (S.copyCheck.missing || []).length ? `<div class="hint">${S.copyCheck.missing.length} 个登记的文件已经找不到（可能你手动删了），不会重建。</div>` : ''}
    ${!routineMode && S.copyCheck && S.copyCheck.plans && S.copyCheck.plans.length ? `<div class="hint copy-hint">
      <b>三处副本不一致：</b>${S.copyCheck.plans.length} 个文件在下载 / 学院目录 / 任务文件夹里的内容不同。点「立即校准」以最后修改的那份统一，旧版本放进 <span class="mono">_待清理/冲突版本</span>。
      <button class="btn sm" data-act="copy-calibrate">立即校准</button>
    </div>` : ''}
    ${!routineMode && S.copyCheck && S.copyCheck.plans && !S.copyCheck.plans.length && (S.copyCheck.conflicts || []).length ? `<div class="hint">三处副本已一致；另有 ${S.copyCheck.conflicts.length} 个分歧版本已保留在待清理。</div>` : ''}
    ${!routineMode && S.copyCheck && (S.copyCheck.errors || []).length ? `<div class="hint">副本检查有 ${S.copyCheck.errors.length} 个失败，可先关闭正在打开的文件再点「检查三处副本」重试。</div>` : ''}
    ${fileRefs.length ? `<table class="grid"><thead><tr><th>文件</th><th>来源 / 学院</th><th>版本</th><th>归档</th><th></th></tr></thead><tbody>
      ${shownRefs.map(f => `<tr>
        <td>${esc(f.original_name)}${(!routineMode && !inTaskFolder(f)) ? ' <span class="badge gray">任务外，不归档</span>' : ''}${routineMode && f.routine_run_id ? ' <span class="badge ok">工具产出</span>' : ''}${f.memo_file_id ? ' <span class="badge ok">备忘同步</span>' : ''}<div class="mono small" title="${esc(f.file_path)}">${esc(f.file_path)}</div>${f.source_path && f.source_path !== f.file_path ? `<div class="mono small" title="${esc(f.source_path)}">原件：${esc(f.source_path)}</div>` : ''}</td>
        <td>${esc(dictLabel('file_source', f.source))}${f.college ? ' · ' + esc(f.college) : ''}${f.routine_period_label ? `<div class="muted small">${esc(f.routine_period_label)}</div>` : ''}</td>
        <td><select class="mini" data-change="file-version" data-id="${esc(f.id)}">
          ${(S.meta.dicts.file_version || []).map(o => `<option value="${o.code}" ${o.code === f.version_tag ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}
        </select></td>
        <td><input type="checkbox" data-change="file-archive" data-id="${esc(f.id)}" ${(inTaskFolder(f) || routineMode) && f.selected_for_archive ? 'checked' : ''} ${(inTaskFolder(f) || routineMode) ? '' : 'disabled title="不在当前任务文件夹，不参与最终归档"'}></td>
        <td><button class="btn sm danger" data-act="file-del" data-id="${esc(f.id)}">×</button></td>
      </tr>`).join('')}</tbody></table>
      ${pager}`
      : `<div class="empty">${routineMode ? '还没有登记文件。运行前先把这次的材料登记进来。' : '没有登记文件。纯事务型任务直接点「最终归档预览」。'}</div>`}
    ${duplicateRefs.length ? `<div class="hint">另有 ${duplicateRefs.length} 条同内容副本（不同路径），只显示主档；归档时一起清理。</div>` : ''}
    ${receiptRefs.length ? `<div class="hint">另有 ${receiptRefs.length} 条经费报账票据，在「经费报账」卡里单独管理。</div>` : ''}
    ${!routineMode && ap ? archiveConfirmCard(ap) : ''}
    ${archived ? `<div class="hint">已归档：${d.archive_path ? `<span class="mono">${esc(d.archive_path)}</span>` : '无过程文件（仅记入任务总账）'}（${esc(d.archived_at || '')}）。</div>` : ''}
  </div>`
}

/**
 * 经费报账：只登记票据/报账材料，不触发学院矩阵。
 * 票据统一收进 <任务文件夹>/票据/；支持文件、文件夹、zip/rar 等任意格式。
 */
function expenseCard(d) {
  const receipts = (d.file_refs || []).filter(f => f.folder_role === 'receipt')
  const phase = (d.phases || []).find(p => p.code === 'reimburse' || p.name === '经费报账')
  if (!phase && !receipts.length) return ''
  const folder = d.folder_path ? `${d.folder_path}/票据` : ''
  const stateCls = phase && phase.state === 'done' ? 'done' : (phase && phase.state === 'doing' ? 'doing' : 'need')
  const kindLabel = k => ({ dir: '文件夹', zip: 'ZIP', rar: 'RAR', file: '文件' }[String(k || 'file')] || String(k || '文件'))
  return `<div class="card">
    <h2>经费报账 ${phase ? `<span class="st ${stateCls}">${esc(dictLabel('phase_state', phase.state))}</span>` : '<span class="badge gray">环节已删除</span>'}
      <button class="btn sm primary" data-act="receipt-add">登记票据 / 文件夹</button>
      ${folder ? `<button class="btn sm" data-act="open-file" data-path="${esc(folder)}">打开票据文件夹</button>` : ''}</h2>
    <div class="hint">票据统一放 <span class="mono">${esc(folder || '任务文件夹/票据')}</span>，登记时复制一份过去，原件不动。文件夹、压缩包、图片、PDF 都行。</div>
    ${phase ? `<div class="row-actions"><button class="btn xs ${stateCls}" data-act="phase-cycle" data-id="${esc(phase.id)}" data-state="${esc(phase.state)}">${esc(dictLabel('phase_state', phase.state))} · 点击切换</button></div>` : ''}
    ${receipts.length ? `<div class="receipt-list">
      ${receipts.map(f => `<div class="receipt-row">
        <div class="receipt-main">
          <div class="receipt-title">${esc(f.original_name)} <span class="badge gray">${esc(kindLabel(f.file_kind))}</span></div>
          <div class="mono small receipt-path" title="${esc(f.file_path)}">${esc(f.file_path)}</div>
        </div>
        <div class="receipt-size small">${f.size_bytes ? Math.max(1, Math.round(f.size_bytes / 1024)) + ' KB' : '—'}</div>
        <div class="receipt-actions"><button class="btn sm" data-act="open-file" data-path="${esc(f.file_path)}" data-reveal="${f.file_kind === 'dir' ? '0' : '1'}">打开</button>
          <button class="btn sm danger" data-act="file-del" data-id="${esc(f.id)}">×</button></div>
      </div>`).join('')}</div>`
      : '<div class="empty">还没有票据。点「登记票据 / 文件夹」选择发票、报账材料文件夹或压缩包。</div>'}
  </div>`
}

/**
 * 归档后「读线索」的摘要视图。
 * 归档任务仍保留 phases / colleges / deliveries / news_posts 数据，
 * 这里按“学院—环节—新媒体—文件—时间线”的顺序重新排一遍，
 * 让人先看到当时做成了什么，再决定要不要翻琐碎的时间事件。
 */
function archiveClueHtml(t, ar) {
  const phases = t.phases || []
  const deliveries = t.deliveries || []
  const checks = t.checks || []
  const allColleges = t.colleges || []
  const chosen = allColleges.filter(c => Number(c.selected) !== 0)
  const unselected = allColleges.filter(c => Number(c.selected) === 0)
  const news = t.news_posts || []
  const files = (t.file_refs || []).filter(f => !f.duplicate_of)
  const evs = (t.events || []).slice(0, 20)
  const ch = t.chain || { nodes: [], edges: [] }

  const pName = (p) => String(p.name || p.code || '')
  const pCode = (p) => String(p.code || '').toLowerCase()
  const isNotify = p => pCode(p) === 'notify' || /通知/.test(pName(p))
  const isElectronic = p => pCode(p) === 'collect_e' || pCode(p) === 'collect' || /电子表|电子版|电子汇总/.test(pName(p))
  const isPaper = p => pCode(p) === 'collect_p' || pCode(p) === 'collect' || /纸质表|纸质版|纸质汇总/.test(pName(p))
  const isNews = p => pCode(p) === 'news' || /通讯|新闻|推文|新媒体|宣传/.test(pName(p))
  const isSummary = p => /汇总|统计|合计/.test(pName(p))
  const hasNotify = phases.some(isNotify)
  const hasE = phases.some(isElectronic) || (phases.some(isSummary) && !phases.some(p => /电子|纸质/.test(pName(p))))
  const hasP = phases.some(isPaper) || (phases.some(isSummary) && !phases.some(p => /电子|纸质/.test(pName(p))))
  const hasNews = phases.some(isNews) || news.length > 0

  const eDone = chosen.filter(c => c.electronic_status === 'done' || c.electronic_status === 'submitted').length
  const pDone = chosen.filter(c => c.paper_status === 'done').length
  const nDone = chosen.filter(c => c.notify_status === 'done').length
  const missingE = hasE ? chosen.filter(c => !(c.electronic_status === 'done' || c.electronic_status === 'submitted')) : []
  const missingP = hasP ? chosen.filter(c => c.paper_status !== 'done') : []
  const missingN = hasNotify ? chosen.filter(c => c.notify_status !== 'done') : []

  const stBadge = (v, doneText, todoText, enabled = true) => {
    if (!enabled) return '<span class="badge gray">未设</span>'
    return v === 'done' || v === 'submitted'
      ? `<span class="badge ok">${esc(doneText)}</span>`
      : `<span class="badge warn">${esc(todoText)}</span>`
  }
  const phaseBadge = p => {
    const cls = p.state === 'done' ? 'ok' : (p.state === 'doing' ? 'doing' : 'need')
    return `<span class="st ${cls}">${esc(dictLabel('phase_state', p.state) || p.state || '待办')}</span>`
  }
  const fmtTime = v => String(v || '').slice(0, 19).replace('T', ' ')
  const httpUrl = u => /^https?:\/\//i.test(String(u || '').trim()) ? String(u).trim() : ''
  const sizeText = n => n ? (n >= 1024 * 1024 ? (n / 1024 / 1024).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB') : '—'
  const shortNames = (arr, max = 6) => arr.slice(0, max).map(c => c.college).join('、') + (arr.length > max ? ` 等 ${arr.length} 院` : '')
  const newsWithUrl = news.filter(p => httpUrl(p.webplus_url)).length
  const donePhases = phases.filter(p => p.state === 'done').length

  const kpi = (value, label, sub = '', tone = 'ok') =>
    `<div class="clue-kpi ${tone}"><i class="clue-dot ${tone}"></i><b>${esc(String(value))}</b><span>${esc(label)}</span>${sub ? `<em>${esc(sub)}</em>` : ''}</div>`
  const okTone = done => done ? 'ok' : 'warn'
  const kpis = [
    kpi(chosen.length, '参与学院', unselected.length ? `另有 ${unselected.length} 院未参与` : '', chosen.length ? 'ok' : 'muted'),
    kpi(phases.length ? `${donePhases}/${phases.length}` : '—', '环节完成', phases.length ? (donePhases === phases.length ? '全部完成' : `${phases.length - donePhases} 项未完成`) : '未设环节',
      phases.length ? okTone(donePhases === phases.length) : 'muted'),
    kpi(hasE ? `${eDone}/${chosen.length}` : '未设', '电子表', hasE ? (missingE.length ? `${missingE.length} 院未交` : '全部已交') : '',
      hasE ? okTone(!missingE.length) : 'muted'),
    kpi(hasP ? `${pDone}/${chosen.length}` : '未设', '纸质表', hasP ? (missingP.length ? `${missingP.length} 院未交` : '全部已交') : '',
      hasP ? okTone(!missingP.length) : 'muted'),
    kpi(hasNotify ? `${nDone}/${chosen.length}` : '未设', '通知', hasNotify ? (missingN.length ? `${missingN.length} 院未通知` : '全部已通知') : '',
      hasNotify ? okTone(!missingN.length) : 'muted'),
    kpi(hasNews ? news.length : '未设', '新媒体登记', hasNews ? `${newsWithUrl} 个发布链接` : '',
      hasNews ? okTone(newsWithUrl > 0) : 'muted')
  ].join('')

  const collegeRows = chosen.map(c => {
    const last = c.electronic_synced_at || c.paper_marked_at || ''
    return `<tr>
      <td>${esc(c.college)}</td>
      ${hasE ? `<td>${stBadge(c.electronic_status, '已交', '未交', true)}</td>` : ''}
      ${hasP ? `<td>${stBadge(c.paper_status, '已交', '未交', true)}</td>` : ''}
      ${hasNotify ? `<td>${stBadge(c.notify_status, '已通知', '未通知', true)}</td>` : ''}
      <td class="small mono">${last ? esc(fmtTime(last).slice(5, 16)) : '—'}</td>
    </tr>`
  }).join('')

  const phaseRows = phases.map((p, i) => {
    const bits = []
    const gaps = []
    if (isNotify(p) && hasNotify) {
      bits.push(`通知 ${nDone}/${chosen.length}`)
      if (missingN.length) gaps.push(`未通知：${shortNames(missingN, 4)}`)
    }
    if (isElectronic(p) || (isSummary(p) && hasE)) {
      bits.push(`电子表 ${eDone}/${chosen.length}`)
      if (missingE.length) gaps.push(`电子表未交：${shortNames(missingE, 4)}`)
    }
    if (isPaper(p) || (isSummary(p) && hasP)) {
      bits.push(`纸质表 ${pDone}/${chosen.length}`)
      if (missingP.length) gaps.push(`纸质表未交：${shortNames(missingP, 4)}`)
    }
    if (isNews(p) || (hasNews && pCode(p) === 'news')) {
      bits.push(`登记 ${news.length} 篇`)
      if (news.length) bits.push(`链接 ${newsWithUrl} 个`)
    }
    const dvs = deliveries.filter(x => x.phase_id === p.id)
    if (dvs.length) {
      const cleared = dvs.filter(x => x.state === 'cleared').length
      bits.push(`报送 ${cleared}/${dvs.length} 已核销`)
      if (cleared < dvs.length) gaps.push(`${dvs.length - cleared} 个报送口未核销`)
    }
    const cks = checks.filter(x => x.phase_id === p.id)
    if (cks.length) {
      const done = cks.filter(x => x.state === 'done').length
      bits.push(`检查 ${done}/${cks.length} 通过`)
      if (done < cks.length) gaps.push(`${cks.length - done} 项检查未过`)
    }
    if (!bits.length) bits.push(p.state === 'done' ? '环节已标记完成' : '环节未完成')
    if (p.state !== 'done') gaps.push('环节未标记完成')
    return `<tr>
      <td><b>${i + 1}. ${esc(pName(p))}</b><div class="mono small">${esc(p.code || '')}</div></td>
      <td>${phaseBadge(p)}</td>
      <td>${bits.map(x => esc(x)).join(' · ')}${gaps.length ? `<div class="clue-gap">缺口：${esc(gaps.join('；'))}</div>` : '<div class="clue-ok">这一项齐了</div>'}</td>
      <td class="small">${esc(p.owner || '未填')}<br><span class="hint">${esc(p.due_at ? fmtTime(p.due_at).slice(5, 16) : '无截止')}</span></td>
    </tr>`
  }).join('')

  const collegeGapBits = []
  if (hasE && missingE.length) collegeGapBits.push(`电子表未交：${shortNames(missingE)}`)
  if (hasP && missingP.length) collegeGapBits.push(`纸质表未交：${shortNames(missingP)}`)
  if (hasNotify && missingN.length) collegeGapBits.push(`未通知：${shortNames(missingN)}`)
  if (!collegeGapBits.length && chosen.length) collegeGapBits.push('学院维度没有缺口')

  const newsRows = news.map(p => {
    const url = httpUrl(p.webplus_url)
    const registered = p.registry_at || (() => { try { return jparse(p.registry_json || '{}', {}).registered } catch { return false } })()
    return `<tr>
      <td>${esc(NEWS_KIND_LABEL[p.form_type] || p.form_type || '通讯')}</td>
      <td>${esc(p.title || '（未填标题）')}</td>
      <td><span class="badge ${p.status === 'archived' || p.status === 'published' ? 'ok' : 'gray'}">${esc(NEWS_STATUS_LABEL[p.status] || p.status || '草稿')}</span></td>
      <td>${url ? `<a href="${esc(url)}" target="_blank" rel="noopener" class="clue-url">${esc(url)}</a>` : '<span class="hint">未回填链接</span>'}</td>
      <td class="small">${registered ? '已登记' : '未登记'}${p.archive_docx_path ? ' · 备案稿已生成' : ''}</td>
    </tr>`
  }).join('')

  const FILE_VERSION_SHORT = { draft: '过程稿', final: '最终版', superseded: '被替代' }
  const fileRows = files.slice(0, 30).map(f => {
    const vt = String(f.version_tag || 'draft')
    const vcls = vt === 'final' ? 'version final' : (vt === 'superseded' ? 'version superseded' : 'version')
    return `<tr>
    <td>${esc(f.original_name || '')}</td>
    <td><span class="badge ${vcls}">${esc(FILE_VERSION_SHORT[vt] || dictLabel('file_version', vt) || vt || '过程稿')}</span></td>
    <td class="small">${sizeText(Number(f.size_bytes || 0))}</td>
    <td class="mono small">${esc(f.file_path || '')}</td>
  </tr>`
  }).join('')

  return `
    <div class="clue-summary">
      <div class="hint clue-head">归档时间 ${esc(fmtTime(t.archived_at || (ar && ar.archived_at) || ''))}
        <span class="badge ok">已归档</span>
        <span class="badge gray">${esc(dictLabel('task_status', t.status) || t.status || '')}</span>
        ${ar && ar.archive_path ? `<span>｜归档目录 <span class="mono">${esc(ar.archive_path)}</span></span>` : ''}</div>
      <div class="clue-kpis">${kpis}</div>

      <div class="clue-section">
        <h3>学院参与与缴纳 <span class="badge gray">${chosen.length} 个参与</span></h3>
        ${chosen.length ? `<table class="grid clue-table">
          <thead><tr><th>学院</th>${hasE ? '<th>电子表</th>' : ''}${hasP ? '<th>纸质表</th>' : ''}${hasNotify ? '<th>通知</th>' : ''}<th>最近标记</th></tr></thead>
          <tbody>${collegeRows}</tbody></table>
          ${!hasE && !hasP && !hasNotify ? '<div class="hint">学院矩阵没有绑定电子表、纸质表或通知环节。</div>' : ''}
          <div class="${collegeGapBits.length && collegeGapBits[0] !== '学院维度没有缺口' ? 'clue-gap' : 'clue-ok'}">${esc(collegeGapBits.join('；'))}</div>
          ${unselected.length ? `<div class="hint">未参与：${esc(unselected.map(c => c.college).join('、'))}</div>` : ''}`
          : '<div class="hint">这个任务没有登记学院矩阵。</div>'}
      </div>

      <div class="clue-section">
        <h3>环节完成情况 <span class="badge gray">${donePhases}/${phases.length} 完成</span></h3>
        ${phases.length ? `<table class="grid clue-table">
          <thead><tr><th>环节</th><th>状态</th><th>完成情况 / 缺口</th><th>负责人 / 截止</th></tr></thead>
          <tbody>${phaseRows}</tbody></table>` : '<div class="hint">这个任务没有登记环节。</div>'}
      </div>

      <div class="clue-section">
        <h3>新媒体与发布链接 <span class="badge gray">${news.length} 篇</span></h3>
        ${news.length ? `<table class="grid clue-table">
          <thead><tr><th>类型</th><th>标题</th><th>状态</th><th>回填网址</th><th>登记 / 备案</th></tr></thead>
          <tbody>${newsRows}</tbody></table>` : '<div class="hint">没有新媒体、通讯稿或官网通知登记。</div>'}
      </div>

      <div class="clue-section">
        <h3>过程文件 <span class="badge gray">${files.length} 个</span></h3>
        ${files.length ? `<table class="grid clue-table clue-files">
          <thead><tr><th>文件</th><th>版本</th><th>大小</th><th>归档路径</th></tr></thead>
          <tbody>${fileRows}</tbody></table>${files.length > 30 ? `<div class="hint">只显示前 30 个，完整清单见归档目录。</div>` : ''}`
          : '<div class="hint">没有登记过程文件。</div>'}
      </div>

      ${ch.nodes.length > 1 ? `<div class="clue-section"><h3>延伸任务</h3>${ch.nodes.map(n => `<div class="chain-node" style="margin-left:${(n.depth || 0) * 18}px">${n.depth ? '└─ ' : ''}${esc(n.task.title)} <span class="badge gray">${esc(dictLabel('task_status', n.task.status) || n.task.status)}</span></div>`).join('')}</div>` : ''}

      <details class="clue-details">
        <summary>最近经过 · ${evs.length} 条时间操作线索（点击展开）</summary>
        ${evs.length ? `<ul class="clue-events">${evs.map(ev => `<li>${esc(fmtTime(ev.at))}
          · ${esc(eventActionLabel(ev.action))} ${ev.field ? '· ' + esc(eventFieldLabel(ev.field)) : ''}
          ${ev.new_value ? '→ ' + esc(eventValueText(ev.field, ev.new_value).slice(0, 160)) : ''}</li>`).join('')}</ul>`
          : '<div class="hint">没有事件记录。</div>'}
      </details>
    </div>`
}

function archiveView() {
  const items = S.archives || []
  const lg = S.ledger
  const st = (lg && lg.stats) || { entries: items.length, with_files: 0, without_files: 0, files: 0 }
  const pending = (S.tasks || []).filter(t => t.status === 'done' && !t.archived_at && !isRoutineTask(t))
  const q = String(S.archiveQuery || '').trim()
  const ql = q.toLowerCase()
  const hit = o => !q || [o.title, o.task_id, o.archive_path, o.folder_path, o.archived_at]
    .some(x => String(x || '').toLowerCase().includes(ql))
  const shownArchives = items.filter(hit)
  const ledgerEntries = (lg && lg.entries) || []
  const shownLedger = q ? ledgerEntries.filter(hit) : ledgerEntries
  const archivePageSize = Math.max(1, Number(S.archiveLimit || 10))
  const archivePages = Math.max(1, Math.ceil(shownArchives.length / archivePageSize))
  const archivePage = Math.min(Math.max(1, Number(S.archivePage || 1)), archivePages)
  const limitedArchives = shownArchives.slice((archivePage - 1) * archivePageSize, archivePage * archivePageSize)
  return `<div class="card"><h2>最终归档库
      <span><button class="btn sm" data-act="reload-archives">刷新</button>
      <button class="btn sm" data-act="rebuild-ledger">重建任务总账</button></span></h2>
    <div class="hint">归档目录：<span class="mono">QQ_files/研究生处/任务归档/</span>。<b>过程文件可选</b>；
      任务文件夹里的文件会整体移进归档；每个任务在「任务总账」里留一条记录（背景 + 经过 + 文件位置）。例程任务不在这里，长期留在「长期任务」。</div>
    ${lg ? `<div class="hint">任务总账：<span class="mono">${esc(lg.path)}</span>
      ${lg.exists ? `<span class="badge ok">已生成</span>` : '<span class="badge gray">尚未生成（首次归档时自动写）</span>'}
      ${lg.generated_at ? `<span class="badge gray">更新 ${esc(String(lg.generated_at).slice(0, 19).replace('T', ' '))}</span>` : ''}
      <button class="btn sm" data-act="copy-ledger-path">复制总账路径</button></div>
      <div class="cal-toolbar">
        <span class="badge">归档记录 ${st.entries}</span>
        <span class="badge ok">有过程文件 ${st.with_files}</span>
        <span class="badge gray">无过程文件 ${st.without_files}</span>
        <span class="badge gray">过程文件 ${st.files} 个</span>
      </div>` : ''}
    <div class="cal-toolbar archive-searchbar">
      <input class="dq" data-change="archive-query" value="${esc(q)}" placeholder="按任务标题 / 任务编号 / 年份 / 目录搜索，回车查询">
      <button class="btn sm primary" data-act="archive-search">查询</button>
      ${q ? `<button class="btn sm" data-act="archive-search-clear">清除</button><span class="badge">匹配归档 ${shownArchives.length} 条 / 总账 ${shownLedger.length} 条</span>` : ''}
    </div>
    ${S.archives === null ? '<div class="empty">点「刷新」加载归档记录</div>'
      : (items.length ? `<table class="grid"><thead><tr><th>任务</th><th>归档目录 / 过程文件</th><th>线索</th><th>归档时间</th><th>操作</th></tr></thead><tbody>
        ${limitedArchives.map(a => `<tr><td><div class="archive-task"><i class="clue-dot ok"></i><b>${esc(a.title || a.task_id)}</b></div>
          <div class="mono small">${esc(a.task_id)}</div></td>
          <td class="mono small">${a.archive_path ? esc(a.archive_path) : '<span class="badge gray">无过程文件 · 仅总账</span>'}
            <div><span class="badge ${a.file_count ? 'ok' : 'gray'}">${a.file_count || 0} 个文件</span></div></td>
          <td>${a.chain_length || 1} 节点</td><td class="mono">${esc(String(a.archived_at).slice(0, 19).replace('T', ' '))}</td>
          <td><div class="row-actions">
            <button class="btn sm" data-act="open-file" data-path="${esc(a.archive_path || '')}" data-reveal="0" ${a.archive_path ? '' : 'disabled title="无过程文件，只有总账"'}>归档目录</button>
            <button class="btn sm" data-act="archive-clue" data-id="${esc(a.task_id)}" data-arid="${esc(a.id)}">读线索</button>
            ${a.task_id && a.status !== 'cancelled' ? `<button class="btn sm" data-act="archive-restore" data-id="${esc(a.task_id)}" data-title="${esc(a.title || '')}">恢复编辑</button>` : ''}
          </div></td></tr>`).join('')}
        </tbody></table>
        ${shownArchives.length > archivePageSize
          ? `<div class="row-actions">
              <button class="btn sm" data-act="archive-page" data-page="${archivePage - 1}" ${archivePage <= 1 ? 'disabled' : ''}>上一页</button>
              <span class="hint">第 ${archivePage} / ${archivePages} 页 · 每页 ${archivePageSize} 条</span>
              <button class="btn sm" data-act="archive-page" data-page="${archivePage + 1}" ${archivePage >= archivePages ? 'disabled' : ''}>下一页</button>
              <select class="mini" data-change="archive-page-size">
                <option value="5" ${archivePageSize === 5 ? 'selected' : ''}>每页 5</option>
                <option value="10" ${archivePageSize === 10 ? 'selected' : ''}>每页 10</option>
                <option value="20" ${archivePageSize === 20 ? 'selected' : ''}>每页 20</option>
              </select>
            </div>`
          : ''}
        ${q && !shownArchives.length ? '<div class="empty">没有匹配的归档记录；可清空搜索看全部，或到「任务工作台」查看尚未归档的任务。</div>' : ''}`
      : '<div class="empty">还没有归档记录</div>')}
    ${pending.length ? `<div class="hint">已结项但还没归档 ${pending.length} 条：${pending.map(t => esc(t.title)).join('、')}
      <span class="badge warn">这些还没进任务总账</span></div>` : ''}
    ${lg && lg.text ? `<details class="ledger-view"><summary>查看任务总账内容（Markdown 原文）</summary>
      <pre class="ledger-pre">${esc(lg.text.length > 20000 ? lg.text.slice(0, 20000) + '\n\n…（已截断，完整内容见文件）' : lg.text)}</pre></details>` : ''}
  </div>
  ${shownLedger.length ? `<div class="card"><h2>总账记录 <span class="badge gray">${shownLedger.length}${q ? ` / ${ledgerEntries.length}` : ''}</span></h2>
    ${q ? `<div class="hint">当前只显示匹配「${esc(q)}」的任务记录。</div>` : ''}
    ${shownLedger.map(e => `<div class="ledger-entry">
      <div class="le-t">${esc(e.title)} <span class="badge gray">${esc(dictLabel('task_kind', e.task_kind) || e.task_kind)}</span>
        <span class="badge ${e.file_count ? 'ok' : 'gray'}">${e.file_count} 个过程文件</span></div>
      <div class="hint">${esc(String(e.archived_at || '').slice(0, 19).replace('T', ' '))}
        ｜结项 ${esc(String(e.closed_at || '—').slice(0, 19).replace('T', ' '))}
        ｜截止 ${esc(e.due_at || e.due_text || '未填')}
        ｜${e.archive_path ? '归档 ' + esc(e.archive_path) : '无过程文件，仅总账'}</div>
      ${e.files && e.files.length ? `<div class="hint">文件：${e.files.map(f => esc(f.name)).join('、')}</div>` : ''}
      <div class="row-actions">
        <button class="btn sm" data-act="open-file" data-path="${esc(e.archive_path || '')}" data-reveal="0" ${e.archive_path ? '' : 'disabled title="无过程文件，只有总账"'}>归档目录</button>
        <button class="btn sm" data-act="archive-clue" data-id="${esc(e.task_id)}">读线索</button>
        ${e.task_id ? `<button class="btn sm" data-act="archive-restore" data-id="${esc(e.task_id)}" data-title="${esc(e.title || '')}">恢复编辑</button>` : ''}
      </div>
    </div>`).join('')}
  </div>` : (q ? '<div class="card"><div class="empty">总账里没有匹配的任务记录。</div></div>' : '')}`
}

// ---------------------------------------------------------------------------
// M2b 工具台：工作台只做「注册表卡片 + 入口」，工具 UI 归 tools/<id>/ui.html
// ---------------------------------------------------------------------------

function toolUrl(t) { return `/tools/${encodeURIComponent(t.id)}/${t.ui || 'ui.html'}` }
function absUrl(u) {
  if (typeof location !== 'undefined' && location.origin) return location.origin + u
  const m = S.meta || {}
  return `http://${m.host || '127.0.0.1'}:${m.port || 6920}${u}`
}
async function copyText(s) {
  const text = String(s || '')
  try {
    // 预览面板 iframe 里 clipboard API 常被权限策略拒绝，失败即走降级
    if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text); return true
    }
  } catch { /* fall through */ }
  try {
    const ta = document.createElement('textarea')
    ta.value = text; ta.style.position = 'fixed'; ta.style.left = '-9999px'
    document.body.appendChild(ta); ta.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(ta)
    return ok
  } catch { return false }
}
function toolCardHtml(t) {
  const u = toolUrl(t)
  const bad = (t.issues || []).length || !t.enabled
  return `<div class="tool-card ${bad ? 'off' : ''}">
    <div class="tc-head"><b>${esc(t.name)}</b>
      <span class="badge ${bad ? 'err' : 'ok'}">${bad ? '停用' : 'v' + esc(t.version || '')}</span></div>
    <div class="tc-desc" title="${esc(t.description || '')}">${esc(t.description || '')}</div>
    <div class="tc-actions">
      <button class="btn sm primary" data-act="tool-open" data-id="${esc(t.id)}">打开工具</button>
      <a class="btn sm" href="${esc(u)}" target="_blank" rel="noopener">新标签</a>
      <button class="btn sm" data-act="copy-url" data-url="${esc(absUrl(u))}">复制地址</button>
    </div>
    ${bad ? `<div class="tc-foot">${esc((t.issues || []).join('；'))}</div>` : ''}
  </div>`
}
function openToolModal(id, runId) {
  const t = (S.tools || []).find(x => x.id === id)
  if (!t) { toast('工具不在注册表中', 'err'); return }
  if ((t.issues || []).length || !t.enabled) { toast('工具已停用或 manifest 有问题', 'err'); return }
  const u = toolUrl(t) + (runId ? '?run_id=' + encodeURIComponent(runId) : '')
  const full = absUrl(u)
  const html = `<div class="tool-frame-wrap">
    <div class="tf-bar">
      <span class="mono small">${esc(full)}</span>
      <button class="btn sm" data-mact="copy" data-url="${esc(full)}">复制地址</button>
      <a class="btn sm" href="${esc(u)}" target="_blank" rel="noopener">新标签打开</a>
    </div>
    <iframe class="tool-frame" src="${esc(u)}" title="${esc(t.name)}"></iframe>
    <div class="foot">工具页独立维护于 ${esc(t.manifest_path || '')} 所在目录；关闭弹窗不影响工具页本身。</div>
  </div>`
  openCustomModal(t.name, html, {
    copy: async el => {
      const ok = await copyText(el.dataset.url || full)
      toast(ok ? '工具地址已复制' : '复制失败，请手动选中上方地址', ok ? 'ok' : 'err')
    }
  })
}
function toolsView() {
  const tools = S.tools || []
  const runs = S.toolRuns || []
  const shownRuns = runs.slice(0, S.toolRunLimit)
  const taskTitle = id => (S.tasks.find(t => t.id === id) || {}).title || id || '—'
  // 失败就写“失败”，预览就写“预览”；不要“failed · 预览”叠成一个很宽的徽标。
  const runBadge = r => {
    if (r.state === 'failed') return '<span class="badge err">失败</span>'
    if (r.state === 'success') return r.dry_run
      ? '<span class="badge gray">预览</span>'
      : '<span class="badge ok">成功</span>'
    return `<span class="badge gray">${esc(r.state || '—')}</span>`
  }
  const runsMore = runs.length > S.toolRunLimit
    ? `<button class="btn sm" data-act="tool-runs-more">显示全部 ${runs.length} 条</button>`
    : (S.toolRunLimit > 5 && runs.length ? `<button class="btn sm" data-act="tool-runs-more">收起</button>` : '')
  return `<div class="card"><h2>工具台
      <button class="btn sm" data-act="tools-reload">刷新注册表</button></h2>
    <div class="hint">每个工具是独立页面；这里只做入口和运行记录。</div>
    ${tools.length ? `<div class="tool-grid">${tools.map(toolCardHtml).join('')}</div>`
      : '<div class="empty">点「刷新注册表」加载工具（扫描 tools/*/manifest.json）</div>'}
  </div>
  <div class="card"><h2>外部链接 <button class="btn sm" data-act="probe-links">重新探测</button></h2>
    <div class="hint">打不开就把地址复制到浏览器里。</div>
    <div class="link-grid">${S.links.map(l => `<div class="link-card">
      <a href="${esc(l.url)}" target="_blank" rel="noopener">${esc(l.name)} →</a>
      <div class="u">${esc(l.url)}</div>
      <div class="lc-actions">
        <button class="btn sm" data-act="copy-url" data-url="${esc(l.url)}">复制地址</button>
        <span class="badge ${l.online ? 'ok' : 'err'}">${l.online ? '在线 ' + l.status : '离线'}</span></div>
      ${l.note ? `<div class="hint" style="margin-top:8px">${esc(l.note)}</div>` : ''}
    </div>`).join('')}</div>
    <div class="foot">收集器 6910 离线时，到 6900 脚本面板启动；手动同步页是 6900/sync。</div>
  </div>
  <div class="card"><h2>运行记录
    <button class="btn sm" data-act="tool-runs-reload">刷新</button>${runsMore}</h2>
    <div class="hint">默认显示最近 5 条；「在工具页重试」会载入原参数，仍然先预览再运行。</div>
    ${shownRuns.length ? `<table class="grid"><thead><tr><th>时间</th><th>工具</th><th>状态</th><th>归属任务</th><th>产出</th><th>错误 / 日志</th><th></th></tr></thead><tbody>
      ${shownRuns.map(r => `<tr>
        <td class="mono small nowrap">${esc(String(r.started_at || '').slice(0, 19).replace('T', ' '))}</td>
        <td>${esc(r.tool_id)}</td>
        <td>${runBadge(r)}</td>
        <td class="small">${esc(taskTitle(r.task_id))}</td>
        <td>${esc((jparse(r.output_files_json, []) || []).length)}</td>
        <td class="small mono">${esc(r.error || r.log_path || '—')}</td>
        <td class="row-actions"><button class="btn sm" data-act="tool-retry" data-id="${esc(r.id)}">在工具页重试</button>
          <button class="btn sm danger" data-act="tool-run-del" data-id="${esc(r.id)}">×</button></td>
      </tr>`).join('')}</tbody></table>`
      : '<div class="empty">还没有运行记录</div>'}
  </div>`
}
const D_TYPES = { student: '学生', teacher: '教师', joint: '联合培养', account: '账号' }
const D_BASE = { biz_key: '学号 / 唯一键', display_name: '姓名 / 名称', college: '学院', status: '状态' }
// 状态一列在不同类型下含义不同：学生是「在读/休学」，教师是「在职/离职/退休」
const STATUS_DICT = { student: 'student_status', joint: 'student_status', teacher: 'teacher_status', account: '' }

/** 字段代码 → 中文名（当前实体的字段表里找不到就退回基础列映射，跨类型下钻也不会露出代码） */
function fieldLabel(code) {
  const f = ((S.d.entities || {}).fields || []).find(x => x.code === code)
  return D_BASE[code] || (f && f.label) || code
}
function fieldDictKind(code, et) {
  const f = ((S.d.entities || {}).fields || []).find(x => x.code === code)
  return (f && f.enum_dict) || (code === 'status' ? (STATUS_DICT[et || S.d.entityType] || '') : '')
}
/** 收集筛选树里的字段代码（下钻时把条件字段也带进名单表，否则看不出这些人为什么命中） */
function walkFilterFields(node, acc = []) {
  if (!node || typeof node !== 'object') return acc
  if (Array.isArray(node)) { node.forEach(n => walkFilterFields(n, acc)); return acc }
  if (node.all || node.any) { (node.all || node.any).forEach(n => walkFilterFields(n, acc)); return acc }
  if (node.field) acc.push(String(node.field))
  return acc
}
/** 下钻用的名单 spec：条件 + 默认列 + 条件字段列（去重，最多 8 列，避免表格横到看不清） */
function drillSpec(entityType, filters, matchState) {
  const cols = ['biz_key', 'display_name', 'college', 'grade', 'status']
  for (const c of walkFilterFields(filters)) if (!cols.includes(c)) cols.push(c)
  const spec = { kind: 'filter', entity_type: entityType, columns: cols.slice(0, 8), all: 1 }
  if (filters) spec.filters = filters
  if (matchState) spec.match_state = matchState
  return spec
}
async function runDrill(entityType, filters, matchState, label) {
  const spec = drillSpec(entityType, filters, matchState)
  const r = await api('/api/query/run', { method: 'POST', body: { spec } })
  const prev = (S.d.viewResult && !S.d.viewResult.__drill) ? S.d.viewResult : (S.d.viewResult || {}).__back || null
  S.d.viewResult = { ...r, view: { id: '', name: label, kind: 'filter' },
    __drill: { label }, __back: prev }
  render()
  const el = document.querySelectorAll('#main .card')[1]
  if (el && el.scrollIntoView) el.scrollIntoView({ block: 'start', behavior: 'smooth' })
}

/**
 * 总览自建卡片：选对象 → 逐层加条件（字段 → 该字段**现有的值**多选）→ 保存。
 * 一层＝一个 AND 条件，所以「学费=未缴 & 年级=2026 & 学院=电气」这样三层也能直接点出来。
 */
function openCardBuilder() {
  if (!S.cardDraft) S.cardDraft = { label: '', hint: '', entity_type: S.d.entityType || 'student', conds: [{ field: '', values: [] }], fields: {}, vals: {} }
  const st = S.cardDraft
  const VAL_LIMIT = 60

  const loadFields = async () => {
    if (st.fields[st.entity_type]) return
    const r = await api(`/api/field-defs?entity_type=${encodeURIComponent(st.entity_type)}`).catch(() => ({ items: [] }))
    st.fields[st.entity_type] = [{ code: 'status', label: '状态' }, { code: 'college', label: '学院' }]
      .concat((r.items || []).filter(f => Number(f.filterable) && f.code !== 'status' && f.code !== 'college')
        .map(f => ({ code: f.code, label: f.label + (Number(f.has_data) === 0 ? '（无数据）' : '') })))
  }
  const loadVals = async (i) => {
    const c = st.conds[i]
    if (!c || !c.field) return
    const key = st.entity_type + '|' + c.field
    if (!st.vals[key]) {
      const r = await api(`/api/field-values?entity_type=${encodeURIComponent(st.entity_type)}&field=${encodeURIComponent(c.field)}`).catch(() => ({ items: [] }))
      st.vals[key] = r.items || []
    }
    c.list = st.vals[key]
  }

  const html = () => {
    const fl = st.fields[st.entity_type] || []
    const rows = st.conds.map((c, i) => {
      const opts = [{ code: '', label: '（选择条件字段）' }].concat(fl)
      const list = (c.list || []).slice(0, VAL_LIMIT)
      return `<div class="sc-cond">
        <div class="sc-row">
          <select data-cond="${i}">${opts.map(o =>
            `<option value="${esc(o.code)}" ${o.code === c.field ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}</select>
          <button class="btn xs" data-mact="sc-del" data-id="${i}" title="去掉这一层">✕</button>
        </div>
        ${c.field ? (list.length
          ? `<div class="sc-vals">${list.map(v => `<label class="cb"><input type="checkbox" data-cond="${i}" data-val="${esc(v.value)}"
              ${c.values.includes(v.value) ? 'checked' : ''}> ${esc(v.label)} <span class="u">${v.count}</span></label>`).join('')}
              ${(c.list || []).length > VAL_LIMIT ? `<span class="u">…还有 ${(c.list || []).length - VAL_LIMIT} 个值，用搜索更快</span>` : ''}</div>`
          : `<div class="u">这个字段目前没有可选值（源表没数据）</div>`)
          : '<div class="u">先选字段，下面会自动列出这个字段现有的值</div>'}
      </div>`
    }).join('')
    return `<div class="hint">一层条件＝一个「且」。示例：<span class="mono">学费 = 未缴纳</span> → <span class="mono">年级 = 2026</span> → <span class="mono">学院 = 示例D学院</span>，三层下来就是那张精确卡。</div>
      <div class="field"><label>卡片名称（留空自动起名）</label><input id="sc-label" value="${esc(st.label)}" placeholder="例如 2026 · 电气 · 学费未缴"></div>
      <div class="field"><label>统计对象</label><select id="sc-et">${Object.entries(D_TYPES).map(([k, n]) =>
        `<option value="${k}" ${k === st.entity_type ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select></div>
      <div class="field"><label>条件（全部满足）</label>${rows}</div>
      <button class="btn sm" data-mact="sc-add">＋ 再加一层条件</button>
      <div class="field" style="margin-top:10px"><label>卡片说明（可选，显示在数字下面）</label>
        <input id="sc-hint" value="${esc(st.hint)}" placeholder="例如 按财务处 11 月名单口径"></div>
      <div class="sc-actions"><button class="btn primary" data-mact="sc-save">保存这张卡</button>
        <span class="u">保存后立刻出现在上面的总览里，可随时删。</span></div>`
  }

  const paint = () => {
    openCustomModal('新建总览统计卡', html(), {
      'sc-add': () => { st.conds.push({ field: '', values: [] }); paint() },
      'sc-del': (el, id) => { st.conds.splice(Number(id) || 0, 1); if (!st.conds.length) st.conds.push({ field: '', values: [] }); paint() },
      'sc-save': async () => {
        const conds = st.conds.filter(c => c.field && c.values.length)
        if (!conds.length) { toast('至少选一个条件并挑一个值', 'err'); return }
        const filters = { all: conds.map(c => ({
          field: c.field, op: c.values.length > 1 ? 'in' : 'eq',
          value: c.values.length > 1 ? c.values : c.values[0]
        })) }
        const label = String(st.label || '').trim()
          || conds.map(c => `${fieldLabel(c.field)} ${c.values.join('/')}`).join(' · ')
        const r = await api('/api/stat-cards', { method: 'POST', apply: true,
          body: { label, entity_type: st.entity_type, filters, hint: st.hint } })
        closeModal()
        S.cardDraft = null
        toast(`已新增卡片「${label}」= ${r.card.value}`, 'ok')
        await loadData()
      }
    })
    const root = $('#modal-fields')
    root.onchange = async e => {
      const t = e.target
      if (t.id === 'sc-label') { st.label = t.value; return }
      if (t.id === 'sc-hint') { st.hint = t.value; return }
      if (t.id === 'sc-et') {
        st.entity_type = t.value
        st.conds = [{ field: '', values: [] }]
        await loadFields(); paint(); return
      }
      const i = Number(t.dataset.cond)
      if (t.tagName === 'SELECT' && t.dataset.cond !== undefined) {
        st.conds[i] = { field: t.value, values: [] }
        await loadVals(i); paint(); return
      }
      if (t.dataset.val !== undefined) {
        const v = t.dataset.val
        const c = st.conds[i]
        if (t.checked) { if (!c.values.includes(v)) c.values.push(v) } else c.values = c.values.filter(x => x !== v)
      }
    }
  }
  paint()
  loadFields().then(paint)
}


/** 账号页：账号与密码同屏（本地库明文，D15 当前不脱敏；导出/上云前须先启用脱敏） */
function renderCredentials(items) {
  const list = items || []
  const rows = list.map(c => `<tr>
      <td><b>${esc(c.system_name)}</b>${c.note ? `<div class="u">${esc(c.note)}</div>` : ''}</td>
      <td class="mono small">${esc(c.username || '—')}</td>
      <td class="mono small pw">${esc(c.secret || '—')}</td>
      <td class="small">${c.url ? `<a href="${esc(c.url)}" title="${esc(c.url)}">${esc(String(c.url).replace(/^https?:\/\//, '').slice(0, 34))}</a>` : '—'}</td>
    </tr>`).join('')
  return `<div class="hint">账号与密码同屏显示（本地库明文，<b>不要截图外发</b>）。共 ${list.length} 条。</div>
    <div class="table-scroll"><table class="grid"><thead><tr><th>系统 / 平台</th><th>账号</th><th>密码</th><th>网址</th></tr></thead><tbody>
    ${rows || '<tr><td colspan="4" class="empty">无凭证</td></tr>'}</tbody></table></div>`
}

function dataView() {
  const d = S.d, ov = d.overview || {}, en = d.entities || { items: [], fields: [], total: 0 }
  const fields = en.fields || []
  const labelOf = c => D_BASE[c] || (fields.find(f => f.code === c) || {}).label || c
  const dictOf = c => (fields.find(f => f.code === c) || {}).enum_dict || ''
  const statusDict = STATUS_DICT[d.entityType] || ''
  // 数据缺口：字段有定义但全库无值 → 筛了/分组也是 0 条，明确告诉他为什么，别让他以为点错了
  const gapsHtml = (gaps) => (gaps && gaps.length)
    ? `<div class="gaps">⚠ 这些字段目前<b>一条数据都没有</b>，所以筛选或分组结果必然是 0 条（不是你没点对）：${
        gaps.map(g => `<span class="badge warn">${esc(g.label)}（${esc(g.field)}）</span>`).join(' ')}
      <span class="u">→ 需要先在源表补上这一列，重新导入后才有数</span></div>`
    : ''
  // 枚举显示中文；证件号等本地字段不打码（D15：本地明文，上云/外发前才启用脱敏）
  const cellOf = (e, c) => {
    if (c === 'status') {
      if (!e.status) return '<span class="u">—</span>'
      return esc(statusDict ? dictLabel(statusDict, e.status) : e.status)
    }
    if (D_BASE[c]) return esc(e[c] || '') || '<span class="u">—</span>'
    const v = (e.data || {})[c]
    if (v === undefined || v === null || v === '') return '<span class="u">—</span>'
    const dk = dictOf(c)
    const txt = dk ? dictLabel(dk, v) : String(v)
    return esc(txt.length > 32 ? txt.slice(0, 32) + '…' : txt)
  }
  const typeTabs = Object.entries(D_TYPES).map(([k, n]) =>
    `<button class="dt ${d.entityType === k ? 'active' : ''}" data-act="data-type" data-id="${k}">${esc(n)} <span class="badge gray">${esc((ov.by_type || {})[k] || 0)}</span></button>`).join('')

  // 总览卡片：内置来自 config/stats-cards.json，自建来自 stat_cards 表。
  // 一张卡只放一个精确数值（多维表属于下面的「一键查询与统计」），点卡片直接看名单。
  const cards = d.cards || []
  const cardHtml = cards.map(c => {
    const drill = c.drill && c.drill.entity_type
    const tone = c.tone === 'ok' ? ' ok' : (c.tone === 'warn' ? ' warn' : (c.tone === 'err' ? ' err' : ''))
    const hint = String(c.hint || '').replace('{field_defs}', ov.field_defs || 0)
    return `<div class="stat-card${tone}${drill ? ' clickable' : ''}"${drill ? ` data-act="card-drill" data-id="${esc(c.key)}" title="点一下看这些人"` : ''}>
      <div class="sv">${esc(c.value)}</div>
      <div class="sl">${esc(c.label)}${c.custom
        ? ` <button class="card-x" data-act="card-del" data-id="${esc(c.id || c.key)}" title="删除这张卡">×</button>` : ''}</div>
      <div class="sh">${esc(hint)}</div>
    </div>`
  }).join('')

  // 实体表分页
  const total = Number(en.total || 0)
  const ps = Number(d.pageSize) || 20
  const pages = ps ? Math.max(Math.ceil(total / ps), 1) : 1
  const page = Math.min(Math.max(Number(d.page) || 1, 1), pages)
  const pager = `<div class="pager">
      <span>共 <b>${total}</b> 条 · 第 ${page}/${pages} 页</span>
      <span class="pg-size">每页 ${[10, 20, 50, 100].map(n =>
        `<button class="btn xs ${ps === n ? 'primary' : ''}" data-act="data-page-size" data-id="${n}">${n}</button>`).join('')}
        <button class="btn xs ${d.pageSize === 0 ? 'primary' : ''}" data-act="data-page-size" data-id="0">全部</button></span>
      <span><button class="btn xs" data-act="data-page" data-id="${page - 1}" ${page <= 1 ? 'disabled' : ''}>上一页</button>
        <button class="btn xs" data-act="data-page" data-id="${page + 1}" ${page >= pages ? 'disabled' : ''}>下一页</button></span>
    </div>`

  const qs = d.qs || []
  const chips = qs.length
    ? `<div class="qchips">${qs.map((s, i) =>
      `<span class="qchip">${esc(s)}<button data-act="data-q-del" data-id="${i}" title="去掉这个词">×</button></span>`).join('')}
      <button class="btn xs" data-act="data-q-clear">全部清空</button></div>` : ''

  return `
  <div class="card"><h2>主数据总览 <span class="badge gray">${esc(ov.field_defs || 0)} 个字段定义</span>
      <button class="btn sm primary" data-act="card-new">＋ 新建总览统计</button>
      <button class="btn sm" data-act="data-reload">刷新</button>
      <button class="btn sm" data-act="stats-help">怎么加统计？</button></h2>
    <div class="hint">一张卡＝一个精确数值，点卡片可看对应的名单。「按什么分组、再按状态拆列」这类多维表在下面的
      <b>一键查询与统计</b> 里，两边不重复。</div>
    <div class="stat-grid">${cardHtml || '<div class="empty">未读到卡片配置</div>'}</div>
    <div class="foot">内置卡片在 <span class="mono">workbench/config/stats-cards.json</span>；你自己建的卡在
      <span class="mono">stat_cards</span> 表，可随时删。</div>
  </div>

  <div class="card"><h2>一键查询与统计
      <button class="btn sm primary" data-act="view-new">＋ 新建统计</button></h2>
    <div class="hint">这一栏看的是<b>分布</b>：分组计数可以按状态拆列，表里每个数字都能点开看名单（谁在学 / 谁休学）。
      「明细」按钮直接给名单。想固定显示一个数，用上面总览的「＋ 新建总览统计」。</div>
    <div class="view-btns">${(d.views || []).map(v =>
      `<button class="btn sm ${d.viewResult && d.viewResult.view && d.viewResult.view.id === v.id ? 'primary' : ''}" data-act="view-run" data-id="${esc(v.id)}">${esc(v.name)} <span class="badge gray">${v.kind === 'pivot' ? '统计' : '明细'}</span></button>`).join('')}
      ${(d.views || []).length ? '' : '<span class="empty">还没有统计；点右上角「＋ 新建统计」</span>'}</div>
    ${d.viewResult ? (() => {
      const r = d.viewResult
      const gapNote = gapsHtml(r.gaps)
      const backBtn = r.__drill
        ? `<button class="btn sm" data-act="view-back">← 返回统计</button>
           <span class="badge gray">名单：${esc(r.__drill.label)}</span>` : ''
      const cell = (n, attrs, cls) => {
        if (!n) return `<td class="zero">0</td>`
        return `<td class="cell-link ${cls || ''}" ${attrs} title="点开看名单">${esc(n)}</td>`
      }
      if (r.kind === 'pivot' && r.split_items) {
        const items = r.split_items
        const rows = r.rows || []
        const gTotals = items.map(i => rows.reduce((n, x) => n + (x.cells[i.code] || 0), 0))
        // 分组值也走字典：grade_band 存的是 26，字典里显示「26级」
        const gDict = dictOf(r.group_by)
        const gText = v => {
          if (v === '（未填）') return v
          const t = gDict ? dictLabel(gDict, v) : v
          return r.group_by === 'grade_band' && /^\d{1,3}$/.test(String(t)) ? `${t}级` : t
        }
        return `${gapNote}${backBtn}
        <div class="hint">按「${esc(labelOf(r.group_by))}」分组，再按「${esc(labelOf(r.split_by))}」拆开，合计 ${esc(r.total)} 条
          · <b>点任意数字看名单</b></div>
        <table class="grid stat-pivot"><thead><tr><th>${esc(labelOf(r.group_by))}</th>
          ${items.map(i => `<th>${esc(i.label)}</th>`).join('')}<th>合计</th></tr></thead><tbody>
        ${rows.map(x => `<tr><td>${esc(gText(x.label))}</td>
          ${items.map(i => cell(x.cells[i.code] || 0,
            `data-act="pivot-cell" data-g="${esc(r.group_by)}" data-gv="${esc(x.label)}" data-s="${esc(r.split_by)}" data-sv="${esc(i.code)}"`)).join('')}
          <td><b>${esc(x.total)}</b></td></tr>`).join('') || `<tr><td colspan="${items.length + 2}" class="empty">无数据</td></tr>`}
        </tbody><tfoot><tr><td><b>合计</b></td>
          ${gTotals.map((n, k) => `<td>${cell(n, `data-act="pivot-cell" data-g="${esc(r.group_by)}" data-gv="" data-s="${esc(r.split_by)}" data-sv="${esc(items[k].code)}"`, 'tot')}`).join('')}
          <td><b>${esc(r.total)}</b></td></tr></tfoot></table>`
      }
      if (r.kind === 'pivot') {
        const rows = r.rows || []
        return `${gapNote}${backBtn}<div class="hint">按「${esc(labelOf(r.group_by))}」分组，合计 ${esc(r.total)} 条 · <b>点数字看名单</b></div>
        <table class="grid stat-pivot"><thead><tr><th>${esc(labelOf(r.group_by))}</th><th>数量</th></tr></thead><tbody>
        ${rows.map(x => `<tr><td>${esc(dictOf(r.group_by) ? dictLabel(dictOf(r.group_by), x.label) : x.label)}</td>
          ${cell(x.value, `data-act="pivot-cell" data-g="${esc(r.group_by)}" data-gv="${esc(x.label)}"`)}</tr>`).join('')
          || '<tr><td colspan="2" class="empty">无数据</td></tr>'}</tbody></table>`
      }
      const cols = r.columns || []
      const rps = Number(r.page_size) || 10
      const rpages = Number(r.pages) || 1
      const pagerBar = r.__drill
        ? `<div class="hint">共 <b>${esc(r.total)}</b> 条${r.total > (r.rows || []).length ? `，这里显示前 ${(r.rows || []).length} 条` : ''}</div>`
        : `<div class="pager"><span class="pg-size">每页 ${[10, 20, 50, 100].map(n =>
            `<button class="btn xs ${rps === n && !r.all ? 'primary' : ''}" data-act="view-page-size" data-id="${n}">${n}</button>`).join('')}
            <button class="btn xs ${r.all ? 'primary' : ''}" data-act="view-page-size" data-id="0">全部</button></span>
            <span><button class="btn xs" data-act="view-page" data-id="${r.page - 1}" ${r.page <= 1 ? 'disabled' : ''}>上一页</button>
              <button class="btn xs" data-act="view-page" data-id="${r.page + 1}" ${r.page >= rpages ? 'disabled' : ''}>下一页</button></span></div>`
      return `${gapNote}${backBtn}${pagerBar}
        <table class="grid"><thead><tr>${cols.map(c => `<th>${esc(labelOf(c))}</th>`).join('')}</tr></thead><tbody>
        ${(r.rows || []).map(x => `<tr>${cols.map(c => `<td>${esc(
          (dictOf(c) ? dictLabel(dictOf(c), x[c]) : x[c]) || '—')}</td>`).join('')}</tr>`).join('') || '<tr><td colspan="' + cols.length + '" class="empty">无匹配记录</td></tr>'}</tbody></table>`
    })() : '<div class="empty">点上面的按钮运行；也可以「＋ 新建统计」</div>'}
  </div>

  <div class="card"><h2>实体表 <span class="badge gray">${esc(D_TYPES[d.entityType] || d.entityType)}</span></h2>
    <div class="data-toolbar">
      <div class="dt-row">${typeTabs}</div>
      <div class="dt-row">
        <input class="dq" id="q1" data-change="data-q" value="${esc(d.q || '')}" placeholder="搜姓名 / 学号 / 学院 / 任意字段（回车）">
        <input class="dq q-in" id="q2" placeholder="在结果中搜索…（回车叠加，可反复）">
        <button class="btn sm" data-act="data-q-add">在结果中搜索</button>
        <button class="btn sm" data-act="data-reload">搜索</button>
        <details class="col-pick"><summary>选择列（${d.cols.length}）</summary>
          <div class="col-list">${['biz_key', 'display_name', 'college', 'status']
            .filter(c => !(d.entityType === 'teacher' && c === 'biz_key'))
            .map(c => `<label class="cb"><input type="checkbox" data-change="data-col" data-id="${esc(c)}" ${d.cols.includes(c) ? 'checked' : ''}> ${esc(labelOf(c))}</label>`).join('')}
            ${fields.filter(f => !D_BASE[f.code]).map(f => `<label class="cb"><input type="checkbox" data-change="data-col" data-id="${esc(f.code)}" ${d.cols.includes(f.code) ? 'checked' : ''}> ${esc(f.label)}</label>`).join('')}</div>
        </details>
      </div>
      ${chips}
    </div>
    <div class="hint">「在结果中搜索」是层层收窄：先搜 26，再搜 车辆，再搜某个人。</div>
    ${d.entityType === 'account' ? renderCredentials(d.credentials) : `
    ${gapsHtml(en.gaps)}
    ${pager}
    <div class="table-scroll"><table class="grid"><thead><tr>${d.cols.map(c => `<th>${esc(labelOf(c))}</th>`).join('')}<th></th></tr></thead><tbody>
      ${(en.items || []).map(e => `<tr>${d.cols.map(c => `<td>${cellOf(e, c)}</td>`).join('')}
        <td><button class="btn sm" data-act="entity-detail" data-id="${esc(e.id)}">详情</button></td></tr>`).join('')
        || `<tr><td colspan="${d.cols.length + 1}" class="empty">没有数据</td></tr>`}
    </tbody></table></div>`}
  </div>

  <div class="card"><h2>数据维护 <span class="badge gray">可选</span></h2>
    <div class="hint">平时不用管。镜像＝把工作台数据导成一张 Excel（<span class="mono">workbench/mirror/实体总表.xlsx</span>，学生/教师/联合培养/账号各一个 sheet），
      你改完 Excel 可以让工作台按差异回写。源表（<span class="mono">inbox/</span>）始终只读。</div>
    <div class="row-actions">
      <button class="btn sm primary" data-act="mirror-generate" title="用工作台当前数据重新生成 Excel，覆盖手工修改">重生成镜像（按库重建）</button>
      <button class="btn sm" data-act="mirror-check">核查镜像</button>
      ${d.mirror && d.mirror.exists && d.mirror.mirror_path ? `
        <button class="btn sm" data-act="open-file" data-path="${esc(d.mirror.mirror_path)}">打开镜像 Excel</button>
        <button class="btn sm" data-act="open-file" data-path="${esc(d.mirror.mirror_path)}" data-reveal="1">打开所在文件夹</button>` : ''}
      <button class="btn sm" data-act="import-preview">扫描 inbox 源表</button>
    </div>
    ${d.preview ? `<div class="pv-sum">${Object.entries({ 源表: d.preview.summary.files, 规则: d.preview.summary.rules,
      记录: d.preview.summary.records, 唯一匹配: d.preview.summary.unique, 待匹配: d.preview.summary.pending,
      冲突: d.preview.summary.conflicts, 跳过: d.preview.summary.skipped }).map(([k, v]) =>
        `<span><b>${esc(k)}</b> ${esc(v)}</span>`).join('')}</div>` : ''}
    ${d.mirror ? `<div class="foot">镜像：${d.mirror.changed ? '<span class="badge warn">被手工改动</span>' : (d.mirror.exists ? '<span class="badge ok">一致</span>' : '<span class="badge gray">未生成</span>')} ${esc(d.mirror.note || '')}
      ${d.mirror.by_type ? '｜' + Object.entries(d.mirror.by_type).map(([k, v]) => `${esc(D_TYPES[k] || k)} ${esc(v.rows)} 行`).join(' · ') : ''}</div>` : ''}
    <details class="src-det"><summary>导入批次（${esc((d.batches || []).length)}）与回滚</summary>
      <div class="hint">每个批次就是「一次导入」，可整批回滚（只在当初导入错了才用）。不确定的东西先去「核对」页。</div>
      ${(d.batches || []).map(b => `<div class="qi"><div class="qi-t">${esc(b.file_name)} <span class="badge ${b.state === 'applied' ? 'ok' : 'gray'}">${esc(b.state)}</span></div>
        <div class="qi-m">${esc(b.row_count)} 行 · ${esc(b.created_at || '')}</div></div>`).join('') || '<div class="empty">无批次</div>'}
      <div class="row-actions"><button class="btn sm" data-act="import-apply">确认应用上一次预览</button>
        <button class="btn sm" data-act="import-rollback">回滚最后一个批次</button></div>
    </details>
    <div class="foot">需要人工裁决的都在 <button class="btn xs" data-act="goto-check">核对清单 →</button></div>
  </div>`
}
function conflictsView() {
  const c = S.conflicts
  if (!c) return '<div class="card"><div class="empty">正在载入核对清单…</div></div>'
  const g = k => (c.groups || []).find(x => x.key === k) || { total: 0, shown: 0, items: [] }
  const idG = g('identity'), dG = g('dup'), fG = g('field'), cG = g('candidate'), mG = g('mirror')
  return `<div class="card">
    <h2>核对清单 <span class="badge ${c.total ? 'warn' : 'ok'}">${esc(c.total)} 项待人工裁决</span>
      <button class="btn sm" data-act="conflicts-reload">重新核对</button></h2>
    <div class="hint">所有「没法自动判断」的东西都集中在这一个页面：<b>谁是谁</b>（待匹配 / 同名两人）、<b>哪个值对</b>（字段冲突）、
      <b>零散联系方式挂给谁</b>（候选）、<b>你改过的 Excel 要不要回写</b>（镜像）。一项都不会被自动合并或覆盖。</div>
    <div class="stat-grid">
      <div class="stat-card"><div class="k">身份待匹配</div><div class="v">${esc(idG.total)}</div><div class="s">没有学号 / 没有唯一匹配</div></div>
      <div class="stat-card"><div class="k">疑似两个人</div><div class="v">${esc(dG.total)}</div><div class="s">同名，身份信息打架</div></div>
      <div class="stat-card"><div class="k">字段冲突</div><div class="v">${esc(fG.total)}</div><div class="s">同一字段多来源不一致</div></div>
      <div class="stat-card"><div class="k">联系方式候选</div><div class="v">${esc(cG.total)}</div><div class="s">待指定挂给谁</div></div>
      <div class="stat-card"><div class="k">镜像差异</div><div class="v">${esc(mG.total)}</div><div class="s">${mG.changed ? '你改过镜像表' : '镜像与库一致'}</div></div>
    </div>
    <div class="foot">生成于 ${esc(c.generated_at || '')}</div>
  </div>

  <div class="two-col"><div class="card">
    <h2>身份待匹配 <span class="badge gray">${esc(idG.total)}</span></h2>
    <div class="hint">${esc(idG.action || '')}</div>
    ${(idG.items || []).map(e => `<div class="qi"><div class="qi-t">${esc(e.name)} <span class="badge gray">${esc(D_TYPES[e.type] || e.type)}</span></div>
      <div class="qi-m">${esc(e.biz_key || '无唯一键')} ｜ ${esc(e.college || '—')} ｜ ${esc(e.reason || '')}</div>
      <div class="qi-m">来源：${esc(e.source_file || '—')}</div>
      <button class="btn sm" data-act="match-resolve" data-id="${esc(e.id)}">指定学号 →</button></div>`).join('') || '<div class="empty">没有待匹配身份</div>'}
  </div><div class="card">
    <h2>疑似两个人 <span class="badge ${dG.total ? 'warn' : 'ok'}">${esc(dG.total)}</span></h2>
    <div class="hint">${esc(dG.action || '')}</div>
    ${(dG.items || []).map(x => `<div class="qi"><div class="qi-t">${esc(x.name)} <span class="badge gray">${esc(D_TYPES[x.type] || x.type)}</span>
        ${x.same_name_count > 1 ? `<span class="badge warn">库里已有 ${esc(x.same_name_count)} 个同名</span>` : ''}</div>
      <div class="qi-m">${esc(x.college || '—')} ｜ ${esc(x.hint)}</div>
      <div class="qi-m">打架的字段：${x.fields.map(f => `${esc(f.field)}（${esc(f.values.join(' ⇄ '))}）`).join('、')}</div>
      <div class="row-actions"><button class="btn sm primary" data-act="dup-split" data-id="${esc(x.entity_id)}">拆成两人 →</button>
        <button class="btn sm" data-act="dup-ignore" data-id="${esc(x.entity_id)}">其实是一个人，忽略</button></div></div>`).join('') || '<div class="empty">没有同名/身份打架的记录</div>'}
  </div></div>

  <div class="card">
    <h2>字段冲突 <span class="badge gray">${esc(fG.total)}</span></h2>
    <div class="hint">${esc(fG.action || '')}</div>
    <div class="table-scroll"><table class="grid"><thead><tr><th>姓名</th><th>唯一键</th><th>字段</th><th>现值</th><th>其他来源值</th><th></th></tr></thead><tbody>
      ${(fG.items || []).map((x, i) => `<tr><td>${esc(x.name)}</td><td class="mono small">${esc(x.biz_key)}</td>
        <td>${esc(x.field)}</td><td>${esc(String(x.current || '—').slice(0, 24))}</td>
        <td class="small">${esc(String(x.values || '').replace(/,/g, ' ⇄ ').slice(0, 60))}</td>
        <td class="nowrap"><button class="btn xs primary" data-act="field-decide" data-id="${i}">裁决</button>
          <button class="btn xs" data-act="field-ignore" data-id="${i}">忽略</button></td></tr>`).join('')
        || '<tr><td colspan="6" class="empty">没有字段冲突</td></tr>'}
    </tbody></table></div>
    <div class="foot">只展示前 ${esc(fG.shown)} 组（共 ${esc(fG.total)} 组）。裁决或忽略后这组会移到下面的「已处理」里，不再反复出现。</div>
  </div>

  <div class="card">
    <h2>联系方式候选 <span class="badge gray">${esc(cG.total)}</span></h2>
    <div class="hint">${esc(cG.action || '')}。确认时要选挂给谁。</div>
    ${(cG.items || []).slice(0, 40).map(cd => `<div class="qi"><div class="qi-t">${esc(cd.candidate_type)} · ${esc(String(cd.value).slice(0, 30))}
        ${cd.suggested_entity_id ? '<span class="badge ok">已有建议对象</span>' : ''}</div>
      <div class="qi-m">${esc(cd.source_ref || cd.source_type || '')}</div>
      <button class="btn sm primary" data-act="cand-assign" data-id="${esc(cd.id)}">分配给人 →</button>
      <button class="btn sm" data-act="candidate-reject" data-id="${esc(cd.id)}">忽略</button></div>`).join('') || '<div class="empty">没有待确认候选</div>'}
  </div>

  <div class="card">
    <h2>镜像差异 <span class="badge ${mG.changed ? 'warn' : 'ok'}">${mG.changed ? esc(mG.total) + ' 处' : '一致'}</span>
      <span class="mirror-actions">
        <button class="btn sm" data-act="mirror-reconcile" ${mG.changed ? '' : 'disabled'}>逐项写入</button>
        <button class="btn sm" data-act="mirror-generate" title="用工作台当前数据重新生成 Excel，覆盖你在镜像里的手工修改">重生成镜像</button>
      </span></h2>
    <div class="hint">镜像＝<span class="mono">workbench/mirror/实体总表.xlsx</span>（学生 / 教师 / 联合培养 / 账号各一个 sheet）。你改了 Excel 之后这里会列出差异：
      「逐项写入」＝勾哪条就以镜像为准写回工作台；「重生成镜像」＝按工作台当前数据重新生成 Excel，覆盖镜像里的手工改动（旧镜像仍留在 history/ 可回溯）。</div>
    ${mG.changed ? `<table class="grid"><thead><tr><th>类型</th><th>姓名 / 唯一键</th><th>字段</th><th>工作台</th><th>镜像</th></tr></thead><tbody>
      ${(mG.items || []).slice(0, 30).map(d => `<tr><td class="small">${esc(D_TYPES[d.type] || d.type || '')}</td>
        <td>${esc(d.name || '')}<div class="u">${esc(d.biz_key || '')}</div></td><td>${esc(d.label || d.field)}</td>
        <td class="small">${esc(String(d.db_value).slice(0, 20))}</td><td class="small">${esc(String(d.mirror_value).slice(0, 20))}</td></tr>`).join('')}
    </tbody></table>` : `<div class="empty">${esc(mG.note || '镜像与工作台一致，无需对齐')}</div>`}
  </div>

  <div class="card">
    <h2>已处理 / 已忽略 <span class="badge ${(c.ignored_count || 0) ? 'ok' : 'gray'}">${esc(c.ignored_count || 0)}</span></h2>
    <div class="hint">「忽略」只是<b>不再提示</b>，不删任何数据；原始来源全在。若以后值变了（比如又导入一个新值），
      签名对不上会自动回到上面重新提醒。点「恢复」就立刻回到清单。</div>
    ${(c.ignored || []).length ? `<div class="row-actions">
      <span class="hint">显示 ${Math.min(S.ignoreLimit, (c.ignored || []).length)} / ${(c.ignored || []).length}</span>
      ${(c.ignored || []).length > S.ignoreLimit ? `<button class="btn sm" data-act="ignore-more">展开全部（${(c.ignored || []).length}）</button>` : (S.ignoreLimit > 10 ? '<button class="btn sm" data-act="ignore-more">收起</button>' : '')}
    </div>` : ''}
    <div class="table-scroll"><table class="grid"><thead><tr><th>类型</th><th>对象</th><th>说明</th><th>处理时间</th><th></th></tr></thead><tbody>
      ${(c.ignored || []).slice(0, S.ignoreLimit).map(r => `<tr><td class="small">${esc(r.kind_label)}</td>
        <td>${esc(r.label || '')}${r.field_code ? `<div class="u mono">${esc(r.field_code)}</div>` : ''}</td>
        <td class="small">${esc(r.note || '—')}</td><td class="small">${esc(String(r.created_at || '').replace('T', ' ').slice(0, 16))}</td>
        <td class="nowrap"><button class="btn xs" data-act="ignore-restore" data-id="${esc(r.id)}">恢复</button>
          <button class="btn xs danger" data-act="ignore-delete" data-id="${esc(r.id)}">彻底删除</button></td></tr>`).join('')
        || '<tr><td colspan="5" class="empty">还没有忽略过任何项</td></tr>'}
    </tbody></table></div>
  </div>`
}

const SOP_KINDS = [
  { value: 'memo', label: '备忘' },
  { value: 'lodging', label: '住宿 / 补贴' },
  { value: 'file', label: '文件 / 照片' },
  { value: 'account', label: '账号 / 报销' },
  { value: 'sop', label: 'SOP / 流程' }
]
const LIB_KINDS = [
  { value: 'notice', label: '通知' },
  { value: 'template', label: '模板' },
  { value: 'other', label: '其他' }
]
function sopKindLabel(kind) {
  return (SOP_KINDS.find(x => x.value === kind) || {}).label || kind || '备忘'
}
function libKindLabel(kind) {
  return (LIB_KINDS.find(x => x.value === kind) || {}).label || kind || '其他'
}
function sopFormFields(c = {}, opts = {}) {
  const fields = [
    { key: 'title', label: '标题', default: c.title || '', placeholder: '如：不同房型住宿费与公寓补贴' },
    { key: 'kind', label: '类型', type: 'select', default: c.kind || 'memo',
      options: SOP_KINDS },
    { key: 'summary', label: '一句话摘要', default: c.summary || '', placeholder: '可选：卡片列表里先看到这句' },
    { key: 'content', label: '内容', type: 'textarea', default: c.content || '',
      placeholder: '可写多行。金额、口径、账号、注意事项都可以放这里。' }
  ]
  if (opts.withFiles !== false) {
    fields.push({ key: 'file_paths', label: '附件（可多选）', type: 'filepaths', default: '',
      tip: '同一个主题的 Excel、Word、PDF 可以放在同一张卡里；每个文件都会复制进备忘库。' })
  }
  fields.push(
    { key: 'tags', label: '标签', default: c.tags || '', placeholder: '逗号分隔，如：住宿,报销' },
    { key: 'pinned', label: '置顶', type: 'checkbox', default: !!c.pinned }
  )
  return fields
}
/** 附件行：一行是文件名 + 编辑/移除；第二行只放能一眼看懂的状态标签。
 *  版本号、副本来源这类信息挪进「编辑附件信息」弹窗，不再占卡片版面。 */
function sopFileHtml(f) {
  const name = f.display_name || '打开副本'
  const isDir = f.file_kind === 'dir'
  const linked = f.link_task_id ? (S.tasks || []).find(t => t.id === f.link_task_id) : null
  const linkLabel = linked ? linked.title : (f.link_task_id ? '已关联任务' : '')
  return `<div class="sop-file-row">
    <div class="sop-file-head">
      <button class="btn sm sop-file-open" data-act="open-file" data-path="${esc(f.stored_path)}" data-reveal="${isDir ? '1' : '0'}" title="${esc(name)}">${esc(name)}</button>
      <span class="sop-file-tools">
        <button class="btn xs" data-act="sop-file-edit" data-id="${esc(f.id)}" title="改名、关联任务、去任务">编辑</button>
        <button class="btn xs danger sop-file-x" data-act="sop-file-del" data-id="${esc(f.id)}" title="从卡片上移除（备忘库副本保留）">×</button>
      </span>
    </div>
    ${(f.category || linkLabel || f.stale || f.note) ? `<div class="sop-file-meta">
      ${f.category ? `<span class="badge gray">${esc(f.category)}</span>` : ''}
      ${linkLabel ? `<span class="badge ok" title="已关联任务：${esc(linkLabel)}">↔ ${esc(clip(linkLabel, 16))}</span>` : ''}
      ${f.stale ? `<span class="badge warn">待同步</span><button class="btn xs primary" data-act="sop-file-sync" data-id="${esc(f.id)}">同步</button>` : ''}
      ${f.note ? `<span class="sop-file-note" title="${esc(f.note)}">${esc(clip(f.note, 24))}</span>` : ''}
    </div>` : ''}
  </div>`
}
function sopContentHtml(c) {
  const raw = String(c.content || '')
  if (!raw) return ''
  const long = raw.length > 140 || raw.split(/\n/).length > 4
  if (!long) return `<div class="sop-content">${esc(raw).replace(/\n/g, '<br>')}</div>`
  const open = !!S.sopExpanded[c.id]
  return `<div class="sop-content ${open ? 'open' : 'clamp'}">${esc(raw).replace(/\n/g, '<br>')}</div>
    <button class="btn xs linkish" data-act="sop-expand" data-id="${esc(c.id)}">${open ? '收起' : '展开全文'}</button>`
}
function sopCardHtml(c) {
  const isDir = c.link_type === 'dir' || (!c.link_type && c.link_path && !/\.[a-z0-9]{2,6}$/i.test(c.link_path))
  const files = c.files || []
  return `<div class="sop-card ${c.pinned ? 'pinned' : ''}">
    <div class="sop-head"><b>${esc(c.title)}</b><span class="badge gray">${esc(sopKindLabel(c.kind))}</span></div>
    ${c.pinned ? '<div class="sop-pin">置顶</div>' : ''}
    ${c.summary ? `<div class="hint">${esc(c.summary)}</div>` : ''}
    ${sopContentHtml(c)}
    ${files.length ? `<div class="sop-link">${files.map(sopFileHtml).join('')}</div>` : ''}
    ${!files.length && c.link_path ? `<div class="sop-link"><button class="btn sm" data-act="open-file" data-path="${esc(c.link_path)}" data-reveal="${isDir ? '1' : '0'}" title="${esc(c.link_path)}">打开原位置</button></div>` : ''}
    ${c.tags ? `<div class="sop-tags">${String(c.tags).split(/[,，、]/).filter(Boolean).map(t => `<span class="badge gray">${esc(t.trim())}</span>`).join('')}</div>` : ''}
    <div class="row-actions">
      <button class="btn sm" data-act="sop-file-add" data-id="${esc(c.id)}">＋ 添加附件</button>
      <button class="btn sm" data-act="sop-edit" data-id="${esc(c.id)}">编辑</button>
      <button class="btn sm danger" data-act="sop-del" data-id="${esc(c.id)}">删除</button>
    </div>
  </div>`
}
function libItemMatches(item, q) {
  if (!q) return true
  const hay = [item.title, item.number, item.year, item.tags, item.summary,
    ...(item.files || []).map(f => f.display_name)].join(' ').toLowerCase()
  return hay.includes(q.toLowerCase())
}
function libItemHtml(item) {
  const files = item.files || []
  const currentFiles = item.current_files || files.filter(f => Number(f.is_current) === 1)
  const cur = item.current_file || currentFiles[0] || files[0]
  const versions = new Set(files.map(f => `v${f.version || 1}`)).size
  const currentRows = (currentFiles.length ? currentFiles : (cur ? [cur] : [])).map(f =>
    `<div class="sop-file-row lib-file-row">
      <div class="sop-file-head">
        <button class="btn xs sop-file-open" data-act="open-file" data-path="${esc(f.stored_path)}" title="${esc(f.display_name || '打开')}">${esc(f.display_name || '打开')}</button>
        <span class="sop-file-ver">v${esc(f.version || 1)}</span>
        <span class="badge gray">${esc(f.file_kind || '')}</span>
      </div>
    </div>`).join('')
  return `<div class="task-item lib-item">
    <div class="ti-t">${esc(item.title)}
      <span class="grow"></span>
      <span class="badge gray">${esc(libKindLabel(item.kind))}</span>
      ${item.year ? `<span class="badge gray">${esc(item.year)}</span>` : ''}
      <button class="btn xs" data-act="lib-edit" data-id="${esc(item.id)}">编辑</button>
      <button class="btn xs" data-act="lib-add-files" data-id="${esc(item.id)}">＋ 添加文件</button>
      <button class="btn xs" data-act="lib-add-version" data-id="${esc(item.id)}">＋ 新版本</button>
      <button class="btn xs danger" data-act="lib-del" data-id="${esc(item.id)}">×</button>
    </div>
    <div class="m">
      ${item.number ? `<span>${esc(item.number)}</span>` : ''}
      <span>${files.length} 个文件 · ${versions} 个版本</span>
      ${currentFiles.length > 1 ? `<span>当前同版 ${currentFiles.length} 个</span>` : cur ? `<span>当前 v${esc(cur.version || 1)}</span>` : '<span>暂无文件</span>'}
    </div>
    ${currentRows ? `<div class="sop-link lib-files">${currentRows}</div>` : ''}
    ${item.tags ? `<div class="sop-tags">${String(item.tags).split(/[,，、]/).filter(Boolean).map(t => `<span class="badge gray">${esc(t.trim())}</span>`).join('')}</div>` : ''}
    ${item.summary ? `<div class="hint">${esc(item.summary)}</div>` : ''}
  </div>`
}
function libraryFilteredItems() {
  const q = String(S.libraryQuery || '').trim()
  let items = (S.library || []).filter(x => S.libraryKind === 'all' || x.kind === S.libraryKind)
  items = items.filter(x => libItemMatches(x, q))
  return items
}
function libraryItemsHtml() {
  const all = libraryFilteredItems()
  const size = 5
  const pages = Math.max(1, Math.ceil(all.length / size))
  const page = Math.min(Math.max(1, Number(S.libraryPage) || 1), pages)
  const items = all.slice((page - 1) * size, page * size)
  if (!items.length) return `<div class="empty">${S.libraryQuery ? '没有匹配的通知 / 模板' : '这一类还没有条目；可以把没有任务归属的文件登记进来'}</div>`
  const pager = all.length > size
    ? `<div class="lib-pager">
        <span>共 ${all.length} 条，第 ${page}/${pages} 页</span>
        <button class="btn xs" data-act="lib-page" data-id="${page - 1}" ${page <= 1 ? 'disabled' : ''}>上一页</button>
        <button class="btn xs" data-act="lib-page" data-id="${page + 1}" ${page >= pages ? 'disabled' : ''}>下一页</button>
      </div>`
    : ''
  return items.map(libItemHtml).join('') + pager
}
function libraryView() {
  const all = S.library || []
  const counts = { notice: all.filter(x => x.kind === 'notice').length, template: all.filter(x => x.kind === 'template').length, other: all.filter(x => x.kind === 'other').length }
  return `<div class="card sop-panel">
    <h2>通知 / 模板库 <span class="badge gray">${all.length}</span>
      <button class="btn sm primary" data-act="lib-new">＋ 登记资料</button></h2>
    <div class="hint">不挂在任务上、但经常要翻的文件放这里。一个条目可以带多个配套文件，也可以按年度「＋ 新版本」。</div>
    <div class="sop-toolbar">
      <div class="seg">
        <button class="btn sm ${S.libraryKind === 'notice' ? 'primary' : ''}" data-act="library-kind" data-id="notice">通知 ${counts.notice}</button>
        <button class="btn sm ${S.libraryKind === 'template' ? 'primary' : ''}" data-act="library-kind" data-id="template">模板 ${counts.template}</button>
        <button class="btn sm ${S.libraryKind === 'other' ? 'primary' : ''}" data-act="library-kind" data-id="other">其他 ${counts.other}</button>
      </div>
      <input id="lib-search" class="dq" value="${esc(S.libraryQuery)}" placeholder="搜索标题 / 文号 / 年份 / 标签 / 文件名">
    </div>
    <div id="lib-list">${libraryItemsHtml()}</div>
  </div>`
}
function sopCardMatches(c, q) {
  if (!q) return true
  const hay = [c.title, c.summary, c.content, c.tags, sopKindLabel(c.kind),
    ...(c.files || []).flatMap(f => [f.display_name, f.category, f.note])].join(' ').toLowerCase()
  return hay.includes(q.toLowerCase())
}
/** 只重渲染卡片区，输入框不失焦（和资料库搜索同一套做法） */
function sopCardsHtml() {
  const q = String(S.sopQuery || '').trim()
  const all = S.sopCards || []
  if (!all.length) return '<div class="empty">还没有备忘卡</div>'
  const hit = all.filter(c => sopCardMatches(c, q))
  if (!hit.length) return `<div class="empty">没有匹配「${esc(q)}」的备忘卡；标题、正文、标签、附件名都能搜</div>`
  return `<div class="sop-grid">${hit.map(sopCardHtml).join('')}</div>`
}
function sopView() {
  const cards = S.sopCards || []
  const q = String(S.sopQuery || '').trim()
  const hitCount = cards.filter(c => sopCardMatches(c, q)).length
  return `${libraryView()}
  <div class="card sop-panel">
    <h2><span class="sop-h2-left">SOP / 备忘卡 <span class="badge gray">${cards.length}</span></span>
      <input id="sop-search" class="dq sop-search" value="${esc(S.sopQuery)}" placeholder="搜索标题 / 正文 / 标签 / 附件名">
      <span class="badge sop-hit ${q && hitCount < cards.length ? 'warn' : 'gray'}" id="sop-hit">${q ? `命中 ${hitCount}/${cards.length}` : `${cards.length} 张`}</span>
      <button class="btn sm primary" data-act="sop-new">＋ 新建备忘卡</button></h2>
    <div class="hint">经常要查的零散信息放这儿，比如住宿费标准、走读名单、报销账号。附件可以改名、关联任务。</div>
    <div id="sop-grid-box">${sopCardsHtml()}</div>
  </div>
  <div class="card">
    <h2>踩坑提醒（风险库） <span class="badge gray">${S.risks.length}</span>
      <button class="btn sm" data-act="risk-new">＋ 记一个坑</button></h2>
    <div class="hint">存下来复用的坑。默认不会自动进新任务，除非条目勾了「自动加入同类环节」；平时在任务里点「从风险库添加」，可以按关键词搜。</div>
    ${S.risks.length ? S.risks.map(r => {
      const checks = jparse(r.prevention_check_json, [])
      const kws = String(r.keywords || '').split(/[,，、\s]+/).filter(Boolean)
      return `<div class="task-item">
      <div class="t">${esc(r.title)} <span class="grow"></span>
        <button class="btn xs" data-act="risk-edit" data-id="${esc(r.id)}">编辑</button>
        <button class="btn xs danger" data-act="risk-del" data-id="${esc(r.id)}">删除</button></div>
      <div class="m"><span>${esc(r.phase_code || '通用')}</span><span>出现 ${r.hit_count} 次</span>
        ${r.auto_add ? '<span class="badge ok">自动加入新任务</span>' : '<span class="badge gray">不自动加入</span>'}</div>
      ${kws.length ? `<div class="sop-tags risk-kw">${kws.map(k => `<span class="badge gray">#${esc(k)}</span>`).join('')}</div>` : ''}
      ${r.symptom ? `<div class="hint">现象：${esc(r.symptom)}</div>` : ''}
      ${r.root_cause ? `<div class="hint">根因：${esc(r.root_cause)}</div>` : ''}
      ${checks.length ? `<div class="hint">防错要点：${checks.map(x => esc(typeof x === 'string' ? x : (x.label || x.name || ''))).filter(Boolean).join('；')}</div>` : ''}
    </div>` }).join('') : '<div class="empty">风险库还是空的；记一个坑，后面有对应环节的任务会自动看到。</div>'}
  </div>`
}
/** W20：运行日志页。只统计三类日志目录，清理一律走 /api/logs/clean。 */
function logsView() {
  const st = S.logStat
  const size = b => (b >= 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.round(b / 1024) + ' KB')
  const keep = Number(S.logKeepDays || 7)
  return `<div class="card">
    <h2>运行日志 <span class="badge gray">${st ? size(st.total) : '未统计'}</span>
      <span><button class="btn sm" data-act="logs-stat">重新统计</button>
      <button class="btn sm danger" data-act="logs-clean" data-id="all">全部清理</button></span></h2>
    <div class="hint">日志只在本机。按保留天数清理；正在写的文件清空内容但继续记。</div>
    <div class="sop-toolbar">
      <label class="inline-label">保留</label>
      <select id="log-keep" class="dq" style="min-width:200px">
        <option value="7" ${keep === 7 ? 'selected' : ''}>最近 7 天</option>
        <option value="30" ${keep === 30 ? 'selected' : ''}>最近 30 天</option>
        <option value="0" ${keep === 0 ? 'selected' : ''}>全部清掉（含今天的）</option>
      </select>
      <span class="hint" style="margin:0">只清运行记录，不动任务和文件。</span>
    </div>
    ${st ? `<div class="log-list">${st.items.map(x => `<div class="log-row">
        <div class="log-main"><b>${esc(x.label)}</b>
          <span class="mono small">${esc(x.dir)}</span></div>
        <div class="log-meta"><span>${x.files} 个文件</span><span>${size(x.bytes)}</span></div>
        <button class="btn xs" data-act="logs-clean" data-id="${esc(x.scope)}">清理</button>
      </div>`).join('')}</div>` : '<div class="empty">点「重新统计」读取各日志目录体积</div>'}
  </div>`
}
// ---------------------------------------------------------------------------
// M1c · 日历（周期筛选 + 平铺月历）
// ---------------------------------------------------------------------------
// M5c：任务一有增删改，日历缓存必须失效（否则切过去还是旧数字）
function staleCalendar() {
  S.calendar = null
  if (S.tab === 'calendar') return loadCalendar()
  return Promise.resolve()
}
function loadCalendar() {
  const q = new URLSearchParams({ range: S.calRange })
  if (S.calRange === 'custom') {
    if (S.calFrom) q.set('from', S.calFrom)
    if (S.calTo) q.set('to', S.calTo)
  }
  return api('/api/calendar?' + q.toString()).then(r => { S.calendar = r; render() })
}
function calMonthKeys(c) {
  const dayKeys = Object.keys(c.days || {}).map(k => k.slice(0, 7)).sort()
  const start = c.from ? c.from.slice(0, 7) : (dayKeys[0] || c.today.slice(0, 7))
  const end = c.to ? c.to.slice(0, 7) : (dayKeys[dayKeys.length - 1] || start)
  const keys = []
  let [y, m] = start.split('-').map(Number)
  for (let i = 0; i < 24; i++) {
    const k = `${y}-${String(m).padStart(2, '0')}`
    keys.push(k)
    if (k >= end) break
    m++; if (m > 12) { m = 1; y++ }
  }
  return keys
}
function calChip(t, today) {
  const d = String(t.due_at || '').slice(0, 10)
  let cls = (t.status === 'done' || t.archive_path || t.archived_at) ? 'done'
    : d < today ? 'overdue' : d === today ? 'today' : 'soon'
  if (t.due_precision === 'approx' || t.due_precision === 'calendar') cls += ' approx'
  const label = isRoutineTask(t) ? '例程 · ' : ''
  return `<button class="cal-chip ${cls}" data-act="select-task" data-id="${esc(t.id)}"
    title="${esc(t.title)}｜${esc(t.due_text || d)}｜${esc(dictLabel('task_status', t.status))}">${esc(label + t.title)}</button>`
}
function calMonth(c, key) {
  const [yy, mm] = key.split('-').map(Number)
  const weekStart = c.week_start ?? 1
  const first = new Date(yy, mm - 1, 1)
  const offset = (first.getDay() + 7 - weekStart) % 7
  const n = new Date(yy, mm, 0).getDate()
  const cells = Array(offset).fill(null)
  for (let d = 1; d <= n; d++) cells.push(`${key}-${String(d).padStart(2, '0')}`)
  while (cells.length % 7) cells.push(null)
  const all = ['日', '一', '二', '三', '四', '五', '六']
  const heads = Array.from({ length: 7 }, (_, i) => `<div class="cal-h">${all[(weekStart + i) % 7]}</div>`).join('')
  const body = cells.map(date => {
    if (!date) return '<div class="cal-cell blank"></div>'
    const list = (c.days || {})[date] || []
    const out = (c.from && date < c.from) || (c.to && date > c.to)
    return `<div class="cal-cell ${c.today === date ? 'is-today' : ''} ${out ? 'out' : ''}">
      <div class="cal-d">${Number(date.slice(8))}</div>
      <div class="cal-chips">${list.slice(0, 3).map(t => calChip(t, c.today)).join('')}
        ${list.length > 3 ? `<span class="cal-more">+${list.length - 3}</span>` : ''}</div>
    </div>`
  }).join('')
  return `<div class="cal-month"><div class="cal-mtitle">${yy} 年 ${mm} 月</div>
    <div class="cal-grid">${heads}${body}</div></div>`
}
function calendarView() {
  const c = S.calendar
  if (!c) return '<div class="card"><div class="empty">点「刷新」加载日历</div></div>'
  const opts = (c.ranges || []).map(r =>
    `<option value="${esc(r.code)}" ${r.code === S.calRange ? 'selected' : ''}>${esc(r.name)}</option>`).join('')
  const allTasks = Object.values(c.days || {}).flat()
  const overdue = allTasks.filter(t => t.status !== 'done' && String(t.due_at).slice(0, 10) < c.today).length
  const todayN = allTasks.filter(t => String(t.due_at).slice(0, 10) === c.today).length
  const legend = (c.legend || []).map(l =>
    `<span class="lg"><i style="background:${esc(l.color)}"></i>${esc(l.name)}</span>`).join('')
  const months = calMonthKeys(c)
  const flat = Object.entries(c.days || {}).sort((a, b) => a[0].localeCompare(b[0]))
  return `<div class="card"><h2>日历 <span><button class="btn sm" data-act="cal-reload">刷新</button>
      <button class="btn sm" data-act="cal-week-export">导出本周速览</button>
      <button class="btn sm" data-act="cal-open-week-folder">打开速览文件夹</button>
      <button class="btn sm" data-act="reparse-due">补解析截止</button></span></h2>
    <div class="cal-toolbar">
      <label>周期 <select class="mini" data-change="cal-range">${opts}</select></label>
      ${S.calRange === 'custom' ? `<label>起 <input type="date" class="mini" data-change="cal-from" value="${esc(S.calFrom)}"></label>
        <label>止 <input type="date" class="mini" data-change="cal-to" value="${esc(S.calTo)}"></label>` : ''}
      <span class="cal-note">${esc(c.from || '不限')} ~ ${esc(c.to || '不限')}</span>
      <span class="badge">本周期 ${c.total} 条</span>
      <span class="badge err">逾期 ${overdue}</span>
      <span class="badge warn">今天 ${todayN}</span>
      <span class="badge gray">未排期 ${c.unscheduled_count ?? (c.unscheduled || []).length}</span>
      ${c.outside_range ? `<span class="badge gray">本周期外 ${c.outside_range}</span>` : ''}
      <span class="badge gray">共 ${c.task_total ?? allTasks.length + (c.unscheduled || []).length} 条任务</span>
    </div>
    ${c.warning ? `<div class="badge warn">${esc(c.warning)}</div>` : ''}
    ${c.total === 0 ? `<div class="hint">本周期内没有带<b>具体截止日期</b>的任务。
       ${((c.unscheduled || []).length) ? `下面「未排期」里有 ${(c.unscheduled || []).length} 条还没解析出截止时间——把截止改成「2026-11-20」或「11月20日」这种具体写法，它就会自动落到日历上。` : ''}
       ${c.outside_range ? `另有 ${c.outside_range} 条截止在本周期之外，切到「全部」可以看到。` : ''}</div>` : ''}
    <div class="cal-legend">${legend}<span class="lg"><i class="dashed"></i>虚线＝模糊日期已推算</span></div>
  </div>
  ${months.map(k => calMonth(c, k)).join('')}
  <div class="card"><h2>本周期按日期速览</h2>
    ${flat.length ? flat.map(([d, list]) => `<div class="cal-flat"><b>${esc(d)}</b>
      ${list.map(t => `<button class="cal-chip ${t.status === 'done' ? 'done' : ''}" data-act="select-task" data-id="${esc(t.id)}">${esc(t.title)}</button>`).join('')}
    </div>`).join('') : '<div class="empty">这个周期内没有带截止日期的任务</div>'}
  </div>
  ${(c.outside_range_items || []).length ? `<div class="card"><h2>本周期外 <span class="badge gray">${c.outside_range}</span></h2>
    <div class="hint">截止时间不在当前周期内，所以不画在月历上；切到「全部」就能看到，或点任务改截止。</div>
    ${c.outside_range_items.map(t => `<button class="cal-chip soon" data-act="select-task" data-id="${esc(t.id)}"
      title="${esc(t.title)}｜${esc(t.due_text || t.due_at)}">${esc(t.title)}<span class="badge">${esc(String(t.due_at).slice(5, 16))}</span></button>`).join(' ')}
  </div>` : ''}
  ${(c.unscheduled || []).length ? `<div class="card"><h2>未排期 <span class="badge gray">${c.unscheduled.length}</span></h2>
    <div class="hint">这些任务没有解析出具体截止时间，不落在月历上：<b>没填截止</b>就补一个；<b>写了但没识别</b>就改成「2026-11-20」「11月20日」「11-20 下午」这类具体写法。改完自动出现在日历上。</div>
    ${c.unscheduled.map(t => `<button class="cal-chip soon" data-act="select-task" data-id="${esc(t.id)}"
      title="${esc(t.title)}｜${esc(t.due_text || '未填截止')}">${esc(t.title)}${t.due_text ? `<span class="badge warn">${esc(t.due_text)}</span>` : ''}</button>`).join(' ')}
  </div>` : ''}`
}

// ---------------------------------------------------------------------------
// M1c · 三大类共用表单（新建任务 / AI 逐条确认同一套字段）
// ---------------------------------------------------------------------------
function kindsSorted() {
  return ((S.meta.task_kinds || {}).kinds || []).slice().sort((a, b) => (a.order || 0) - (b.order || 0))
}
function kindByCode(code) { return kindsSorted().find(k => k.code === code) || kindsSorted()[0] }
function taskFormFields(p, opts = {}) {
  const kinds = kindsSorted()
  const cat = S.meta.phase_catalog || {}
  const phases = cat.phases || []
  const presets = cat.presets || []
  const guessed = p.task_kind || (p.is_routine ? 'routine' : (p.template_code === 'blank' ? 'blank' : ''))
  const defKind = guessed || S.meta.task_kinds.default_code || kinds[0]?.code
  const dk = kindByCode(defKind)
  const presetOf = (p.preset_code && presets.find(x => x.code === p.preset_code)) ? p.preset_code : ''
  const phaseDefault = Array.isArray(p.phase_codes) ? p.phase_codes : (dk.default_phase_codes || [])
  const kws = Array.isArray(p.keywords) ? p.keywords.join(',')
    : (p.keywords_json ? jparse(p.keywords_json, []).join(',') : '')
  const dlText = (p.delivery_targets || []).map(d =>
    `${d.address || ''}${d.address_label ? ' | ' + d.address_label : ''}`).join('\n')
  return [
    { key: 'task_kind', label: '任务类型', type: 'segmented', default: defKind,
      options: kinds.map(k => ({ value: k.code, label: k.name, desc: k.desc })),
      onChange: (val, root) => {
        const k = kindByCode(val)
        if (!k) return
        root.querySelectorAll('[data-cb="phase_codes"]').forEach(cb => {
          cb.checked = (k.default_phase_codes || []).includes(cb.value)
        })
        const rk = root.querySelector('[data-k="routine_kind"]')
        if (rk) rk.value = k.is_routine ? (rk.value || 'daily') : ''
        const cf = root.querySelector('[data-k="create_folder"]')
        if (cf) cf.checked = !!k.create_folder_default
        const ps = root.querySelector('[data-k="preset_code"]')
        if (ps) ps.value = ''
        syncFieldVisibility(root, currentFields)
      } },
    { key: 'title', label: '任务标题', default: p.title || '',
      placeholder: '如：第三届论坛参会回执与学生材料报送' },
    { key: 'due_at', label: '截止时间（可填模糊说法）', default: p.due_text || p.due_at || '',
      placeholder: '一周后 / 11月9日12:00前 / 月底 / 2026-11-20 17:00',
      tip: '模糊说法自动推算，原话保留；识别不出就不猜',
      showIf: v => !kindByCode(v.task_kind)?.is_routine },
    { key: 'owner', label: '负责人', default: p.owner || '' },
    { key: 'phase_codes', label: '环节（加法勾选：需要哪个勾哪个）', type: 'checkbox-group',
      default: phaseDefault,
      options: phases.map(x => ({ value: x.code, label: `${x.name}${x.default_on ? '（常用）' : ''}` })),
      showIf: v => !!kindByCode(v.task_kind)?.show_phases },
    { key: 'routine_kind', label: '例程周期', type: 'select',
      default: p.routine_kind || 'daily',
      options: (S.meta.dicts.routine_kind || []).map(o => ({ value: o.code, label: o.label })),
      tip: '按周默认周一 09:00，按月默认每月 1 日 09:00，创建后可在“改规则”里调整。按学期/学年/自定义暂按手动例程处理，不自动运行；收材料、等人交齐这类任务请选“手动（不自动运行）”。',
      showIf: v => !!kindByCode(v.task_kind)?.show_routine_kind },
    { key: 'delivery_text', label: '报送口（一行一个；可写 地址 | 显示名）', type: 'textarea',
      default: dlText, placeholder: 'example-a@example.com | 示例科室\nexample-b@example.com | 示例联系人',
      tip: '双邮箱通知写两行；每行独立核销，全部核销才能结项',
      showIf: v => {
        const k = kindByCode(v.task_kind)
        return !!k && k.code !== 'blank'
      } },
    { key: 'keywords', label: '文件匹配关键词（逗号分隔）', default: kws,
      placeholder: '如：论坛, 回执, 报名表' },
    { key: 'create_folder', label: '现在就建任务文件夹（一般不用勾）', type: 'checkbox',
      default: p.create_folder === undefined ? !!dk.create_folder_default : !!p.create_folder,
      tip: '默认不建。任务第一次登记过程文件时会自动建，免得到处是空文件夹；想提前建再勾这里' },
    { key: 'note', label: '备注 / 通知原文', type: 'textarea', default: p.note || '' }
  ]
}
function buildTaskPayload(v) {
  const k = kindByCode(v.task_kind)
  const p = {
    title: String(v.title || '').trim(),
    due_at: k.is_routine ? '' : (v.due_at || ''),
    owner: v.owner || '', note: v.note || '',
    task_kind: k.code, is_routine: Number(k.is_routine || 0),
    archive_policy: k.archive_policy || (k.is_routine ? 'none' : 'final'),
    template_code: k.template_code || 'general',
    keywords: String(v.keywords || '').split(/[,，\s]+/).filter(Boolean),
    create_folder: !!v.create_folder
  }
  if (k.show_phases) {
    if (v.preset_code) p.preset_code = v.preset_code
    else p.phase_codes = Array.isArray(v.phase_codes) ? v.phase_codes : (k.default_phase_codes || [])
  } else p.phase_codes = k.default_phase_codes || []
  p.routine_kind = k.show_routine_kind ? (v.routine_kind || 'daily') : ''
  const lines = String(v.delivery_text || '').split(/\n+/).map(s => s.trim()).filter(Boolean)
  if (lines.length) p.delivery_targets = lines.map(line => {
    const [address, label] = line.split('|').map(s => String(s || '').trim())
    return { channel: 'email', address, address_label: label || '' }
  })
  return p
}

// ---------------------------------------------------------------------------
// M1c · AI 待办「暂存 → 逐条确认」弹窗
// ---------------------------------------------------------------------------
async function loadQueue() {
  const r = await api('/api/tasks/stage')
  S.queue = r.items || []
  S.queueCount = S.queue.length
  return S.queue
}
async function openQueueModal() {
  const items = await loadQueue()
  const html = `<div class="queue-head"><b>${items.length} 条待确认</b>
      <span>入队 ≠ 建任务；每条都要在弹窗里确认，且可以改任务类型 / 环节 / 周期 / 截止 / 报送口</span></div>
    <div class="queue-actions">
      <button class="btn sm primary" data-mact="paste">＋ 粘贴一批待办</button>
      <button class="btn sm" data-mact="inbox">读取 inbox 文件</button>
      <button class="btn sm" data-mact="reload">刷新</button>
    </div>
    ${items.length ? `<div class="queue-list">${items.map((it, i) => {
      const p = it.payload || {}
      const due = p.due_text || p.due_at
      const dls = (p.delivery_targets || []).map(d => esc(d.address || '')).join('、')
      return `<div class="queue-item">
        <div class="qi-t">${i + 1}. ${esc(p.title || '')}
          <span class="badge gray">${esc(dictLabel('task_kind', it.suggested_kind))}</span></div>
        <div class="qi-m">${due ? `截止 ${esc(due)}` : '未填截止'} ｜ 来源 ${esc(it.source)} ｜ ${esc(it.source_ref || '无 source_ref')}</div>
        ${dls ? `<div class="qi-m">报送口 ${dls}</div>` : ''}
        <div class="qi-a"><button class="btn sm primary" data-mact="edit" data-id="${esc(it.id)}">逐条确认 / 编辑</button>
          <button class="btn sm danger" data-mact="discard" data-id="${esc(it.id)}">丢弃</button></div>
      </div>` }).join('')}</div>`
      : '<div class="empty">队列是空的。AI 可直接 POST /api/tasks/stage，或把 JSON 放进 workbench/inbox/ 后点「读取 inbox 文件」。</div>'}
    <div class="foot">确认一条才创建一条，确认后自动跳到下一条；重复 source_ref 自动跳过，不会重复建任务。详见 工作台规划/06-AI提交待办SOP.md。</div>`
  openCustomModal(`AI 提交待办 · 待确认 ${items.length} 条`, html, {
    edit: (el, id) => openQueueEdit(id),
    discard: async (el, id) => {
      if (!confirm('丢弃这条待办？（只改状态，记录保留）')) return
      await api('/api/import-queue/' + id, { method: 'DELETE', body: {}, apply: true })
      await refresh({ keepDetail: false })
      await openQueueModal()
      toast('已丢弃', 'ok')
    },
    paste: () => openPasteForm(),
    reload: async () => { await openQueueModal() },
    inbox: async () => {
      const pv = await api('/api/tasks/stage/from-inbox', { method: 'POST', body: {} })
      if (!pv.to_stage || !pv.to_stage.length) {
        toast('inbox 里没有可入队的 .json（或都重复）', 'err'); return
      }
      if (!confirm(`从 ${pv.files.length} 个文件读到 ${pv.to_stage.length} 条待办。\n确认入队？（只入队，不建任务；原文件改名 .imported 留痕）`)) return
      const r = await api('/api/tasks/stage/from-inbox', { method: 'POST', body: {}, apply: true })
      await refresh({ keepDetail: false })
      await openQueueModal()
      toast(`已入队 ${r.staged.length} 条`, 'ok')
    }
  })
}
function openPasteForm() {
  openForm('粘贴一批待办（只入队，不建任务）', [
    { key: 'text', label: '待办内容', type: 'textarea', default: '',
      placeholder: '每行一条：标题 | 截止原话\n也可直接粘贴 JSON 数组',
      tip: '例：报送参会回执 | 11月9日12:00前\n　　汇总各学院名单 | 一周后' },
    { key: 'source', label: '来源', type: 'select', default: 'qq',
      options: (S.meta.dicts.task_source || []).map(o => ({ value: o.code, label: o.label })) }
  ], async v => {
    S.queueEditing = false
    const raw = String(v.text || '').trim()
    if (!raw) { toast('内容为空', 'err'); return }
    let items = []
    if (raw.startsWith('[') || raw.startsWith('{')) {
      try { const j = JSON.parse(raw); items = Array.isArray(j) ? j : (j.items || []) }
      catch (e) { toast('JSON 解析失败：' + e.message, 'err'); return }
    } else {
      items = raw.split(/\n+/).map(s => s.trim()).filter(Boolean).map((line, i) => {
        const [title, due] = line.split('|').map(s => String(s || '').trim())
        return { title, due_text: due || '', source_ref: `paste-${Date.now().toString(36)}-${i}` }
      })
    }
    if (!items.length) { toast('没有可入队的条目', 'err'); return }
    const r = await api('/api/tasks/stage', { method: 'POST', body: { items, source: v.source, actor: 'ai' }, apply: true })
    await refresh({ keepDetail: false })
    await openQueueModal()
    toast(`已入队 ${r.staged.length} 条，跳过 ${r.skipped.length} 条`, 'ok')
  })
  S.queueEditing = true
}
async function openQueueEdit(id) {
  const idx = S.queue.findIndex(x => x.id === id)
  const item = S.queue[idx]
  if (!item) return
  const p = item.payload || {}
  openForm(`确认第 ${idx + 1}/${S.queue.length} 条 · 可改细节`, taskFormFields(p), async v => {
    S.queueEditing = false
    const payload = buildTaskPayload(v)
    if (!payload.title) { toast('标题不能为空', 'err'); return }
    await api('/api/import-queue/' + id + '/confirm', {
      method: 'POST', body: { task_kind: v.task_kind, payload, actor: 'user' }, apply: true
    })
    await refresh({ keepDetail: false })
    await staleCalendar()
    await loadQueue()
    if (S.queue.length) {
      const next = S.queue[Math.min(idx, S.queue.length - 1)]
      await openQueueEdit(next.id)
    } else {
      closeModal()
      toast('全部待办已逐条确认并写入工作台', 'ok')
    }
  })
  S.queueEditing = true
}

// ---------------------------------------------------------------------------
// 动作
// ---------------------------------------------------------------------------
const A = {
  'select-task': (el, id) => openTask(id),
  'goto-sop': async () => { S.tab = 'sop'; await loadRisks() },
  'reload-archives': async () => { await loadArchives(); toast('归档记录已刷新', 'ok') },
  'archive-search': async () => {
    const el = document.querySelector('[data-change="archive-query"]')
    S.archiveQuery = el ? el.value.trim() : ''
    S.archiveLimit = 10
    render()
  },
  'archive-search-clear': () => { S.archiveQuery = ''; S.archiveLimit = 10; render() },
  'archive-clue': async (el, id) => {
    const d = await api('/api/tasks/' + id)
    const t = d.item
    if (!t) { toast('任务不存在', 'err'); return }
    const archiveId = el && el.dataset ? el.dataset.arid : ''
    const ar = archiveId ? (t.archives || []).find(a => a.id === archiveId) : (t.archives || [])[0]
    openCustomModal('任务归档摘要 · ' + t.title, archiveClueHtml(t, ar), [])
  },
  // M5c：历史任务只存了截止原话、没解析出日期的，一键补解析（只填空值，不覆盖）
  'reparse-due': async () => {
    const pv = await api('/api/tasks/reparse-due', { method: 'POST', body: {} })
    if (!pv.updatable) {
      toast(pv.total ? `有 ${pv.total} 条写了截止但解析不出具体日期，请改成「2026-11-20」「11月20日」这类写法` : '没有需要补解析的截止', 'warn')
      return
    }
    const preview = pv.changes.filter(c => c.due_at).slice(0, 10)
      .map(c => `· ${c.title}：${c.due_text} → ${c.due_at}`).join('\n')
    if (!confirm(`可以补解析 ${pv.updatable} 条任务的截止：\n${preview}${pv.updatable > 10 ? '\n…' : ''}\n\n只填空着的截止，不覆盖已有值。确认写入？`)) return
    const r = await api('/api/tasks/reparse-due', { method: 'POST', body: {}, apply: true })
    await staleCalendar()
    await refresh()
    toast(`已补解析 ${r.updated} 条截止，日历已刷新`, 'ok')
  },

  'new-task': () => {
    S.queueEditing = false
    openForm('新建任务', taskFormFields({}), async v => {
      const payload = buildTaskPayload(v)
      if (!payload.title) { toast('标题不能为空', 'err'); return }
      const r = await api('/api/tasks', { method: 'POST', body: payload, apply: true })
      await refresh({ keepDetail: false })
      await staleCalendar()
      await openTask(r.task.id)
      const noDue = !r.task.due_at && !!payload.due_at
      toast(noDue
        ? `已创建，但截止「${payload.due_at}」没识别出具体日期 → 不会进日历；请在任务里改成 2026-11-20 / 11月20日 这种写法`
        : `已创建：${r.counts.phases} 环节 · ${r.counts.deliveries || 0} 报送口｜截止 ${r.due_parse.label}`,
        noDue ? 'warn' : 'ok')
    })
  },

  'edit-task': () => {
    const d = S.detail
    const routine = isRoutineTask(d)
    const fields = [
      { key: 'title', label: '标题', default: d.title },
      ...(routine ? [] : [{ key: 'due_at', label: '截止（可填模糊说法）', default: d.due_text || d.due_at }]),
      { key: 'owner', label: '负责人', default: d.owner },
      { key: 'keywords', label: '匹配关键词', default: jparse(d.keywords_json, []).join(',') },
      { key: 'status', label: '状态', type: 'select', default: d.status,
        options: (S.meta.dicts.task_status || []).map(o => ({ value: o.code, label: o.label })) },
      { key: 'note', label: '备注', type: 'textarea', default: d.note }
    ]
    openForm('编辑任务', fields, async v => {
      if (routine) v.due_at = ''
      v.keywords_json = JSON.stringify(String(v.keywords || '').split(/[,，\s]+/).filter(Boolean))
      delete v.keywords
      await api('/api/tasks/' + d.id, { method: 'PATCH', body: v, apply: true })
      await staleCalendar()
      await refresh(); toast('已保存', 'ok')
    })
  },

  'close-target-search': () => {
    const el = document.querySelector('#close-target-q')
    S.closeTargetQuery = el ? el.value.trim() : ''
    render()
  },
  'close-target-clear': () => { S.closeTargetQuery = ''; render() },
  'close-task': async () => {
    S.closePreview = await api('/api/tasks/' + S.current + '/close', {
      method: 'POST', body: { mode: S.closeMode, to_task_id: S.closeTarget, note: '' }
    })
    render()
    toast(S.closePreview.ok ? '闸门通过，请确认结项' : `还有 ${S.closePreview.blockers.length} 项未通过`,
      S.closePreview.ok ? 'ok' : 'err')
  },
  'close-confirm': async () => {
    const r = await api('/api/tasks/' + S.current + '/close', {
      method: 'POST', body: { mode: S.closeMode, to_task_id: S.closeTarget, note: '' }, apply: true
    })
    S.closePreview = null
    await staleCalendar()
    await refresh()
    toast(r.applied ? (r.mode === 'derive' ? '已结项并延伸，任务链已串联' : '任务已结项') : '未结项：' + (r.reason || ''),
      r.applied ? 'ok' : 'err')
  },

  // 通讯新闻：发布链接回填 / 通知的外部电子登记勾选
  'news-url': (el, id) => {
    const post = (S.detail.news_posts || []).find(p => p.id === id)
    if (!post) { toast('稿件不在当前任务里，请刷新后重试', 'err'); return }
    openForm('回填发布链接', [
      { key: 'webplus_url', label: 'WebPlus 发布后的链接', type: 'text', default: post.webplus_url || '',
        tip: '官网/推文发布后把正式链接贴在这里；通讯稿回填后进入「已发布」，再生成并打印备案稿才会到「已备案」。' }
    ], async v => {
      const url = String(v.webplus_url || '').trim()
      if (!url) { toast('链接不能为空', 'err'); return }
      const body = { webplus_url: url, published_at: new Date().toISOString().slice(0, 19) }
      if (post.status === 'draft' || post.status === 'ready') body.status = 'published'
      await api('/api/news/' + id, { method: 'PATCH', body, apply: true })
      await openTask(post.task_id)
      toast('发布链接已记录', 'ok')
    })
  },
  'news-registry': (el, id) => {
    const post = (S.detail.news_posts || []).find(p => p.id === id)
    if (!post) { toast('稿件不在当前任务里，请刷新后重试', 'err'); return }
    const reg = jparse(post.registry_json, {})
    openForm('官网通知 · 外部电子登记', [
      { key: 'registered', label: '已在外部电子表单完成登记', type: 'checkbox', default: !!(reg.registered || post.registry_at) },
      { key: 'note', label: '登记备注（表单编号/提交时间等）', type: 'textarea', default: reg.note || '' }
    ], async v => {
      const now = v.registered ? new Date().toISOString().slice(0, 19) : ''
      await api('/api/news/' + id, { method: 'PATCH', body: {
        registry_json: JSON.stringify({ registered: !!v.registered, note: v.note || '' }),
        registry_at: now
      }, apply: true })
      await openTask(post.task_id)
      toast(v.registered ? '已记录：外部电子登记完成' : '已取消登记勾选', v.registered ? 'ok' : 'warn')
    })
  },
  'delete-task': async () => {
    if (!confirm('删除该任务及其环节/报送口/学院/文件登记？磁盘上的文件和文件夹不删，操作记录保留。')) return
    await api('/api/tasks/' + S.current, { method: 'DELETE', body: {}, apply: true })
    S.current = null; S.detail = null; S.closePreview = null; S.archivePreview = null
    await staleCalendar()
    await refresh({ keepDetail: false }); toast('任务已删除', 'ok')
  },

  'routine-edit': async () => {
    const s = S.detail.routine || {}
    const tools = (S.tools || []).map(t => ({ value: t.id, label: `${t.name || t.id}${t.enabled ? '' : '（停用）'}` }))
    async function profilesOf(toolId) {
      if (!toolId) return []
      try {
        const r = await api('/api/tools/' + encodeURIComponent(toolId) + '/profiles')
        return (r.items || []).map(x => ({ value: x.code, label: `${x.name || x.code}（${x.code}）` }))
      } catch { return [] }
    }
    const profileOptions = await profilesOf(s.tool_id)
    const manualPeriodDefault = s.params?.period_kind ||
      (['weekly', 'monthly'].includes(s.routine_kind) ? s.routine_kind : 'weekly')
    openForm('例程运行规则', [
      { key: 'freq', label: '运行频次', type: 'select', default: s.freq || 'daily',
        options: [
          { value: 'daily', label: '按天' }, { value: 'weekly', label: '按周（默认周一）' },
          { value: 'monthly', label: '按月（默认每月 1 日）' }, { value: 'manual', label: '手动（不自动运行）' }
        ],
        tip: '收材料、等人交齐这类任务选“手动”；选手动后调度器不会自动触发，只能点“立即运行”。',
        onChange: (value, root) => {
          if (value !== 'weekly') return
          const boxes = [...root.querySelectorAll('[data-cb="days"]')]
          if (boxes.every(x => x.checked)) {
            boxes.forEach(x => { x.checked = x.value === '1' })
          }
        } },
      { key: 'times', label: '启动时间（逗号分隔，可加多个）', default: (s.times || ['09:00']).join(','),
        placeholder: '09:00,15:00', tip: '一天可以多个时间；重复触发会复用当天运行记录，不会重复出表',
        showIf: v => v.freq !== 'manual' },
      { key: 'days', label: '运行日', type: 'checkbox-group', default: (s.days || [1, 2, 3, 4, 5, 6, 0]).map(String),
        options: [['1','周一'],['2','周二'],['3','周三'],['4','周四'],['5','周五'],['6','周六'],['0','周日']]
          .map(([value, label]) => ({ value, label })), showIf: v => v.freq === 'weekly' },
      { key: 'month_day', label: '每月几号', type: 'number', default: s.month_day || 1,
        tip: '选 29–31 号时，遇到没有这一天的月份会自动跳过', showIf: v => v.freq === 'monthly' },
      { key: 'enabled', label: '启用自动运行（取消勾选＝暂停）', type: 'checkbox', default: !!s.enabled,
        showIf: v => v.freq !== 'manual' },
      { key: 'tool_id', label: '绑定工具', type: 'select', default: s.tool_id || '',
        options: [{ value: '', label: '不绑定（只记录运行）' }, ...tools],
        onChange: async (value, root) => {
          const opts = await profilesOf(value)
          const sel = root.querySelector('[data-k="profile_code"]')
          if (!sel) return
          const old = sel.value
          sel.innerHTML = `<option value="">不使用规则</option>` + opts.map(o =>
            `<option value="${esc(o.value)}">${esc(o.label)}</option>`).join('')
          sel.value = opts.some(o => o.value === old) ? old : (opts[0] ? opts[0].value : '')
        } },
      { key: 'profile_code', label: '工具规则', type: 'select',
        default: s.profile_code || (profileOptions[0] ? profileOptions[0].value : ''),
        options: [{ value: '', label: '不使用规则' }, ...profileOptions],
        tip: '只显示该工具 profiles 目录里已有的规则；以后加统计主题只加规则文件' },
      { key: 'output_root', label: '主文件夹（运行结果放这里）', default: s.output_root || '',
        placeholder: 'QQ_files/研究生处/长期任务/宿舍未归统计', tip: '相对工作区根目录；第一次真正写入时才建目录' },
      { key: 'semester_start', label: '本学期第 1 周周一（YYYY-MM-DD）', default: s.semester_start || '',
        placeholder: '2026-08-31',
        tip: '只影响按周例程的周期文件夹命名；填本学期第 1 周的周一，系统按每 7 天顺推第几周。换学期改这一项即可。',
        showIf: v => v.freq === 'weekly' || v.freq === 'manual' },
      { key: 'manual_period', label: '归档周期（手动例程）', type: 'select', default: manualPeriodDefault,
        options: [{ value: 'daily', label: '按天（每次运行按当天）' }, { value: 'weekly', label: '按周（周一至周五+校历周次）' }, { value: 'monthly', label: '按月' }],
        tip: '手动只表示「不自动跑」；默认按周，同一周内跑几次都归入同一个周期文件夹。',
        showIf: v => v.freq === 'manual' },
      { key: 'catchup_days', label: '关机补跑最多几天', type: 'number', default: s.catchup_days === undefined ? 7 : s.catchup_days }
    ], async v => {
      const freq = v.freq || 'daily'
      const times = String(v.times || '').split(/[,，\s]+/).filter(Boolean)
      if (freq !== 'manual' && !times.length) { toast('至少保留一个启动时间', 'err'); return }
      await api('/api/routines/' + S.current, { method: 'PATCH', apply: true, body: {
        freq, month_day: Number(v.month_day || 1), times,
        days: Array.isArray(v.days) ? v.days : [String(v.days)],
        enabled: freq === 'manual' ? 0 : (v.enabled ? 1 : 0),
        tool_id: v.tool_id || '', profile_code: v.profile_code || '',
        output_root: v.output_root || '', catchup_days: Number(v.catchup_days),
        params: { ...(s.params || {}), semester_start: String(v.semester_start || '').trim(),
          period_kind: freq === 'manual' ? String(v.manual_period || 'daily') : '' }
      } })
      await refresh(); toast(freq === 'manual' ? '已保存为手动例程，不会自动运行' : '例程规则已保存', 'ok')
    })
  },
  'routine-run': () => {
    const s = S.detail.routine
    if (!s) { toast('先配置例程运行规则', 'err'); return }
    const opts = routinePeriodOptions(s)
    const fields = opts ? [{
      key: 'run_date', label: '本次归档周期', type: 'select', default: opts[0].value,
      options: opts,
      tip: '默认本周。周一、周二补归档上一个周次时选“上周”，周期文件夹名、校历周次和统计日都会按所选周次走。'
    }] : [{
      key: 'run_date', label: '本次归档日期', type: 'date', default: localYmd(new Date()),
      tip: `当前周期是「${s.period_today || '—'}」。补归档上一个周期时，选那个周期内的日期。`
    }]
    fields.push({
      key: '_after', label: '运行后会自动做两件事', type: 'static',
      default: '归档登记文件并把外部源文件收进待清理；成功后把环节、学院缴纳状态、报送口复位，迎接下一轮。'
    })
    openForm('运行并归档本次', fields, async v => {
      const runDate = String(v.run_date || '')
      if (!/^\d{4}-\d{2}-\d{2}$/.test(runDate)) { toast('归档周期日期不正确', 'err'); return }
      const r = await api('/api/routines/' + S.current + '/run', { method: 'POST', apply: true,
        body: { run_date: runDate } })
      await refresh()
      const cleaned = Number((r.input_cleanup && r.input_cleanup.moved) ? r.input_cleanup.moved.length : 0)
      const partial = Number((r.input_cleanup && r.input_cleanup.partial) ? r.input_cleanup.partial.length : 0)
      const reset = r.cycle_reset
      const resetText = reset
        ? `；环节 ${Number(reset.phases || 0)} 个、学院 ${Number(reset.colleges || 0)} 个已复位`
        : ''
      toast(r.skipped ? '本次运行被跳过（自动任务当天已成功）；手动运行可再次执行'
        : `已归档到「${r.period_label || r.run_date}」：登记文件 ${Number(r.input_count || 0)} 个${cleaned ? `，${cleaned} 个源文件移入待清理` : ''}${partial ? `，${partial} 个仅复制（原件被占用）` : ''}${resetText}，工具${r.state === 'failed' ? '失败' : '完成'}`,
        r.skipped || r.state === 'failed' ? 'warn' : 'ok')
    })
  },
  'routine-toggle': async () => {
    const s = S.detail.routine
    if (!s) { toast('先配置例程运行规则', 'err'); return }
    await api('/api/routines/' + S.current, { method: 'PATCH', apply: true, body: { enabled: s.enabled ? 0 : 1 } })
    await refresh(); toast(s.enabled ? '例程已暂停' : '例程已开始自动运行', 'ok')
  },
  'routine-add-time': () => {
    const s = S.detail.routine
    if (!s) { toast('先配置例程运行规则', 'err'); return }
    openForm('增加启动时间', [
      { key: 'time', label: '时间（HH:MM）', default: '09:00', placeholder: '09:00' }
    ], async v => {
      const t = String(v.time || '').trim()
      if (!/^\d{1,2}:\d{2}$/.test(t)) { toast('时间要写成 09:00 这样', 'err'); return }
      const times = [...new Set([...(s.times || []), t])]
      await api('/api/routines/' + S.current, { method: 'PATCH', apply: true, body: { times } })
      await refresh(); toast('已加启动时间 ' + t, 'ok')
    })
  },
  'routine-del-time': async (el, id) => {
    const s = S.detail.routine
    if (!s) return
    if ((s.times || []).length <= 1) { toast('至少保留一个启动时间', 'warn'); return }
    if (!confirm(`删掉 ${id} 这个启动时间？`)) return
    await api('/api/routines/' + S.current, { method: 'PATCH', apply: true,
      body: { times: (s.times || []).filter(t => t !== id) } })
    await refresh(); toast('已删除 ' + id, 'ok')
  },
  'routine-open-tool': (el, id) => openToolModal(id),

  'open-queue': () => openQueueModal(),
  'cal-reload': () => loadCalendar(),
  'cal-week-export': async () => {
    const r = await api('/api/calendar/week-export', { method: 'POST', body: {}, apply: true })
    const copyOk = await copyText(r.content)
    toast(`已导出 ${r.path}${copyOk ? '，内容已复制到剪贴板' : ''}`, 'ok')
    await loadCalendar()
  },
  'cal-open-week-folder': async () => {
    const p = 'export/周速览'
    try {
      await api('/api/files/open', { method: 'POST', body: { path: p, reveal: false } })
    } catch (e) {
      // 第一次还没导出过：先生成一份本周速览，再打开文件夹，避免按钮点了没反应。
      await api('/api/calendar/week-export', { method: 'POST', body: {}, apply: true })
      await api('/api/files/open', { method: 'POST', body: { path: p, reveal: false } })
    }
    toast('已打开本周速览文件夹', 'ok')
  },

  'add-phase': () => {
    const cat = (S.meta.phase_catalog || {}).phases || []
    const existing = new Set(((S.detail || {}).phases || []).map(p => p.code))
    const opts = cat.filter(x => !existing.has(x.code))
      .map(x => ({ value: x.code, label: `${x.name}` , desc: '' }))
    if (!opts.length) { toast('环节都加过了', 'warn'); return }
    openForm('加环节（想要哪个勾哪个）', [
      { key: 'codes', label: '可选环节', type: 'checkbox-group', default: [],
        options: opts, tip: '按目录顺序自动编号；通讯新闻只有确实要发通讯稿/通知/推文时才勾，普通任务不用加。加完可以在环节卡里 ↑↓ 调顺序' }
    ], async v => {
      const codes = Array.isArray(v.codes) ? v.codes : []
      if (!codes.length) { toast('没选环节', 'warn'); return }
      for (const code of codes) {
        const p = cat.find(x => x.code === code)
        await api(`/api/tasks/${S.current}/phases`, { method: 'POST',
          body: { code: p.code, name: p.name, sort_order: p.sort_order || 99 }, apply: true })
      }
      await refresh(); toast(`已加 ${codes.length} 个环节`, 'ok')
    })
  },
  'phase-move': async (el, id) => {
    const phases = (S.detail.phases || []).slice()
    const i = phases.findIndex(p => p.id === id)
    const j = i + Number(el.dataset.dir)
    if (i < 0 || j < 0 || j >= phases.length) return
    const a = phases[i], b = phases[j]
    await api('/api/phases/' + a.id, { method: 'PATCH', body: { sort_order: b.sort_order }, apply: true })
    await api('/api/phases/' + b.id, { method: 'PATCH', body: { sort_order: a.sort_order }, apply: true })
    await refresh(); toast('环节顺序已调整', 'ok')
  },
  'del-phase': async (el, id) => {
    if (!confirm('删除这个环节？（历史任务里的「延伸任务」可以在这里去掉）')) return
    await api('/api/phases/' + id, { method: 'DELETE', body: {}, apply: true })
    await refresh(); toast('环节已删除', 'ok')
  },
  'phase-cycle': (el, id) => {
    const order = ['pending', 'doing', 'done']
    const next = order[(order.indexOf(el.dataset.state) + 1) % order.length]
    return api('/api/phases/' + id, { method: 'PATCH', body: { state: next }, apply: true })
      .then(() => refresh()).then(() => toast('环节 → ' + next, 'ok'))
  },

  'add-delivery': () => openForm('新增报送口', [
    { key: 'channel', label: '类型', type: 'select', default: 'email',
      options: (S.meta.dicts.delivery_channel || []).map(o => ({ value: o.code, label: o.label })) },
    { key: 'address', label: '邮箱 / 地址 / 地点', default: '', placeholder: 'example@example.com' },
    { key: 'address_label', label: '显示名', default: '', placeholder: '如：学会秘书处' },
    { key: 'materials_json', label: '材料清单（一行一项）', type: 'textarea', default: '',
      tip: '该出口专属材料；另一个出口请另加一行报送口' },
    { key: 'subject_rule', label: '主题 / 命名规则', default: '' },
    { key: 'deadline', label: '该出口截止时间（可填模糊说法）', default: '' },
    { key: 'note', label: '备注', default: '' }
  ], async v => {
    v.materials_json = String(v.materials_json || '').split(/\n+/).map(s => s.trim()).filter(Boolean)
    await api(`/api/tasks/${S.current}/deliveries`, { method: 'POST', body: v, apply: true })
    await refresh(); toast('报送口已加', 'ok')
  }),
  'clear-delivery': (el, id) => api('/api/deliveries/' + id, { method: 'PATCH',
    body: { state: 'cleared', cleared_by: 'user', cleared_at: iso() }, apply: true })
    .then(() => refresh()).then(() => toast('已核销', 'ok')),
  'edit-delivery': (el, id) => {
    const x = S.detail.deliveries.find(d => d.id === id)
    let mats = ''; try { mats = jparse(x.materials_json, []).join('\n') } catch { /* ignore */ }
    openForm('编辑报送口', [
      { key: 'address', label: '邮箱 / 地址', default: x.address },
      { key: 'address_label', label: '显示名', default: x.address_label },
      { key: 'materials_json', label: '材料（一行一项）', type: 'textarea', default: mats },
      { key: 'subject_rule', label: '主题 / 命名', default: x.subject_rule },
      { key: 'deadline', label: '截止', default: x.deadline_text || x.deadline },
      { key: 'state', label: '状态', type: 'select', default: x.state,
        options: (S.meta.dicts.delivery_state || []).map(o => ({ value: o.code, label: o.label })) }
    ], async v => {
      v.materials_json = String(v.materials_json || '').split(/\n+/).map(s => s.trim()).filter(Boolean)
      await api('/api/deliveries/' + id, { method: 'PATCH', body: v, apply: true })
      await refresh(); toast('已保存', 'ok')
    })
  },

  'sync-candidates': async () => {
    const r = await api(`/api/tasks/${S.current}/colleges/sync-candidates`, { method: 'POST', body: {}, apply: true })
    await refresh(); toast(`新增 ${r.added} 个候选单位，其中 ${r.selected} 个默认参与`, 'ok')
  },
  'college-state': async (el, id) => {
    const field = el.dataset.field, value = el.dataset.value
    const patch = { [field]: value }
    if (field === 'paper_status' && value === 'done') { patch.paper_marked_by = 'user'; patch.paper_marked_at = iso() }
    await api('/api/colleges/' + id, { method: 'PATCH', body: patch, apply: true })
    await refresh(); toast('已更新', 'ok')
  },
  'college-enable': async (el, id) => {
    await api('/api/colleges/' + id, { method: 'PATCH', body: { selected: 1 }, apply: true })
    await refresh(); toast('已加入检查', 'ok')
  },
  'college-add': async (el, name) => {
    await api(`/api/tasks/${S.current}/colleges`, { method: 'POST',
      body: { college: name, selected: 1 }, apply: true })
    await refresh(); toast(`已加入 ${name}`, 'ok')
  },
  'quick-archive': async (el, id) => {
    await openTask(id)
    S.archivePreview = null
    await api(`/api/tasks/${id}/archive/preview`)
      .then(r => { S.archivePreview = r })
    render()
    toast('已打开归档预览，确认即可记入任务总账', 'ok')
  },
  'task-pin': async (el, id) => {
    const t = (S.tasks || []).find(x => x.id === id)
    if (!t) return
    const next = t.pinned ? 0 : 1
    await api(`/api/tasks/${id}`, { method: 'PATCH', body: { pinned: next }, apply: true })
    await refresh()
    toast(next ? '已置顶' : '已取消置顶', 'ok')
  },
  'goto-archive': () => { S.tab = 'archive'; loadArchives().catch(err => toast(err.message, 'err')); render() },
  'archive-more': () => { S.archiveLimit = S.archiveLimit > 10 ? 10 : 9999; render() },
  'archive-page': (el, id) => {
    // 分页按钮把页码放在 data-page；事件分发只传 data-id，故这里两种都认。
    const raw = (el && el.dataset && (el.dataset.page || el.dataset.id)) || id || 1
    const n = Number(raw)
    S.archivePage = Number.isFinite(n) && n > 0 ? n : 1
    render()
  },
  'file-page': (el, id) => {
    const raw = (el && el.dataset && (el.dataset.page || el.dataset.id)) || id || 1
    const n = Number(raw)
    S.filePage = Number.isFinite(n) && n > 0 ? n : 1
    render()
  },
  'collector-refresh': async () => {
    const t = await api(`/api/sync/collector/tasks?task_id=${encodeURIComponent(S.current)}`)
    S.collectorTasks = t.items || []
    const p = await api('/api/sync/collector/preview', { method: 'POST', body: { task_id: S.current } })
    if (!p.ok) throw new Error(p.reason || '预览失败')
    S.syncPreview = p
    openCollectorModal()
  },
  'conflicts-reload': async () => { await loadConflicts(); toast('已重新核对', 'ok') },
  'goto-data': async () => { S.tab = 'data'; await loadData() },
  'open-file': async (el) => {
    const p = el && el.dataset ? el.dataset.path : ''
    if (!p) { toast('没有文件路径', 'err'); return }
    const reveal = !!(el.dataset && el.dataset.reveal === '1')
    const r = await api('/api/files/open', { method: 'POST', body: { path: p, reveal } })
    toast(r && r.mode === 'activated' ? '已切到已打开的窗口'
      : (reveal ? '已打开所在文件夹' : '已打开'), 'ok')
  },
  'save-task-memo': async () => {
    const el = document.querySelector('#task-memo')
    if (!el || !S.current) { toast('没有可保存的备忘', 'err'); return }
    await api('/api/tasks/' + S.current, { method: 'PATCH', body: { note: el.value }, apply: true })
    await refresh(); toast('任务备忘已保存', 'ok')
  },
  'pitfall-new': () => {
    if (!S.current) { toast('请先选一条任务', 'err'); return }
    openForm('添加踩坑提醒', pitfallFields(), async v => {
      const body = pitfallBody(v)
      if (!body.title) { toast('标题不能为空', 'err'); return false }
      await api('/api/tasks/' + S.current + '/pitfalls', { method: 'POST', body, apply: true })
      if (v.also_risk) await api('/api/risks', { method: 'POST', body: body, apply: true })
      await refresh(); toast(v.also_risk ? '已加入本任务，并存进风险库' : '已加入本任务', 'ok')
    })
  },
  'pitfall-edit': (el, id) => {
    const p = ((S.detail && S.detail.pitfalls) || []).find(x => x.id === id)
    if (!p) { toast('提醒不存在', 'err'); return }
    openForm('编辑踩坑提醒', pitfallFields(p), async v => {
      const body = pitfallBody(v)
      if (!body.title) { toast('标题不能为空', 'err'); return false }
      await api('/api/pitfalls/' + id, { method: 'PATCH', body, apply: true })
      if (v.also_risk) await api('/api/risks', { method: 'POST', body: body, apply: true })
      await refresh(); toast(v.also_risk ? '已保存，并存进风险库' : '提醒已保存', 'ok')
    })
  },
  'pitfall-del': async (el, id) => {
    if (!confirm('删除这条任务提醒？只影响本任务，不会删风险库原条目。')) return
    await api('/api/pitfalls/' + id, { method: 'DELETE', apply: true })
    await refresh(); toast('已删除本任务提醒', 'ok')
  },
  'pitfall-from-risk': () => {
    const rel = ((S.detail && S.detail.risk_options) || [])
    const all = ((S.detail && S.detail.risk_library) || [])
    // 关键词要能跨环节搜到，所以优先用整库；整库为空时退回本环节候选
    const pool = all.length ? all : rel
    if (!pool.length) { toast('风险库还是空的；先在「SOP / 备忘」里记一个坑', 'warn'); return }
    const relIds = new Set(rel.map(r => r.id))
    const rows = pool.map(r => {
      const kws = String(r.keywords || '').split(/[,，、\s]+/).filter(Boolean)
      const checks = jparse(r.prevention_check_json, []).map(x => typeof x === 'string' ? x : (x.label || x.name || ''))
      const hay = [r.title, r.symptom, r.root_cause, r.keywords, r.phase_code, ...checks].join(' ').toLowerCase()
      return `<label class="risk-pick" data-hay="${esc(hay)}">
        <input type="checkbox" data-rpick="${esc(r.id)}">
        <span class="rp-main">
          <span class="rp-title">${esc(r.title)}</span>
          <span class="rp-meta">${esc(r.phase_code || '通用')}${relIds.has(r.id) ? ' · 本环节' : ''}${kws.length ? ' · ' + kws.map(k => '#' + k).join(' ') : ''}</span>
          ${r.symptom ? `<span class="rp-sub">${esc(clip(r.symptom, 70))}</span>` : ''}
        </span>
      </label>`
    }).join('')
    S.riskPickQuery = ''
    openCustomModal('从风险库添加提醒', `
      <div class="sop-toolbar">
        <input id="risk-q" class="dq" value="" placeholder="搜关键词 / 标题 / 现象（如：三助一辅、医保退费）">
        <span class="badge gray" id="risk-pick-count">共 ${pool.length} 条</span>
        <button class="btn sm" data-mact="all">勾选当前匹配</button>
      </div>
      <div class="risk-pick-list" id="risk-list">${rows}</div>
      <div class="empty sm hidden" id="risk-pick-empty">没有匹配的风险条目</div>
      <div class="hint">加进来的是副本，改动只影响本任务。</div>
      <div class="row-actions"><button class="btn sm primary" data-mact="add">加入选中的条目</button></div>`, {
      all: () => {
        for (const row of document.querySelectorAll('#risk-list .risk-pick:not(.hidden)')) {
          const cb = row.querySelector('input[data-rpick]')
          if (cb) cb.checked = true
        }
      },
      add: async () => {
        const ids = [...document.querySelectorAll('#risk-list input[data-rpick]:checked')].map(x => x.dataset.rpick)
        if (!ids.length) { toast('先勾要加入的条目', 'warn'); return }
        const picked = ids.map(id => pool.find(r => r.id === id)).filter(Boolean)
        for (const r of picked) {
          await api('/api/tasks/' + S.current + '/pitfalls', { method: 'POST', body: {
            title: r.title, phase_code: r.phase_code || '', symptom: r.symptom || '',
            root_cause: r.root_cause || '', prevention_check_json: jparse(r.prevention_check_json, []),
            source_risk_id: r.id
          }, apply: true })
        }
        closeModal()
        await refresh(); toast(`已加入 ${picked.length} 条提醒（风险库原条目未改）`, 'ok')
      }
    })
  },

  'add-check': () => openForm('新增检查项', [
    { key: 'name', label: '检查内容', default: '' },
    { key: 'check_type', label: '类型', type: 'select', default: 'manual',
      options: (S.meta.dicts.check_type || []).map(o => ({ value: o.code, label: o.label })) },
    { key: 'required', label: '强制项', type: 'checkbox', default: 1 }
  ], async v => {
    v.required = Number(v.required)
    await api(`/api/tasks/${S.current}/checks`, { method: 'POST', body: v, apply: true })
    await refresh(); toast('检查项已加', 'ok')
  }),
  'check-pass': (el, id) => api('/api/checks/' + id, { method: 'PATCH',
    body: { state: 'passed', checked_by: 'user', checked_at: iso() }, apply: true })
    .then(() => refresh()).then(() => toast('检查项通过', 'ok')),

  // ---- 文件夹 / 文件 / 归档 / 线索 ----
  'ensure-folder': async () => {
    const d0 = await api(`/api/tasks/${S.current}/folders/ensure`, { method: 'POST', body: {} })
    if (!confirm(`任务文件夹：${d0.folder.folder_path}\n${d0.folder.reused ? '同名文件夹已存在，直接复用（不重复建）' : '将在研究生处新建'}\n\n确认执行？`)) return
    const r = await api(`/api/tasks/${S.current}/folders/ensure`, { method: 'POST', body: {}, apply: true })
    await refresh(); toast(r.folder.reused ? '已复用已有文件夹' : '任务文件夹已创建', 'ok')
  },
  'scan-files': async () => {
    const days = Math.max(1, Math.min(3650, Number(document.getElementById('scanDays')?.value) || 5))
    const body = { sources: ['college', 'task', 'download', 'pictures'], days }
    const d0 = await api(`/api/tasks/${S.current}/folders/scan`, { method: 'POST', body })
    const s = d0.summary
    if (!confirm(`扫描结果：候选 ${s.candidates} 条（同内容副本 ${s.duplicates} 条）、过滤 ${s.filtered} 条${s.too_large ? `（其中 ${s.too_large} 个太大）` : ''}、跳过手动取消 ${s.ignored || 0} 条。\n时间范围：最近 ${s.window_days || days} 天；来源：学院文件夹、研究生处、QQ_download、本地图片和视频。${s.video ? `\n其中视频 ${s.video} 个。` : ''}\n关键词：${s.keywords.join(', ') || '（未填，图片和视频只收文件名带「扫描」的）'}\n\n确认登记这些文件？（只登记，不动原文件）`)) return
    const r = await api(`/api/tasks/${S.current}/folders/scan`, { method: 'POST', body, apply: true })
    await refresh(); toast(`登记 ${r.registered} 条：主文件 ${r.canonical} 条，同内容副本 ${r.duplicates} 条${r.summary && r.summary.ignored ? `，跳过手动取消 ${r.summary.ignored} 条` : ''}`, 'ok')
  },
  'sync-task-folder': async () => {
    const d0 = await api(`/api/tasks/${S.current}/files/sync-folder`, { method: 'POST', body: {} })
    const s = d0.summary || {}
    if (!(s.added || s.moved || s.updated)) {
      toast(`任务文件夹已同步：${s.scanned || 0} 个文件，没有新增或路径变化${s.missing ? `，${s.missing} 个登记文件已缺失（归档时跳过）` : ''}`, 'ok')
      return
    }
    if (!confirm(`任务文件夹现状：扫描 ${s.scanned || 0} 个文件。\n新增登记 ${s.added || 0} 个，路径跟随 ${s.moved || 0} 个，内容更新 ${s.updated || 0} 个，缺失 ${s.missing || 0} 个。\n\n确认更新登记？（只改登记，不动磁盘文件；归档会保留你手动建的子文件夹层级）`)) return
    const r = await api(`/api/tasks/${S.current}/files/sync-folder`, { method: 'POST', body: {}, apply: true })
    await refresh()
    toast(`已更新任务登记：新增 ${r.added || 0}，路径跟随 ${r.moved || 0}，内容更新 ${r.updated || 0}`, 'ok')
  },
  'intake-files': async () => {
    const d0 = await api(`/api/tasks/${S.current}/folders/intake`, { method: 'POST', body: {} })
    const plan = d0.plan || []
    if (!plan.length) { toast('没有可收进任务的接收文件；工具产出不参与', 'err'); return }
    const ready = plan.filter(x => x.status === 'ready').length
    const already = plan.filter(x => x.status === 'already_copied' || x.status === 'already_in_task').length
    const bad = plan.filter(x => ['missing_source', 'hash_mismatch', 'error'].includes(x.status)).length
    if (!ready && !already) { toast('没有可处理的文件：' + plan.map(x => `${x.original_name}（${x.status}）`).join('，'), 'err'); return }
    if (!confirm(`收进任务：${ready} 个复制到任务文件夹根目录，${already} 个已存在，${bad} 个异常。\n原件继续保留，任务过程中随时能打开。\n归档时把多余副本移到 研究生处/_待清理/，不直接删除。\n确认执行？`)) return
    const r = await api(`/api/tasks/${S.current}/folders/intake`, { method: 'POST', body: {}, apply: true })
    await refresh()
    toast(`复制 ${r.copied || 0} 个，跳过 ${r.skipped || 0} 个${r.errors ? `，异常 ${r.errors} 个` : ''}。原件保留；归档时统一清理副本。`, r.errors ? 'warn' : 'ok')
  },
  'intake-clean': async () => {
    const st = await api(`/api/tasks/${S.current}/folders/intake`, { method: 'GET' })
    if (!st.count) { toast('这个任务没有待清理文件', 'ok'); return }
    if (!confirm(`将永久清空待清理目录：${st.path}\n共 ${st.count} 个文件。请确认原件已经不需要回退。`)) return
    const r = await api(`/api/tasks/${S.current}/folders/intake`, { method: 'DELETE', body: {}, apply: true })
    await refresh()
    toast(`已清空待清理目录（${r.deleted || 0} 条）`, 'ok')
  },
  'receipt-add': () => openForm('登记经费报账票据', [
    { key: 'file_path', label: '票据文件 / 文件夹 / 压缩包', type: 'filepath', default: '', allowDir: true,
      placeholder: '发票图片、PDF、ZIP/RAR，或整个票据文件夹',
      tip: '可以选单个文件，也可以进入目标文件夹后点「选中当前文件夹」整夹登记；票据会复制到任务文件夹的 票据/。' },
    { key: 'note', label: '备注（可选）', default: '',
      placeholder: '如：羽毛球赛场地费、奖品采购、打印费……' }
  ], async v => {
    const pv = await api(`/api/tasks/${S.current}/receipts`, { method: 'POST', body: v })
    const p = (pv.plan || [])[0]
    if (!p || ['missing_source', 'hash_mismatch', 'error'].includes(p.status)) {
      toast(p ? `票据不可登记：${p.error || p.status}` : '没有可登记的票据', 'err'); return
    }
    const kind = p.file_kind === 'dir' ? '文件夹' : (p.file_kind || '文件')
    if (!confirm(`登记票据：${p.original_name}（${kind}）\n复制到：${pv.dest_dir}\n${p.trash_path ? '原件移到：' + p.trash_path + '\n' : ''}\n确认执行？`)) return
    const r = await api(`/api/tasks/${S.current}/receipts`, { method: 'POST', body: { ...v, apply: true }, apply: true })
    await refresh()
    toast(r.duplicate ? '同内容已登记，已跳过' : `票据已登记到 ${r.receipt && r.receipt.file_path ? r.receipt.file_path : pv.dest_dir}`, r.duplicate ? '' : 'ok')
  }),
  'register-file': () => openForm('登记过程文件（可浏览选择）', [
    { key: 'file_path', label: '文件', type: 'filepath', default: '',
      placeholder: 'D:/.../汇总表.xlsx 或 QQ_files/研究生处/...',
      tip: '登记只记下路径，不动文件；要把原件收进任务文件夹，用「收进任务」。' },
    { key: 'source', label: '来源', type: 'select', default: 'manual',
      options: (S.meta.dicts.file_source || []).map(o => ({ value: o.code, label: o.label })) },
    { key: 'source_ref', label: '来源标注（工具运行号 / 消息号）', default: '' },
    { key: 'version_tag', label: '版本', type: 'select', default: 'draft',
      options: (S.meta.dicts.file_version || []).map(o => ({ value: o.code, label: o.label })) },
    { key: 'note', label: '备注', default: '' }
  ], async v => {
    const r = await api(`/api/tasks/${S.current}/files`, { method: 'POST', body: v, apply: true })
    await refresh()
    toast(r.duplicate ? '同内容已登记，已跳过'
      : r.unignored ? '文件已重新登记：之前取消登记留下的扫描忽略已撤销，自动扫描不再跳过它'
      : (r.folder && r.folder.created ? `文件已登记；任务文件夹已建（${r.folder.folder_path}）` : '文件已登记'),
      r.duplicate ? '' : 'ok')
  }),
  'file-del': async (el, id) => {
    const d = S.detail || {}
    const f = (d.file_refs || []).find(x => x.id === id)
    if (!f) { toast('文件登记不存在', 'err'); return }
    const folder = String(d.folder_path || '').replace(/\\/g, '/').replace(/\/+$/, '')
    const filePath = String(f.file_path || '').replace(/\\/g, '/')
    const copyInTask = String(f.folder_role || '') === 'main' ||
      (!!folder && filePath.toLowerCase().startsWith(folder.toLowerCase() + '/'))
    const fields = [
      { key: 'info', label: '文件', type: 'static', default: f.original_name || filePath },
    ]
    if (copyInTask) {
      fields.push({
        key: 'delete_copy', label: '同时删除任务文件夹里的副本', type: 'checkbox', default: 1,
        tip: '只删任务文件夹内这份副本；QQ_files 里的原文件不动。不勾选则只取消登记。'
      })
    }
    fields.push({
      key: 'ignore_note', label: '移除后', type: 'static',
      default: '自动扫描会跳过同路径同内容的文件；需要时可随时「手动登记文件」重新登记，重新登记后恢复自动扫描。'
    })
    openForm('取消文件登记', fields, async (v) => {
      const wantDelete = !!(v.delete_copy)
      const r = await api('/api/file-refs/' + id, {
        method: 'DELETE', body: { delete_copy: wantDelete ? 1 : 0 }, apply: true
      })
      await refresh()
      const base = wantDelete && r.copy_deleted
        ? '登记已取消，任务文件夹副本已删除'
        : r.copy_error
          ? `登记已取消；${r.copy_error}`
          : '登记已取消；同路径同内容不再扫描'
      toast(base, 'ok')
    })
  },
  'sync-memo': async () => {
    if (!S.current) return
    const r = await api(`/api/tasks/${S.current}/sync-memo`, { method: 'POST', body: {}, apply: true })
    await refresh()
    toast(r.errors && r.errors.length
      ? `备忘副本同步完成，${r.errors.length} 个失败：${r.errors[0].error}`
      : `备忘副本已同步：更新 ${(r.updated || []).length} 个`, r.errors && r.errors.length ? 'warn' : 'ok')
  },
  'copy-check': async () => {
    if (!S.current) return
    S.copyCheck = await api(`/api/tasks/${S.current}/copies/check`).catch(e => ({ ok: false, errors: [{ error: e.message }] }))
    render()
    const n = (S.copyCheck.plans || []).length
    toast(n ? `发现 ${n} 个文件的三处副本不一致` : '三处副本一致', n ? 'warn' : 'ok')
  },
  'copy-calibrate': async () => {
    if (!S.current) return
    const n = ((S.copyCheck && S.copyCheck.plans) || []).length
    if (!confirm(`把 ${n} 个文件的三处副本统一到最新修改的一份？\n会覆盖任务文件夹主档和现存副本；分歧版本保留到 _待清理/冲突版本，不直接删除。`)) return
    const r = await api(`/api/tasks/${S.current}/copies/calibrate`, { method: 'POST', body: {}, apply: true })
    S.copyCheck = r
    await openTask(S.current)
    toast(r.errors && r.errors.length
      ? `校准完成，${r.errors.length} 个失败：${r.errors[0].error}`
      : `已校准 ${(r.plans || []).length} 个逻辑文件，同步 ${(r.plans || []).reduce((n, p) => n + (p.sync_paths || []).length, 0)} 处副本`, r.errors && r.errors.length ? 'warn' : 'ok')
  },
  'archive-preview': async () => {
    const r = await api(`/api/tasks/${S.current}/archive/preview`, { method: 'GET' })
    S.archivePreview = r
    render()
    // 归档确认卡在「文件与最终归档」卡里（页底），直接滚过去（不用平滑滚动，避免被后续重绘打断）
    const card = document.querySelector('.archive-preview')
    if (card) {
      const y = card.getBoundingClientRect().top + window.scrollY - 8
      window.scrollTo(0, Math.max(0, y))
    }
    toast(r.warnings.length ? r.warnings[0] : `归档预览：${r.file_count} 个过程文件`, r.warnings.length ? 'warn' : 'ok')
  },
  'archive-cancel': () => { S.archivePreview = null; render() },
  'archive-restore': async (el, id) => {
    const title = (el && el.dataset && el.dataset.title) || ''
    const ok = confirm(`把「${title || '这条任务'}」恢复编辑？\n\n· 归档目录里的文件搬回原任务文件夹，任务回到「进行中」\n· 任务总账撤掉这一条归档记录\n· 归档时移进「_待清理」的外部副本和备忘原件不会自动搬回，需要的话去 _待清理 里取`)
    if (!ok) return
    const r = await api(`/api/tasks/${id}/unarchive`, { method: 'POST', body: {}, apply: true })
    S.archives = null; S.ledger = null
    if (S.current === id) S.archivePreview = null
    await refresh()
    await loadArchives()
    toast(r.moved_files ? `已恢复编辑：${r.moved_files} 个文件搬回任务文件夹，任务回到进行中` : '已恢复编辑：任务回到进行中', 'ok')
  },
  'archive-apply': async () => {
    // 只提交预览里实际参与归档的任务文件夹内文件；任务文件夹外的旧登记不传，
    // 否则 UI 的勾选数与归档数量会对不上。预览后取消勾选的也尊重。
    const visibleIds = new Set(((S.archivePreview && S.archivePreview.files) || []).map(f => f.id))
    const chosen = (S.detail.file_refs || [])
      .filter(f => visibleIds.has(f.id) && f.selected_for_archive).map(f => f.id)
    const ap = S.archivePreview || {}
    const msg = chosen.length
      ? `确认最终归档 ${chosen.length} 个过程文件到 ${ap.archive_path || '归档目录'}？\n归档前会先校准任务文件夹副本与 QQ/学院目录原文件的版本，以最新修改的一份为准；归档后多余副本移入「_待清理」，不直接删除。\n任务记录与经过会同时写进「任务总账」。`
      : '本次没有勾选过程文件，确认归档？\n只把任务记录与经过写进「任务总账」，不移动文件、不建空目录。'
    if (!confirm(msg)) return
    // 显式传 file_ids（空数组也传）：告诉后端「这次就是这些，不用回落到勾选项」
    const r = await api(`/api/tasks/${S.current}/archive/apply`, {
      method: 'POST', body: { file_ids: chosen }, apply: true
    })
    S.archivePreview = null
    await refresh()
    S.archives = null; S.ledger = null
    const hashNote = r.hash_changed ? `；${r.hash_changed} 个文件登记后被改过，已按当前内容归档` : ''
    const syncNote = r.copy_sync && r.copy_sync.plans && r.copy_sync.plans.length ? `；归档前校准了 ${r.copy_sync.plans.length} 个多副本` : ''
    const cleanNote = r.copy_cleanup && r.copy_cleanup.moved && r.copy_cleanup.moved.length ? `；${r.copy_cleanup.moved.length} 个副本移入待清理` : ''
    const keptNote = r.copy_cleanup && r.copy_cleanup.partial && r.copy_cleanup.partial.length
      ? `；${r.copy_cleanup.partial.length} 个原件被占用，已先把副本放进待清理` : ''
    const dupNote = r.internal_duplicates && r.internal_duplicates.length
      ? `；${r.internal_duplicates.length} 个任务内重复副本移入待清理` : ''
    toast(r.has_files
      ? `已归档：移动 ${r.moved || 0} 个，复制 ${r.copied || 0} 个${hashNote}${syncNote}${cleanNote}${keptNote}${dupNote}；任务已记入任务总账（${r.ledger_path}）`
      : `无过程文件，任务已记入任务总账（${r.ledger_path}）`, 'ok')
  },
  'rebuild-ledger': async () => {
    const r = await api('/api/archive/ledger/rebuild', { method: 'POST', body: {}, apply: true })
    S.archives = null; S.ledger = null
    await loadArchives()
    toast(`任务总账已重建：${r.entries} 条记录 · ${r.path}`, 'ok')
  },
  'copy-ledger-path': async () => {
    const p = (S.ledger && S.ledger.path) || 'QQ_files/研究生处/任务归档/任务总账.md'
    const ok = await copyText(p)
    toast(ok ? `已复制：${p}` : `复制失败，请手动复制：${p}`, ok ? 'ok' : 'warn')
  },
  'export-clue': async () => {
    const r = await api(`/api/tasks/${S.current}/chain/export`, { method: 'POST', body: {}, apply: true })
    toast('线索已导出：' + r.path, 'ok')
  },

  'open-task': async (el, id) => {
    S.tab = 'tasks'; S.current = id; S.detail = null
    await refresh()
  },
  'sop-expand': (el, id) => {
    S.sopExpanded[id] = !S.sopExpanded[id]
    render()
  },
  'sop-new': () => openForm('新建备忘卡', sopFormFields(), async v => {    v.file_paths = splitPathLines(v.file_paths)
    await api('/api/sop-cards', { method: 'POST', body: v, apply: true })
    await loadRisks(); toast('备忘卡已保存', 'ok')
  }),
  'sop-file-add': (el, id) => {
    const c = (S.sopCards || []).find(x => x.id === id)
    if (!c) { toast('卡片不存在', 'err'); return }
    openForm('添加备忘附件', [
      { key: 'file_paths', label: '文件（可多选）', type: 'filepaths', default: '', placeholder: '选一个或多个文件；会复制到备忘库', tip: '可一次把 Excel、Word、PDF 等都加进同一张卡。' },
      { key: 'category', label: '分类', default: '', placeholder: '如：名单 / 模板 / 通知 / 照片' },
      { key: 'note', label: '备注', default: '' }
    ], async v => {
      const paths = splitPathLines(v.file_paths)
      if (!paths.length) throw new Error('请选择文件')
      await api(`/api/sop-cards/${id}/files`, { method: 'POST', body: { ...v, file_paths: paths }, apply: true })
        .then(r => {
          const moved = r && r.moved && r.moved.moved
          toast(`已加入 ${(r.files || []).length || paths.length} 个附件${moved ? '；源文件已移入待清理' : ''}`, moved ? 'ok' : '')
        })
      await loadRisks()
    })
  },
  'sop-file-sync': async (el, id) => {
    const f = (S.sopCards || []).flatMap(c => c.files || []).find(x => x.id === id)
    if (!f || !f.link_task_id) { toast('附件还没有绑定任务', 'err'); return }
    const r = await api(`/api/tasks/${f.link_task_id}/sync-memo`, { method: 'POST', body: {}, apply: true })
    await loadRisks()
    toast(r.errors && r.errors.length ? `同步失败：${r.errors[0].error}` : `已同步 ${(r.updated || []).length} 个副本`, r.errors && r.errors.length ? 'err' : 'ok')
  },
  'sop-file-del': async (el, id) => {
    if (!confirm('从卡片上移除这个附件？备忘库里的副本文件会保留。')) return
    await api('/api/sop-card-files/' + id, { method: 'DELETE', body: {}, apply: true })
    await loadRisks(); toast('附件已移除', 'ok')
  },
  'sop-file-to-task': (el, id) => A['sop-file-edit'](el, id),
  /** 附件信息弹窗：改名、分类、备注、关联任务、去任务、解除关联都收在这里，卡片上只留文件名。 */
  'sop-file-edit': (el, id) => {
    const f = (S.sopCards || []).flatMap(c => c.files || []).find(x => x.id === id)
    if (!f) { toast('附件不存在', 'err'); return }
    const linkedTask = f.link_task_id ? (S.tasks || []).find(t => t.id === f.link_task_id) : null
    const linkedName = linkedTask ? linkedTask.title : (f.link_task_id || '')
    const taskOpts = (S.tasks || [])
      .filter(t => !t.archived_at && t.status !== 'cancelled')
      .map(t => `<option value="${esc(t.id)}" ${String(S.current) === String(t.id) ? 'selected' : ''}>${esc(clip(t.title, 40))}${t.status === 'done' ? '（已完成）' : ''}</option>`).join('')
    const linkBox = f.link_task_id
      ? `<div class="af-link">
          <div class="af-link-ok">✔ 已关联任务：<b>${esc(linkedName)}</b></div>
          <div class="hint tiny">v${esc(f.version || 1)} · ${f.sync_mode === 'task_sync' ? '任务为主档，归档时回写这里的副本' : '只做了绑定记录'}${f.stale ? ' · 任务侧已更新，待同步' : ''}</div>
          <div class="row-actions">
            <button class="btn xs primary" data-mact="goto">去任务</button>
            ${f.stale ? '<button class="btn xs" data-mact="sync">同步任务改动</button>' : ''}
            <button class="btn xs" data-mact="unlink">解除关联</button>
          </div>
        </div>`
      : `<div class="af-link"><div class="af-link-none">未关联任务：这份只是备忘卡自己的副本。</div>
          <div class="hint tiny">关联后任务里就有这份文件，归档时回写副本。</div></div>`
    openCustomModal('编辑附件信息', `
      <div class="field"><label>文件名（卡片上显示的名字）</label>
        <input id="af-name" value="${esc(f.display_name || '')}" placeholder="如：岗位需求计划表"></div>
      <div class="field"><label>分类</label>
        <input id="af-cat" value="${esc(f.category || '')}" placeholder="如：名单 / 模板 / 通知"></div>
      <div class="field"><label>备注</label>
        <input id="af-note" value="${esc(f.note || '')}" placeholder="可选；卡片上只显示一行"></div>
      <div class="field"><label>副本信息</label>
        <div class="static-val">v${esc(f.version || 1)} · ${esc(f.file_kind || 'file')}${f.doc_key ? ' · ' + esc(f.doc_key) : ''}</div>
        ${f.stored_path ? `<div class="tip mono small break">${esc(f.stored_path)}</div>` : ''}</div>
      <div class="af-sec">任务关联</div>
      ${linkBox}
      ${!f.link_task_id ? `<div class="field"><label>关联到任务</label>
          <select id="af-task"><option value="">不关联（只留在备忘卡）</option>${taskOpts}</select>
          <div class="tip">复制一份进任务文件夹并绑定版本；任务侧改动会在归档时回写这里的副本。</div></div>
        <div class="field"><label>版本标记</label>
          <select id="af-ver"><option value="draft">草稿</option><option value="final">最终版</option></select></div>
        <div class="row-actions"><button class="btn sm primary" data-mact="link">登记到任务并关联</button></div>` : ''}
      <div class="af-foot">
        <button class="btn sm primary" data-mact="save">保存名称与备注</button>
        <button class="btn sm" data-mact="open">打开副本</button>
      </div>`, {
      save: async () => {
        await api('/api/sop-card-files/' + f.id, { method: 'PATCH', apply: true, body: {
          display_name: ($('#af-name') || {}).value || '',
          category: ($('#af-cat') || {}).value || '',
          note: ($('#af-note') || {}).value || ''
        } })
        await loadRisks(); toast('附件信息已保存', 'ok'); A['sop-file-edit'](null, f.id)
      },
      link: async () => {
        const taskId = ($('#af-task') || {}).value || ''
        if (!taskId) { toast('先选一个任务', 'warn'); return }
        const r = await api(`/api/sop-card-files/${f.id}/register-task`, { method: 'POST', apply: true,
          body: { task_id: taskId, version_tag: ($('#af-ver') || {}).value || 'draft' } })
        if (r && r.ok === false) throw new Error(r.reason || '关联失败')
        await loadRisks()
        toast(r && r.duplicate ? '任务里已有同内容文件，已直接建立关联' : '已关联到任务；任务为主档，归档时同步这个副本', 'ok')
        A['sop-file-edit'](null, f.id)
      },
      unlink: async () => {
        if (!confirm('解除与任务的关联？任务里的文件和这里的副本都保留，只是不再同步。')) return
        await api('/api/sop-card-files/' + f.id, { method: 'PATCH', apply: true, body: { link_task_id: '' } })
        await loadRisks(); toast('已解除关联', 'ok'); A['sop-file-edit'](null, f.id)
      },
      sync: async () => {
        const r = await api(`/api/tasks/${f.link_task_id}/sync-memo`, { method: 'POST', body: {}, apply: true })
        await loadRisks()
        toast(r.errors && r.errors.length ? `同步失败：${r.errors[0].error}` : `已同步 ${(r.updated || []).length} 个副本`, r.errors && r.errors.length ? 'err' : 'ok')
        A['sop-file-edit'](null, f.id)
      },
      goto: async () => {
        closeModal()
        S.tab = 'tasks'; S.current = f.link_task_id; S.detail = null
        await refresh()
      },
      open: async () => {
        const r = await api('/api/files/open', { method: 'POST', body: { path: f.stored_path, reveal: f.file_kind === 'dir' } })
        toast(r && r.mode === 'activated' ? '已切到已打开的窗口' : '已打开', 'ok')
      }
    })
  },

  'library-kind': (el, id) => {
    S.libraryKind = id || 'notice'
    S.libraryQuery = ''
    S.libraryPage = 1
    render()
  },
  'lib-page': (el, id) => {
    S.libraryPage = Math.max(1, Number(id) || 1)
    render()
  },
  'lib-edit': (el, id) => {
    const item = (S.library || []).find(x => x.id === id)
    if (!item) { toast('条目不存在', 'err'); return }
    openForm('编辑资料条目', [
      { key: 'title', label: '标题', default: item.title || '' },
      { key: 'number', label: '文号', default: item.number || '' },
      { key: 'year', label: '年份', default: item.year || '' },
      { key: 'tags', label: '标签', default: item.tags || '', placeholder: '逗号分隔，搜索会用到' },
      { key: 'summary', label: '摘要', default: item.summary || '', placeholder: '搜索会用到；写清关键词和用途' }
    ], async v => {
      await api('/api/library-items/' + id, { method: 'PATCH', body: v, apply: true })
      S.libraryPage = 1
      await loadRisks(); toast('资料条目已更新，搜索索引同步更新', 'ok')
    })
  },
  'lib-new': (el) => {
    const kind = (el && el.dataset && el.dataset.kind) || S.libraryKind || 'notice'
    openForm(kind === 'template' ? '登记模板' : '登记通知 / 资料', [
      { key: 'kind', label: '类型', type: 'select', default: kind, options: LIB_KINDS },
      { key: 'file_paths', label: '文件（可多选）', type: 'filepaths', default: '', placeholder: '选一个或多个文件；会复制到资料库',
        tip: '同一个模板的 Excel、Word、PDF 可以放在同一条目里。' },
      { key: 'title', label: '标题（留空用文件名）', default: '', placeholder: '如：关于印发《……》的通知' },
      { key: 'number', label: '文号', default: '', placeholder: '如：常工政〔2026〕88号' },
      { key: 'year', label: '年份', default: '', placeholder: '如：2026' },
      { key: 'tags', label: '标签', default: '', placeholder: '如：通知,奖助学金,研究生处' },
      { key: 'summary', label: '摘要', default: '', placeholder: '可选' },
      { key: 'move_original', label: '复制后把原件移入待清理（无任务归属时）', type: 'checkbox', default: true,
        tip: '源文件在任务文件夹/归档/资料库内时，系统自动只复制、不移动。' }
    ], async v => {
      const paths = splitPathLines(v.file_paths)
      if (!paths.length) throw new Error('请选择文件')
      const r = await api('/api/library-items', { method: 'POST', body: { ...v, file_paths: paths }, apply: true })
      S.libraryPage = 1
      await loadRisks()
      const moved = (r.moves || []).some(x => x && x.moved)
      toast(`已登记 ${(r.files || []).length || paths.length} 个文件${moved ? '；原件移入待清理' : '；原件保留原处'}`, 'ok')
    })
  },
  'lib-add-files': (el, id) => {
    const item = (S.library || []).find(x => x.id === id)
    if (!item) { toast('条目不存在', 'err'); return }
    openForm(`给「${item.title}」添加配套文件`, [
      { key: 'file_paths', label: '新增文件（可多选）', type: 'filepaths', default: '',
        tip: '和当前版本放在一起，不覆盖当前文件；适合 Excel + Word 这类配套材料。' },
      { key: 'note', label: '说明', default: '', placeholder: '如：配套 Word 模板' },
      { key: 'move_original', label: '复制后把原件移入待清理（无任务归属时）', type: 'checkbox', default: true }
    ], async v => {
      const paths = splitPathLines(v.file_paths)
      if (!paths.length) throw new Error('请选择文件')
      await api(`/api/library-items/${id}/files`, { method: 'POST', body: { ...v, file_paths: paths, companion: true }, apply: true })
      S.libraryPage = 1
      await loadRisks(); toast(`已加入 ${paths.length} 个配套文件`, 'ok')
    })
  },
  'lib-add-version': (el, id) => {
    const item = (S.library || []).find(x => x.id === id)
    if (!item) { toast('条目不存在', 'err'); return }
    openForm(`给「${item.title}」加新版本`, [
      { key: 'file_paths', label: '新版本文件（可多选）', type: 'filepaths', default: '',
        tip: '同一版本可以包含多个文件；旧版本会保留。' },
      { key: 'note', label: '版本说明', default: '', placeholder: '如：2027 年更新' },
      { key: 'move_original', label: '复制后把原件移入待清理（无任务归属时）', type: 'checkbox', default: true }
    ], async v => {
      const paths = splitPathLines(v.file_paths)
      if (!paths.length) throw new Error('请选择文件')
      await api(`/api/library-items/${id}/files`, { method: 'POST', body: { ...v, file_paths: paths }, apply: true })
      S.libraryPage = 1
      await loadRisks(); toast('新版本已加入，旧版本保留', 'ok')
    })
  },
  'lib-del': async (el, id) => {
    if (!confirm('停用这个资料条目？资料库里的副本文件会保留。')) return
    await api('/api/library-items/' + id, { method: 'DELETE', body: {}, apply: true })
    await loadRisks(); toast('资料条目已停用', 'ok')
  },
  'sop-edit': (el, id) => {
    const c = (S.sopCards || []).find(x => x.id === id)
    if (!c) { toast('卡片不存在', 'err'); return }
    openForm('编辑备忘卡', sopFormFields(c, { withFiles: false }), async v => {
      await api('/api/sop-cards/' + id, { method: 'PATCH', body: v, apply: true })
      await loadRisks(); toast('备忘卡已更新', 'ok')
    })
  },
  'sop-del': async (el, id) => {
    if (!confirm('删除这张备忘卡？只删卡片，不会删磁盘上的文件或文件夹。')) return
    await api('/api/sop-cards/' + id, { method: 'DELETE', body: {}, apply: true })
    await loadRisks(); toast('备忘卡已删除', 'ok')
  },

  'risk-new': () => openForm('记一个坑', [
    { key: 'title', label: '问题', default: '', placeholder: '如：双邮箱通知只发了第一个' },
    { key: 'symptom', label: '现象', default: '' },
    { key: 'root_cause', label: '根因', default: '' },
    { key: 'prevention', label: '防错要点（一行一条）', type: 'textarea', default: '',
      tip: '会显示在对应环节任务的「踩坑提醒」里。' },
    { key: 'keywords', label: '关键词', default: '', placeholder: '逗号分隔，如：三助一辅,岗位统计,医保退费',
      tip: '以后在任务里「从风险库添加」时可以按关键词搜到这条，不必记环节。' },
    { key: 'phase_code', label: '所属环节', type: 'select', default: 'deliver',
      options: ((S.meta.phase_catalog && S.meta.phase_catalog.phases) || []).map(p => ({ value: p.code, label: p.name })) },
    { key: 'auto_add', label: '自动加入同类环节的新任务', type: 'checkbox', default: 0,
      tip: '默认不勾选：新任务不会自动带出这条提醒；需要时可在任务里点「从风险库添加」。' }
  ], async v => {
    v.prevention_check_json = String(v.prevention || '').split(/\n+/).map(s => s.trim()).filter(Boolean)
    delete v.prevention
    await api('/api/risks', { method: 'POST', body: v, apply: true })
    await loadRisks(); toast('已记入风险库', 'ok')
  }),
  'risk-edit': (el, id) => {
    const r = (S.risks || []).find(x => x.id === id)
    if (!r) { toast('风险条目不存在', 'err'); return }
    const checks = jparse(r.prevention_check_json, [])
    openForm('编辑风险库条目', [
      { key: 'title', label: '问题', default: r.title || '' },
      { key: 'symptom', label: '现象', default: r.symptom || '' },
      { key: 'root_cause', label: '根因', default: r.root_cause || '' },
      { key: 'prevention', label: '防错要点（一行一条）', type: 'textarea',
        default: checks.map(x => typeof x === 'string' ? x : (x.label || x.name || '')).filter(Boolean).join('\n') },
      { key: 'keywords', label: '关键词', default: r.keywords || '', placeholder: '逗号分隔，如：三助一辅,岗位统计',
        tip: '任务里按关键词搜这条提醒用。' },
      { key: 'phase_code', label: '所属环节', type: 'select', default: r.phase_code || '',
        options: ((S.meta.phase_catalog && S.meta.phase_catalog.phases) || []).map(p => ({ value: p.code, label: p.name }))
          .concat([{ value: '', label: '通用 / 不挂环节' }]) },
      { key: 'auto_add', label: '自动加入同类环节的新任务', type: 'checkbox', default: !!r.auto_add,
        tip: '默认不勾选：以后新建的同类环节任务不会自动带出这条提醒。' }
    ], async v => {
      v.prevention_check_json = String(v.prevention || '').split(/\n+/).map(s => s.trim()).filter(Boolean)
      delete v.prevention
      await api('/api/risks/' + id, { method: 'PATCH', body: v, apply: true })
      await loadRisks(); toast('风险库条目已保存（已复制进任务的副本不会被改）', 'ok')
    })
  },
  'risk-del': async (el, id) => {
    if (!confirm('删除风险库这条？任务里已经复制过去的提醒不受影响。')) return
    await api('/api/risks/' + id, { method: 'DELETE', body: {}, apply: true })
    await loadRisks(); toast('风险库条目已删除', 'ok')
  },

  'del-row': async (el, id) => {
    if (!confirm('删除这一项？该操作会记入事件日志。')) return
    await api('/api/' + el.dataset.kind + '/' + id, { method: 'DELETE', body: {}, apply: true })
    await refresh(); toast('已删除', 'ok')
  },
  'probe-links': async () => { await refresh(); toast('已重新探测', 'ok') },

  // ---- M2b 工具台动作：工作台只管入口、全局记录与地址复制 ----
  'tools-reload': async () => { await loadTools(); toast('工具注册表已刷新', 'ok') },
  'tool-runs-reload': async () => { await loadTools(); toast('运行记录已刷新', 'ok') },
  'tool-runs-more': () => {
    S.toolRunLimit = S.toolRunLimit > 5 ? 5 : 9999
    render()
  },
  'tool-open': (el, id) => openToolModal(id),
  'tool-retry': (el, id) => {
    const run = (S.toolRuns || []).find(r => r.id === id)
    if (!run) return
    openToolModal(run.tool_id, id)
  },
  'tool-run-del': async (el, id) => {
    if (!confirm('删除这条运行记录？（磁盘上已产出的文件不会删除）')) return
    await api('/api/tool-runs/' + id, { method: 'DELETE', body: {}, apply: true })
    await loadTools(); toast('运行记录已删除', 'ok')
  },
  'copy-url': async el => {
    const ok = await copyText(el.dataset.url || '')
    toast(ok ? '地址已复制' : '复制失败，请手动选中地址文本', ok ? 'ok' : 'err')
  },

  // ---- M3 主数据动作 ----
  'data-reload': async () => { await loadData(); toast('主数据已刷新', 'ok') },
  // 结果中搜索：把词压进栈，后端按 AND 叠加；可逐个去掉
  'data-q-add': async () => {
    const el = $('#q2'); if (!el) return
    const v = String(el.value || '').trim()
    if (!v) { toast('先输入要在结果里收窄的词', 'warn'); return }
    S.d.qs = [...(S.d.qs || []).filter(x => x !== v), v]
    el.value = ''; S.d.page = 1; await loadData()
  },
  'data-q-del': async (el, id) => {
    S.d.qs = (S.d.qs || []).filter((_, i) => i !== Number(id))
    S.d.page = 1; await loadData()
  },
  'data-q-clear': async () => { S.d.qs = []; S.d.page = 1; await loadData() },
  'goto-check': async () => { S.tab = 'conflicts'; await loadConflicts() },
  'data-type': async (el, id) => {
    // 换类型时清掉搜索条件：给教师搜「26」只会得到空结果，容易误会
    S.d.entityType = id; S.d.viewResult = null; S.d.cols = []; S.d.page = 1
    S.d.q = ''; S.d.qs = []
    await loadData()
  },
  'data-page': async (el, id) => { S.d.page = Number(id) || 1; await loadData() },
  'data-page-size': async (el, id) => { S.d.pageSize = Number(id) || 0; S.d.page = 1; await loadData() },
  'view-page': async (el, id) => {
    if (!S.d.viewResult || !S.d.viewResult.view) return
    S.d.viewResult = await api(`/api/views/${S.d.viewResult.view.id}/run`,
      { method: 'POST', body: { page: Number(id) || 1, page_size: S.d.viewPageSize } })
    render()
  },
  'view-page-size': async (el, id) => {
    if (!S.d.viewResult || !S.d.viewResult.view) return
    S.d.viewPageSize = Number(id) || 0
    const body = S.d.viewPageSize > 0 ? { page: 1, page_size: S.d.viewPageSize } : { all: 1 }
    S.d.viewResult = await api(`/api/views/${S.d.viewResult.view.id}/run`, { method: 'POST', body })
    render()
  },
  'view-run': async (el, id) => {
    const body = S.d.viewPageSize > 0 ? { page: 1, page_size: S.d.viewPageSize } : { all: 1 }
    const r = await api(`/api/views/${id}/run`, { method: 'POST', body })
    r.view = (S.d.views || []).find(v => v.id === id) || { id, name: id }
    r.__back = null
    S.d.viewResult = r
    render()
  },
  // 统计表里点一个数字 → 直接列这几个人（分状态看名单，不用另外建一个视图）
  'pivot-cell': async (el) => {
    const ds = el.dataset
    const base = S.d.viewResult || {}
    const et = base.entity_type || S.d.entityType
    const parts = []
    if (ds.g && ds.gv) parts.push({ field: ds.g, op: ds.gv === '（未填）' ? 'is_empty' : 'eq', value: ds.gv })
    if (ds.s && ds.sv) parts.push({ field: ds.s, op: ds.sv === '__unknown__' ? 'is_empty' : 'eq', value: ds.sv })
    if (!parts.length) return
    const gKind = ds.g ? fieldDictKind(ds.g, et) : ''
    const kindOf = ds.s ? fieldDictKind(ds.s, et) : ''
    const gvLabel = ds.gv ? (gKind ? dictLabel(gKind, ds.gv) : ds.gv) : ''
    const svLabel = ds.sv && ds.sv !== '__unknown__' ? (kindOf ? dictLabel(kindOf, ds.sv) : ds.sv) : ''
    const label = [gvLabel, svLabel].filter(Boolean).join(' · ') || '名单'
    await runDrill(et, parts.length === 1 ? parts[0] : { all: parts }, '', label)
  },
  'view-back': async () => {
    const back = S.d.viewResult && S.d.viewResult.__back
    S.d.viewResult = back || null
    render()
  },
  // 总览卡片：点卡片看名单 / 删自建卡 / 新建自建卡
  'card-drill': async (el, id) => {
    const c = (S.d.cards || []).find(x => String(x.key) === String(id))
    if (!c || !c.drill) return
    await runDrill(c.drill.entity_type, c.drill.filters, c.drill.match_state, c.label)
  },
  'card-del': async (el, id) => {
    const c = (S.d.cards || []).find(x => String(x.id || x.key) === String(id))
    if (!c) return
    if (!confirm(`删除卡片「${c.label}」？（只删这张卡，不动任何数据）`)) return
    await api(`/api/stat-cards/${encodeURIComponent(id)}`, { method: 'DELETE', body: {}, apply: true })
    toast(`已删除卡片：${c.label}`, 'ok')
    await loadData()
  },
  'card-new': () => openCardBuilder(),
  'view-new': () => {
    const fields = ((S.d.entities || {}).fields || []).filter(f => f.filterable)
    const groupable = fields.filter(f => f.groupable)
    const dictOf = c => (fields.find(f => f.code === c) || {}).enum_dict || ''
    const labelOf = c => (fields.find(f => f.code === c) || {}).label || c
    const statusDict = STATUS_DICT[S.d.entityType] || ''
    // st 保存草稿：选字段会重建表单，重建后输入不丢
    const st = { name: '', kind: 'count', f_field: '', f_value: '', group_by: 'grade', split_by: '',
      columns: 'biz_key,display_name,college,status' }
    // 界面上的「分组计数」在库里是 kind='pivot'（views.kind 只有 filter / pivot 两种）。
    // 以前直接存 'count'，服务端 runView 不认识就掉进明细分支 —— 于是「新建统计」出来的是 292 人名单。
    const autoName = spec => spec.kind === 'pivot'
      ? `按${labelOf(spec.group_by)}分组`
      : (spec.filters ? `${labelOf(spec.filters.field)} 含「${spec.filters.value}」` : `全部${D_TYPES[S.d.entityType] || ''}`)

    const submit = async () => {
      const uiKind = st.kind
      const kind = uiKind === 'count' ? 'pivot' : 'filter'
      const spec = { entity_type: S.d.entityType, kind }
      if (kind === 'pivot') {
        spec.group_by = st.group_by || 'grade'
        if (st.split_by) spec.split_by = st.split_by
      } else {
        spec.columns = String(st.columns || '').split(',').map(s => s.trim()).filter(Boolean)
      }
      const val = String(st.f_value || '').trim()
      if (st.f_field && val) {
        const isEnum = !!dictOf(st.f_field)
        spec.filters = { field: st.f_field, op: isEnum ? 'eq' : 'contains', value: val }
      }
      const name = String(st.name || '').trim() || autoName(spec)
      const r = await api('/api/views', { method: 'POST',
        body: { name, entity_type: S.d.entityType, kind, spec }, apply: true })
      await loadData()
      await A['view-run'](null, r.view.id) // 建完立刻运行，不再「点了没反应」
      toast(`已创建并运行：${name}`, 'ok')
    }

    const build = () => {
      const dk = dictOf(st.f_field)
      const dictVals = dk ? (S.meta.dicts[dk] || []) : []
      const list = [
        { key: 'name', label: '名称（留空自动起名）', type: 'text', default: st.name,
          onChange: v => { st.name = v } },
        { key: 'kind', label: '要看什么', type: 'segmented', default: st.kind,
          options: [{ value: 'count', label: '分组计数', desc: '每类多少人' },
            { value: 'filter', label: '名单明细', desc: '列出具体的人' }],
          onChange: v => { st.kind = v; build() } },
        { key: 'f_field', label: '条件（可以不加）', type: 'select', default: st.f_field,
          options: [{ value: '', label: '（不加条件：全部）' }].concat(fields.map(f => ({
            value: f.code, label: f.has_data === 0 ? `${f.label}（暂无数据）` : f.label }))),
          onChange: v => { st.f_field = v; st.f_value = ''; build() } }
      ]
      if (st.f_field) {
        const noData = ((fields.find(f => f.code === st.f_field) || {}).has_data === 0)
        const tip = noData ? '⚠ 这个字段全库一条数据都没有（源表没这一列），筛出来一定是 0 条' : undefined
        if (dictVals.length) {
          list.push({ key: 'f_value', label: '条件值', type: 'select', default: st.f_value,
            options: [{ value: '', label: '（请选择）' }].concat(dictVals.map(d => ({ value: d.code, label: d.label }))),
            tip, onChange: v => { st.f_value = v } })
        } else {
          list.push({ key: 'f_value', label: '条件值', type: 'text', default: st.f_value,
            placeholder: '例如 电气工程（包含即算命中）', tip, onChange: v => { st.f_value = v } })
        }
      }
      if (st.kind === 'count') {
        const noData = ((fields.find(f => f.code === st.group_by) || {}).has_data === 0)
        list.push({ key: 'group_by', label: '按什么分组', type: 'select', default: st.group_by,
          options: (groupable.length ? groupable : fields).map(f => ({
            value: f.code, label: f.has_data === 0 ? `${f.label}（暂无数据）` : f.label })),
          tip: noData ? '⚠ 这个字段全库没有数据，分组只会得到「（未填）」一栏' : undefined,
          onChange: v => { st.group_by = v } })
        // 再拆一列：年级 / 学院的人数要能单独看出「在学 · 休学 · 未报到」
        const splitOpts = [{ value: '', label: '（不拆，只给总数）' }]
        if (statusDict) splitOpts.push({ value: 'status', label: '按状态拆列' })
        for (const f of fields) {
          if (f.code === 'status' || !f.enum_dict || !f.groupable) continue
          splitOpts.push({ value: f.code, label: `按${f.label}拆列` })
        }
        if (splitOpts.length > 1) {
          list.push({ key: 'split_by', label: '再拆一列（可以不加）', type: 'select', default: st.split_by,
            options: splitOpts,
            tip: '拆开后每行会分成几列（如在学 / 休学 / 未报到 / 退学），每个数字还能点开看名单',
            onChange: v => { st.split_by = v } })
        }
      } else {
        list.push({ key: 'columns', label: '要显示哪些列', type: 'text', default: st.columns,
          tip: '逗号分隔的字段代码，例如 biz_key,display_name,college,class_name,phone',
          onChange: v => { st.columns = v } })
      }
      openForm('新建统计 / 查询', list, submit)
    }
    build()
  },
  'stats-help': () => {
    openCustomModal('怎么加统计', `
      <h3>先分清两个地方</h3>
      <div class="hint">
        <b>主数据总览</b>：一张卡＝<b>一个精确数字</b>。回答「多少」。点卡片能看名单。<br>
        <b>一键查询与统计</b>：分组 + 拆列 + 名单。回答「怎么分布、是谁」。
      </div>
      <h3>要一个精确数字：＋ 新建总览统计</h3>
      <div class="hint">
        选对象（学生/教师/联培/账号）→ 选一层条件字段 → <b>下面会自动列出这个字段现在真实有的值</b>（带人数）→ 勾选。<br>
        不够精确就「＋ 再加一层条件」，层与层是「且」。例：<span class="mono">年级=2026</span> 且
        <span class="mono">学院=示例D学院</span> 且 <span class="mono">学费=未缴纳</span>。<br>
        保存后卡片立刻出现，右上角 × 可删（只删卡，不动数据）。
      </div>
      <h3>要看分布和名单：＋ 新建统计</h3>
      <div class="hint">
        · <b>分组计数</b>：按某字段分堆数人，可再选「再拆一列」（状态、医保等）→ 表里每行拆成几列，底部还有合计；<br>
        · <b>名单明细</b>：按条件列出具体的人。<br>
        建完会立刻跑一遍；表格里<b>每个数字都能点</b>，点开就是那批人的名单，上面有「← 返回统计」。
      </div>
      <h3>自己点还是说一句让我配</h3>
      <div class="hint">单条件、单分组、多层「且」—— 你自己点最快；要算比例（报到率/弃保率）、跨类型联合、
        按两个以上维度交叉 —— 说一句我来配。</div>`, {})
  },
  'goto-accounts': async () => { S.d.entityType = 'account'; S.d.cols = []; await loadData() },
  'entity-detail': async (el, id) => {
    const r = await api('/api/entities/' + id)
    const e = r.entity || {}, data = e.data || {}
    const fields = ((S.d.entities || {}).fields || [])
    const label = c => D_BASE[c] || (fields.find(f => f.code === c) || {}).label || c
    const rows = Object.entries(data).filter(([k]) => !k.startsWith('pending_'))
      .map(([k, v]) => `<tr><td>${esc(label(k))}</td><td>${esc(String(v).slice(0, 60))}</td></tr>`).join('')
    // 来源精简：按字段汇总，只给「几个文件 + 文件名」，明细折叠
    const byField = {}
    for (const s of (r.field_sources || [])) {
      const b = byField[s.field_code] || (byField[s.field_code] = { n: 0, files: new Set(), items: [] })
      b.n++; b.files.add(String(s.source_file || '（规则/人工）'))
      b.items.push(s)
    }
    const srcSummary = Object.entries(byField).map(([code, b]) => {
      const files = [...b.files]
      const shown = files.slice(0, 2).map(f => esc(f.replace(/^.*[/\\]/, ''))).join('、')
      const more = files.length > 2 ? ` 等 ${files.length} 个文件` : ''
      return `<tr><td>${esc(label(code))}</td><td>${b.n} 条</td>
        <td class="small">${shown}${more}</td></tr>`
    }).join('')
    const srcDetail = Object.entries(byField).map(([code, b]) => `<details class="src-det"><summary>${esc(label(code))} · ${b.n} 条来源明细</summary>
      <table class="grid"><thead><tr><th>值</th><th>文件</th><th>单元格</th></tr></thead><tbody>
      ${b.items.slice(0, 40).map(s => `<tr><td class="small">${esc(String(s.value).slice(0, 28))}</td>
        <td class="small">${esc(String(s.source_file || '').replace(/^.*[/\\]/, ''))}</td>
        <td class="small">${esc(s.source_cell || '')}</td></tr>`).join('')}</tbody></table></details>`).join('')
    openCustomModal(`实体详情 · ${e.display_name || e.biz_key}`, `
      <div class="hint">类型 ${esc(D_TYPES[e.type] || e.type)} · 学号/唯一键 <span class="mono">${esc(e.biz_key || '（无）')}</span>
        · 学院 ${esc(e.college || '—')} · 状态 ${esc(dictLabel('student_status', e.status) || '—')} · 匹配 ${esc(e.match_state)}</div>
      <h3>字段值</h3>
      <table class="grid"><thead><tr><th>字段</th><th>值</th></tr></thead><tbody>${rows || '<tr><td colspan="2" class="empty">无</td></tr>'}</tbody></table>
      <h3>字段来源（按字段汇总）</h3>
      <div class="hint">只显示「几个来源、来自哪几个文件」；要看每个单元格的来源，展开下面明细。</div>
      <table class="grid"><thead><tr><th>字段</th><th>来源条数</th><th>主要文件</th></tr></thead><tbody>${srcSummary || '<tr><td colspan="3" class="empty">无</td></tr>'}</tbody></table>
      <div class="src-det-wrap">${srcDetail}</div>
      <h3>联系方式</h3>
      <div class="hint">${(r.contacts || []).map(c => esc(`${c.kind}：${c.value}${c.label ? '（' + c.label + '）' : ''}`)).join('　') || '无'}</div>`, {})
  },
  'match-resolve': (el, id) => {
    const e = (S.d.pending || []).find(x => x.id === id) || {}
    openForm('裁决待匹配记录 · 指定学号', [
      { key: 'info', type: 'static', label: '记录', default: `${e.display_name || ''} · ${(e.data || {}).pending_reason || '待匹配'}` },
      { key: 'biz_key', label: '学号 / 唯一键', type: 'text', placeholder: '填写该记录应归属的学号', tip: '目标学号已存在 → 合并字段并删除占位；不存在 → 直接补齐学号转 confirmed。AI 不得代选。' }
    ], async v => {
      if (!String(v.biz_key || '').trim()) { toast('必须填学号', 'err'); return }
      await api('/api/entities/resolve-match', { method: 'POST', body: { id, biz_key: v.biz_key }, apply: true })
      await loadData(); toast('已裁决并转正', 'ok')
    })
  },
  'import-preview': async () => {
    S.d.preview = await api('/api/import/preview')
    render()
    toast(`预览完成：${S.d.preview.summary.records} 条记录，还没导入`, 'ok')
  },
  'import-apply': async () => {
    if (!confirm('确认应用这一批导入？\n只有本次确认才写主库；inbox 原表始终只读；歧义仍进待匹配区。')) return
    const r = await api('/api/import/apply', { method: 'POST', body: {}, apply: true })
    await loadData(); toast(`已导入：${r.entities_created} 个实体 / ${r.field_sources_created} 条字段来源`, 'ok')
  },
  'import-rollback': (el, id) => {
    const last = (S.d.batches || []).find(b => b.state === 'applied') || {}
    openForm('整批回滚', [
      { key: 'info', type: 'static', label: '说明', default: '按快照恢复实体、删除本批新建记录、批次标记 rolled_back；inbox 原表不受影响。' },
      { key: 'run_id', label: 'run_id', type: 'text', default: last.operator || '', tip: '默认取最近一次应用的批次' }
    ], async v => {
      if (!String(v.run_id || '').trim()) { toast('需要 run_id', 'err'); return }
      await api('/api/import/rollback', { method: 'POST', body: { run_id: v.run_id }, apply: true })
      await loadData(); toast('已整批回滚', 'ok')
    })
  },
  'import-reset': async () => {
    if (!confirm('⚠️ 清空全部 M3 主数据（实体 / 字段来源 / 联系方式 / 候选 / 凭证 / 批次），用于初始导入重来。\n任务、视图、字段注册表、inbox 原表均不动。确定？')) return
    if (!confirm('再确认一次：该操作不可逆（可用干净备份恢复）。继续？')) return
    await api('/api/import/reset', { method: 'POST', body: {}, apply: true })
    await loadData(); toast('已清空主数据，可重新导入', 'ok')
  },
  'mirror-generate': async () => {
    try {
      const r = await api('/api/mirror/generate', { method: 'POST', body: {}, apply: true })
      await loadData(); toast(`镜像已按工作台重建：${r.rows} 行（旧镜像存 history/）`, 'ok')
    } catch (e) {
      toast(e.message || '镜像生成失败', 'warn')
    }
  },
  'mirror-check': async () => {
    const r = await api('/api/mirror/check')
    S.d.mirror = r; render()
    toast(r.changed ? `发现 ${(r.diffs || []).length} 处差异，可点「逐项写入」` : '镜像与工作台一致', r.changed ? 'warn' : 'ok')
  },
  'mirror-reconcile': async () => {
    const r = await api('/api/mirror/check')
    const diffs = r.diffs || []
    if (!diffs.length) { toast('没有需要裁决的差异', 'ok'); return }
    const hasDelete = diffs.some(x => x.row_action === 'delete')
    openCustomModal('镜像差异 · 逐项勾选', `
      <div class="hint">只应用你勾选且选择「以镜像为准」的项；未勾选保持现状，被丢弃的手工改动可从 history/ 回溯。
        ${hasDelete ? '<br><b>注意：</b>「整行」表示你在镜像里删掉了这一行。勾选并应用＝从工作台彻底删除该实体（会连带清理字段来源/联系方式），刷新镜像后不会再补回来。' : ''}</div>
      <table class="grid"><thead><tr><th>勾选</th><th>姓名 / 学号</th><th>字段</th><th>工作台</th><th>镜像</th></tr></thead><tbody>
      ${diffs.slice(0, 60).map((x, i) => `<tr>
        <td><input type="checkbox" data-mcheck="${i}" data-type="${esc(x.type || 'student')}" data-biz="${esc(x.biz_key)}" data-field="${esc(x.field)}" data-action="${esc(x.row_action || '')}" data-value="${esc(x.mirror_value)}"></td>
        <td>${esc(x.name)}<div class="u">${esc(x.biz_key)}</div></td><td>${esc(x.label)}${x.row_action === 'delete' ? ' <span class="badge warn">整行删除</span>' : ''}</td>
        <td class="small">${esc(String(x.db_value).slice(0, 20))}</td><td class="small">${esc(String(x.mirror_value).slice(0, 20))}</td></tr>`).join('')}
      </tbody></table>`, {
      'apply-reconcile': async () => {
        const picks = [...document.querySelectorAll('[data-mcheck]:checked')].map(el => ({
          type: el.dataset.type, biz_key: el.dataset.biz, field: el.dataset.field,
          row_action: el.dataset.action || '', value: el.dataset.value, decision: 'mirror'
        }))
        if (!picks.length) { toast('没有勾选项', 'warn'); return }
        const out = await api('/api/mirror/reconcile', { method: 'POST', body: { selections: picks }, apply: true })
        closeModal(); await loadData(); toast(`已对齐 ${out.applied} 项，其余保持现状`, 'ok')
      }
    })
    // 追加一个应用按钮（openCustomModal 的 cancel 是「关闭」）
    const box = $('#modal-fields')
    const btn = document.createElement('button')
    btn.className = 'btn sm primary'; btn.dataset.mact = 'apply-reconcile'
    btn.textContent = '应用勾选项'
    box.insertBefore(btn, box.firstChild)
  },
  'candidate-accept': async (el, id) => {
    await api(`/api/entity-candidates/${id}/decide`, { method: 'POST', body: { state: 'accepted' }, apply: true })
    await loadData(); await loadConflicts(); toast('候选已确认', 'ok')
  },
  // M4c：候选必须落到具体某人的具体字段 —— 只改状态不算完成
  'cand-assign': async (el, id) => {
    // 列表是从 S.conflicts 渲染的，查也要查同一份，否则「列表还在、数据已刷新」必然错位
    const cg = ((S.conflicts || {}).groups || []).find(g => g.key === 'candidate') || { items: [] }
    const cd = (cg.items || []).find(x => x.id === id) || (S.d.candidates || []).find(x => x.id === id)
    if (!cd) { toast('这条候选已经被处理过了，刷新一下就好', 'err'); return }
    const fieldSets = {}
    for (const t of ['student', 'teacher', 'joint']) {
      try {
        const en = await api(`/api/entities?entity_type=${encodeURIComponent(t)}&limit=1`)
        fieldSets[t] = (en.fields || []).map(f => ({ value: f.code, label: `${f.label || f.code}（${f.code}）` }))
      } catch { fieldSets[t] = [] }
    }
    const fieldOpts = t => fieldSets[t] && fieldSets[t].length
      ? fieldSets[t] : [{ value: 'phone', label: '手机（phone）' }]
    const initFields = fieldOpts('teacher')
    const initField = initFields.some(f => f.value === 'phone') ? 'phone' : initFields[0].value
    openForm('把候选挂到某个人身上', [
      { key: 'info', type: 'static', label: '候选值', default: `${cd.candidate_type} · ${cd.value}` },
      { key: 'src', type: 'static', label: '来自', default: String(cd.source_ref || cd.source_type || '') },
      { key: 'type', label: '挂给哪一类', type: 'select', default: 'teacher',
        options: Object.entries(D_TYPES).filter(([k]) => k !== 'account').map(([k, n]) => ({ value: k, label: n })),
        onChange: (value, root) => {
          const sel = root.querySelector('[data-k="field"]')
          if (!sel) return
          const fs = fieldOpts(value)
          sel.innerHTML = fs.map(f => `<option value="${esc(f.value)}">${esc(f.label)}</option>`).join('')
          sel.value = fs.some(f => f.value === 'phone') ? 'phone' : fs[0].value
        } },
      { key: 'biz_key', label: '唯一键 / 姓名', type: 'text', placeholder: '学生填学号；教师填姓名（如 宋杨 / 宋杨-2）',
        tip: '按唯一键精确匹配；不确定就先到「主数据」搜一下再回来' },
      { key: 'field', label: '写到哪个字段', type: 'select', default: initField, options: initFields,
        tip: '字段候选随上面的「挂给哪一类」自动切换；只显示该类型已注册的字段' },
      { key: 'value', label: '值（可改）', type: 'text', default: String(cd.value || '') }
    ], async v => {
      const key = String(v.biz_key || '').trim()
      if (!key) { toast('必须填唯一键，否则不知道挂给谁', 'err'); return }
      await api(`/api/entity-candidates/${id}/assign`, { method: 'POST',
        body: { type: v.type, biz_key: key, field_code: v.field, value: v.value }, apply: true })
      await loadData(); await loadConflicts()
      toast('已写入该实体的字段，并留下来源记录', 'ok')
    })
  },
  // M4c：字段冲突裁决 —— 写回选定值并移入「已处理」（旧实现只 PATCH，冲突永远不走）
  'field-decide': (el, i) => {
    const g = ((S.conflicts || {}).groups || []).find(x => x.key === 'field')
    const x = ((g && g.items) || [])[Number(i)]
    if (!x) { toast('记录已刷新，请重新核对', 'err'); return }
    const vals = [...new Set([x.current, ...String(x.values || '').split(',')].map(s => String(s).trim()).filter(Boolean))]
    openForm('裁决字段冲突 · 保留哪个值', [
      { key: 'info', type: 'static', label: '对象', default: `${x.name} · ${x.biz_key} · ${x.field}` },
      { key: 'value', label: '保留', type: 'select', default: String(x.current || ''),
        options: vals.map(v => ({ value: v, label: v })) },
      { key: 'keep_other', label: '其他值怎么处理', type: 'select', default: 'leave',
        options: [{ value: 'leave', label: '只留痕（推荐）' }, { value: 'locked', label: '锁定，以后导入不覆盖' }] }
    ], async v => {
      const r = await api('/api/conflicts/field/decide', { method: 'POST',
        body: { entity_id: x.entity_id, field_code: x.field, value: v.value, keep_other: v.keep_other }, apply: true })
      await loadData(); await loadConflicts()
      toast(`已保留「${r.kept}」，这组移入「已处理」`, 'ok')
    })
  },
  // M4d：这组冲突不值得管 —— 记清单，不再提示（不删数据）
  'field-ignore': async (el, i) => {
    const g = ((S.conflicts || {}).groups || []).find(x => x.key === 'field')
    const x = ((g && g.items) || [])[Number(i)]
    if (!x) { toast('记录已刷新，请重新核对', 'err'); return }
    await api('/api/review/ignore', { method: 'POST', apply: true,
      body: { kind: 'field', entity_id: x.entity_id, field_code: x.field,
        label: `${x.name || x.biz_key} · ${x.field}`, note: '保留现值，不再提示' } })
    await loadData(); await loadConflicts()
    toast('已忽略，移到「已处理」；值以后再变会自动回来', 'ok')
  },
  // M4d：同名但不是两个人 —— 记清单，避免反复出现
  'dup-ignore': async (el, id) => {
    const x = (S.d.dups || []).find(v => v.entity_id === id) ||
      (((S.conflicts || {}).groups || []).find(g => g.key === 'dup') || { items: [] }).items.find(v => v.entity_id === id)
    if (!x) { toast('记录已刷新，请重新核对', 'err'); return }
    await api('/api/review/ignore', { method: 'POST', apply: true,
      body: { kind: 'dup', entity_id: id, label: x.name,
        note: `判定是同一个人（${x.fields.map(f => f.field).join('/')} 只是写法不同）` } })
    await loadData(); await loadConflicts()
    toast(`已忽略「${x.name}」，以后不再提示（可在「已处理」恢复）`, 'ok')
  },
  'ignore-restore': async (el, id) => {
    // 必须带 body（哪怕是空对象）：服务端靠 body.dry_run=false 认定这是「真执行」
    await api(`/api/review/ignores/${id}`, { method: 'DELETE', body: {}, apply: true })
    await loadData(); await loadConflicts()
    toast('已恢复，重新回到清单', 'ok')
  },
  'ignore-more': () => { S.ignoreLimit = S.ignoreLimit > 10 ? 10 : 9999; render() },
  'ignore-delete': async (el, id) => {
    if (!confirm('彻底删除这条「已处理 / 已忽略」记录？\n它不会再出现在清单里，也不会因为恢复而重新挂回来。原始数据不会被删除。')) return
    await api(`/api/review/ignores/${id}`, { method: 'DELETE', body: { purge: true }, apply: true })
    await loadData(); await loadConflicts()
    toast('已彻底删除，不再展示', 'ok')
  },
  // M4c：同名两人拆分（名字加 -1/-2 后缀变成唯一键）
  'dup-split': (el, id) => {
    const x = (S.d.dups || []).find(v => v.entity_id === id)
    if (!x) { toast('记录已刷新，请重新核对', 'err'); return }
    const primary = x.fields[0]
    const others = x.fields.slice(1)
    const base = String(x.name || '').replace(/-\d+$/, '')
    const rows = primary.values.map((v, i) => `<tr>
      <td><b>${esc(v)}</b></td>
      <td><input class="pub" data-dup-name="${i}" value="${esc(base + '-' + (i + 1))}" style="width:110px"></td>
      ${others.map(f => `<td><select class="pub" data-dup-f="${esc(f.field)}" data-i="${i}">
        <option value="">（空）</option>
        ${f.values.map(vv => `<option value="${esc(vv)}">${esc(vv)}</option>`).join('')}
      </select></td>`).join('')}
    </tr>`).join('')
    openCustomModal(`拆成两人 · ${x.name}`, `
      <div class="hint">同名不同人：${esc(x.name)}。按「${esc(primary.field)}」的取值先分组，
        其余冲突字段可以逐组指定。名字加了后缀就变成唯一键，以后再导入「${esc(base)}」会进待匹配让你确认，不会乱并。</div>
      <table class="grid"><thead><tr><th>${esc(primary.field)}</th><th>改名（唯一键）</th>
        ${others.map(f => `<th>${esc(f.field)}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table>`, {
      'apply-split': async () => {
        const names = [...document.querySelectorAll('[data-dup-name]')].map(el => String(el.value || '').trim())
        if (names.some(n => !n)) { toast('每组都要有名字', 'err'); return }
        if (new Set(names).size !== names.length) { toast('名字不能重复', 'err'); return }
        const groups = primary.values.map((v, i) => {
          const values = { [primary.field]: v }
          for (const f of others) {
            const s = document.querySelector(`[data-dup-f="${f.field}"][data-i="${i}"]`)
            if (s && s.value) values[f.field] = s.value
          }
          return { name: names[i], values }
        })
        const out = await api(`/api/entities/${id}/split`, { method: 'POST', body: { groups }, apply: true })
        closeModal(); await loadData(); await loadConflicts()
        toast(`已拆成 ${out.ids.length} 个：${out.names.join('、')}（挪动来源 ${out.moved_sources} 条）`, 'ok')
      }
    })
    const box = $('#modal-fields')
    const btn = document.createElement('button')
    btn.className = 'btn sm primary'; btn.dataset.mact = 'apply-split'
    btn.textContent = '确认拆成两人'
    box.insertBefore(btn, box.firstChild)
  },
  'candidate-reject': async (el, id) => {
    await api(`/api/entity-candidates/${id}/decide`, { method: 'POST', body: { state: 'rejected' }, apply: true })
    await loadData(); await loadConflicts(); toast('候选已忽略', 'ok')
  },

  backup: async () => {
    const r = await api('/api/backup', { method: 'POST', body: { reason: 'ui' } })
    toast(`已备份整库：${r.name}（${Math.round((r.size || 0) / 1024)} KB）`, 'ok')
  },
  // W20：运行日志统计 / 清理。scope=app|tool|run|all，keep_days 来自页面上的下拉框
  'logs-stat': async () => { await loadLogs(); toast('已重新统计', 'ok') },
  'logs-clean': async (el, scope) => {
    const sel = document.querySelector('#log-keep')
    const keep = sel ? Number(sel.value) : Number(S.logKeepDays || 7)
    S.logKeepDays = keep
    const name = ({ app: '工作台 / 监听日志', tool: '工具日志', run: '工具运行记录', all: '全部日志' })[scope] || scope
    const when = keep > 0 ? `早于最近 ${keep} 天的部分` : '全部内容'
    if (!confirm(`清理${name}：删除${when}。\n正在写的那几个 .log 只会清空内容、文件保留。任务、文件、归档数据不受影响。`)) return
    const r = await api('/api/logs/clean', { method: 'POST', apply: true, body: { scope, keep_days: keep } })
    const mb = Math.round((r.freed || 0) / 1024)
    await loadLogs()
    toast(`已清理 ${r.files || 0} 个日志文件，释放约 ${mb >= 1024 ? (mb / 1024).toFixed(1) + ' MB' : mb + ' KB'}`, 'ok')
  },
  'pick-path': (el) => {
    openPathPicker(p => {
      const inp = $('#modal-fields').querySelector(`[data-k="${el.dataset.key}"]`)
      if (inp) inp.value = p
    }, { allowDir: el.dataset.allowDir === '1' })
  }
}

$('#nav').addEventListener('click', async e => {
  const b = e.target.closest('[data-tab]'); if (!b) return
  S.tab = b.dataset.tab
  if (S.tab === 'sop') await loadRisks()
  else if (S.tab === 'archive' && S.archives === null) await loadArchives()
  else if (S.tab === 'calendar') await loadCalendar()
  else if (S.tab === 'tools') await loadTools()
  else if (S.tab === 'data') await loadData()
  else if (S.tab === 'conflicts') await loadConflicts()
  else if (S.tab === 'logs') await loadLogs()
  else render()
})
// M2b：工具表单状态已归独立页，主界面不再监听 data-tk
$('#main').addEventListener('click', async e => {
  const el = e.target.closest('[data-act]'); if (!el) return
  const fn = A[el.dataset.act]
  if (!fn) return
  try { await fn(el, el.dataset.id) } catch (err) { toast(err.message, 'err') }
})
// 「在结果中搜索」回车即叠加（不用点按钮）；主搜索框回车也直接搜
$('#main').addEventListener('keydown', async e => {
  if (e.key !== 'Enter') return
  const el = e.target
  if (!el || !el.id) return
  if (el.id === 'q1') {
    e.preventDefault()
    S.d.q = el.value; S.d.page = 1
    try { await loadData() } catch (err) { toast(err.message, 'err') }
  }
  if (el.id === 'q2') { e.preventDefault(); try { await A['data-q-add']() } catch (err) { toast(err.message, 'err') } }
})
$('#main').addEventListener('change', async e => {
  const el = e.target.closest('[data-change]'); if (!el) return
  const id = el.dataset.id, kind = el.dataset.change
  if (kind === 'data-q') { S.d.q = el.value; await loadData(); return }
  if (kind === 'archive-query') {
    S.archiveQuery = el.value.trim(); S.archiveLimit = 10; S.archivePage = 1; render(); return
  }
  if (kind === 'file-limit') {
    S.fileLimit = Number(el.value) || 10
    S.filePage = 1
    render(); return
  }
  if (kind === 'archive-page-size') {
    S.archiveLimit = Number(el.value) || 10
    S.archivePage = 1
    render(); return
  }
  if (kind === 'library-kind') {
    S.libraryKind = el.dataset.id || 'notice'; S.libraryQuery = ''; S.libraryPage = 1; render(); return
  }
  if (kind === 'data-col') {
    S.d.cols = el.checked ? [...S.d.cols, id] : S.d.cols.filter(c => c !== id)
    render(); return
  }
  if (kind === 'close-mode') { S.closeMode = el.value; S.closePreview = null; render(); return }
  if (kind === 'close-target') { S.closeTarget = el.value; return }
  if (kind === 'close-target-q') { S.closeTargetQuery = el.value.trim(); render(); return }
  if (kind === 'cal-range') { S.calRange = el.value; await loadCalendar(); return }
  if (kind === 'cal-from') { S.calFrom = el.value; await loadCalendar(); return }
  if (kind === 'cal-to') { S.calTo = el.value; await loadCalendar(); return }
  let url, payload
  if (kind === 'college-selected') { url = '/api/colleges/'; payload = { selected: el.checked ? 1 : 0 } }
  else if (kind === 'file-version') { url = '/api/file-refs/'; payload = { version_tag: el.value } }
  else if (kind === 'file-archive') { url = '/api/file-refs/'; payload = { selected_for_archive: el.checked ? 1 : 0 } }
  else return
  try {
    await api(url + id, { method: 'PATCH', body: payload, apply: true })
    if (kind.startsWith('file-') && S.archivePreview) S.archivePreview = null
    await refresh(); toast('已更新', 'ok')
  } catch (err) { toast(err.message, 'err') }
})
// 资料库 / 备忘卡搜索，以及风险库条目筛选：只更新列表，不整页重渲染，避免输入框失焦。
document.addEventListener('input', e => {
  const id = e.target && e.target.id
  if (id === 'lib-search') {
    S.libraryQuery = e.target.value || ''
    S.libraryPage = 1
    const box = document.querySelector('#lib-list')
    if (box) box.innerHTML = libraryItemsHtml()
    return
  }
  if (id === 'sop-search') {
    S.sopQuery = e.target.value || ''
    const box = document.querySelector('#sop-grid-box')
    if (box) box.innerHTML = sopCardsHtml()
    const hit = document.querySelector('#sop-hit')
    const q = String(S.sopQuery).trim()
    if (hit) {
      const n = (S.sopCards || []).filter(c => sopCardMatches(c, q)).length
      hit.textContent = q ? `命中 ${n}/${(S.sopCards || []).length}` : `${(S.sopCards || []).length} 张`
      hit.className = 'badge sop-hit ' + (q && n < (S.sopCards || []).length ? 'warn' : 'gray')
    }
    return
  }
  if (id === 'risk-q') { filterRiskPick(e.target.value); return }
})
/** 风险库挑选：用显示/隐藏做筛选，勾选状态不会因为重渲染丢掉 */
function filterRiskPick(q) {
  const kw = String(q || '').trim().toLowerCase()
  S.riskPickQuery = q || ''
  let n = 0
  for (const row of document.querySelectorAll('#risk-list .risk-pick')) {
    const hay = row.dataset.hay || ''
    const show = !kw || hay.includes(kw)
    row.classList.toggle('hidden', !show)
    if (show) n++
  }
  const cnt = document.querySelector('#risk-pick-count')
  if (cnt) cnt.textContent = kw ? `匹配 ${n} 条` : `共 ${n} 条`
  const empty = document.querySelector('#risk-pick-empty')
  if (empty) empty.classList.toggle('hidden', n > 0)
}
$('.top-actions').addEventListener('click', async e => {
  const b = e.target.closest('[data-top]'); if (!b) return
  try {
    if (b.dataset.top === 'refresh') { await refresh(); toast('已刷新', 'ok') }
    if (b.dataset.top === 'backup') { const r = await api('/api/backup', { method: 'POST', body: { reason: 'top' } }); toast('备份：' + r.name, 'ok') }
  } catch (err) { toast(err.message, 'err') }
})

refresh().catch(e => { $('#main').innerHTML = `<div class="card"><b>加载失败</b><div class="hint">${esc(e.message)}</div></div>` })
