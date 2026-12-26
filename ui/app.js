'use strict'
const byId = id => document.getElementById(id)
const token = document.querySelector('meta[name="service-token"]').content
const query = new URLSearchParams(location.search)
document.documentElement.dataset.theme = query.get('theme') || (matchMedia('(prefers-color-scheme:dark)').matches ? 'dark' : 'light')
const make = (tag, text = '', className = '') => {
  const node = document.createElement(tag)
  node.textContent = text
  node.className = className
  return node
}
const selected = new Map()
const catalog = new Map()
let current, examples = [], sample = 0, only = false, writing = false, dirty = false, timer, refreshBusy = false
const times = ['start', 'end', 'lunchStart', 'lunchEnd']

async function api(path, values = {}) {
  const response = await fetch(new URL(`api/${path}`, location.href), {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Keepalive-Token': token },
    credentials: 'omit', body: JSON.stringify(values), signal: AbortSignal.timeout(16_000),
  }).catch(() => { throw new Error('无法连接本地保活服务，请检查 Magpie 是否正在运行。') })
  const result = await response.json()
  if (!response.ok) throw new Error(result.error || '请求失败，请重新载入。')
  return result
}

function report(error) {
  byId('errorText').textContent = error?.message || ''
  byId('error').hidden = !error
  if (error) byId('error').scrollIntoView({ block: 'nearest' })
}

function toast(message) {
  clearTimeout(timer)
  byId('toast').textContent = message
  byId('toast').hidden = false
  timer = setTimeout(() => { byId('toast').hidden = true }, 2700)
}

function selectBox(label, items, chosen, change) {
  const box = make('select')
  box.setAttribute('aria-label', label)
  if (!items.some(i => i.id === chosen)) box.add(new Option('所选项不可用，请重选', ''))
  for (const item of items) box.add(new Option(item.label, item.id))
  box.value = items.some(i => i.id === chosen) ? chosen : ''
  box.disabled = !items.length
  box.onchange = () => { if (box.value) change(box.value) }
  return box
}

function firstChoice(p, account = p.accounts[0]) {
  return { provider: p.id, account: account.id, model: account.models[0].id }
}

function providerRow(p) {
  const target = selected.get(p.id)
  const section = make('div', '', `item ${target ? 'chosen' : p.reason ? 'unavailable' : ''}`)
  const label = make('label')
  const box = make('input')
  box.type = 'checkbox'
  box.checked = !!target
  box.disabled = !!p.reason && !target
  box.setAttribute('aria-label', p.name)
  box.onchange = () => {
    if (box.checked) selected.set(p.id, firstChoice(p))
    else selected.delete(p.id)
    changed()
    if (only && !box.checked) return renderProviders()
    const replacement = providerRow(p)
    section.replaceWith(replacement)
    replacement.querySelector('input').focus({ preventScroll: true })
  }
  const identity = make('span', '', 'identity')
  identity.append(make('strong', p.name))
  if (p.id !== p.name) identity.append(make('span', p.id, 'secondary'))
  const count = p.accounts.length > 1 ? `${p.accounts.length} 个账号` : `${p.accounts[0]?.models.length || 0} 个模型`
  label.append(box, identity, make('span', p.reason || count, 'info'))
  section.append(label)
  if (target) {
    const pickers = make('div', '', 'pickers')
    const account = p.accounts.find(a => a.id === target.account)
    if (p.accounts.length > 1 || !account) {
      pickers.append(selectBox(`${p.name} 的账号`, p.accounts, target.account, id => {
        selected.set(p.id, firstChoice(p, p.accounts.find(a => a.id === id)))
        const replacement = providerRow(p)
        section.replaceWith(replacement)
        replacement.querySelector('select').focus({ preventScroll: true })
        changed()
      }))
    }
    if (account) {
      const models = account.models.map(m => ({ id: m.id, label: m.id.slice(p.id.length + 1) }))
      const model = selectBox(`${p.name} 的模型`, models, target.model, id => {
        target.model = id
        model.title = id
        changed()
      })
      model.title = target.model
      if (models.length > 20) {
        const filter = make('input')
        filter.type = 'search'
        filter.placeholder = `在 ${models.length} 个模型中搜索`
        filter.setAttribute('aria-label', `搜索 ${p.name} 的模型`)
        const hint = make('p', '', 'secondary')
        hint.hidden = true
        filter.oninput = () => {
          const term = filter.value.trim().toLowerCase()
          const matches = models.filter(m => m.label.toLowerCase().includes(term))
          const value = models.find(m => m.id === target.model)
          model.replaceChildren()
          if (!value) model.add(new Option('所选项不可用，请重选', ''))
          else if (!matches.includes(value)) model.add(new Option(`当前 · ${value.label}`, value.id))
          for (const m of matches) model.add(new Option(m.label, m.id))
          model.value = value?.id || ''
          hint.hidden = !term
          hint.textContent = matches.length ? `找到 ${matches.length} 个模型，请在下方选择。` : '没有匹配项，当前选择已保留。'
        }
        pickers.append(filter, hint)
      }
      pickers.append(model)
    } else pickers.append(make('p', '原账号已不可用，请重选或取消勾选。', 'issue fine'))
    section.append(pickers)
  }
  return section
}

function renderProviders() {
  const list = byId('providers')
  const filter = byId('search').value.toLowerCase().trim()
  const rows = [...catalog.values()]
  for (const id of selected.keys()) if (!catalog.has(id)) rows.unshift({ id, name: id, reason: '目录中未找到', accounts: [] })
  const matches = rows.filter(p => (!only || selected.has(p.id)) && `${p.name} ${p.id}`.toLowerCase().includes(filter))
  list.replaceChildren(...matches.map(providerRow))
  if (!matches.length) list.append(make('p', filter ? '没有匹配项，请更换搜索词。' : only ? '还没有勾选供应商。' : '请先在 Magpie 添加供应商和模型，再刷新。', 'empty'))
  const available = rows.filter(p => !p.reason).length
  byId('catalogNote').textContent = `Magpie 中有 ${available} 家可选。请核对所选模型和费用。若没有文本模型，请先在供应商页面获取模型，再刷新。`
}

function showExample() {
  byId('example').textContent = examples[sample] || '正在读取示例…'
  byId('promptNote').textContent = `共 ${examples.length} 条内置短问题，避开最近使用的 ${Math.floor(examples.length * .75)} 条。每次最多请求 48 个输出令牌。`
}

async function loadProviders() {
  byId('refresh').disabled = true
  byId('providers').setAttribute('aria-busy', 'true')
  try {
    const result = await api('catalog')
    catalog.clear()
    for (const p of result.providers) catalog.set(p.id, p)
    examples = result.prompts
    renderProviders()
    showExample()
    report(null)
  } catch (error) {
    byId('catalogNote').textContent = '目录读取失败，请点击搜索框右侧的刷新按钮重试。'
    report(error)
  } finally {
    byId('providers').removeAttribute('aria-busy')
    byId('refresh').disabled = false
    summary()
  }
}

function draft(enabled) {
  return {
    enabled, targets: [...selected.values()],
    days: [...byId('days').children].filter(b => b.ariaPressed === 'true').map(b => Number(b.value)),
    start: byId('start').value, end: byId('end').value,
    lunch: byId('rest').checked ? [byId('lunchStart').value, byId('lunchEnd').value] : null,
    min: Number(byId('min').value), max: Number(byId('max').value),
  }
}

function drawHours() {
  const chart = byId('hours')
  const c = draft(false)
  chart.replaceChildren()
  for (let i = 0; i < 96; i++) {
    const time = `${String(Math.floor(i / 4)).padStart(2, '0')}:${String(i % 4 * 15).padStart(2, '0')}`
    const tick = document.createElementNS('http://www.w3.org/2000/svg', 'rect')
    const active = time >= c.start && time < c.end && (!c.lunch || time < c.lunch[0] || time >= c.lunch[1])
    const height = i % 4 === 0 ? 16 : 10
    for (const [k, v] of Object.entries({ x: i * (397 / 95), width: 2.5, height, y: 16 - height, rx: 1, class: active ? 'work' : '' })) tick.setAttribute(k, v)
    chart.append(tick)
  }
}

function summary() {
  const live = current.config.enabled
  const history = !byId('history').hidden
  const config = history ? current.config : draft(live)
  const n = config.targets.length
  const next = current.plans.flatMap(p => p.pending).sort()[0]
  const nextLabel = next ? `今天下次执行时间为 ${next}` : '今天没有待执行的请求'
  const times = config.min === config.max ? `${config.min * n}` : `${config.min * n}～${config.max * n}`
  byId('mode').textContent = live ? '已启用' : '已暂停'
  byId('mode').classList.toggle('on', live)
  byId('selected').textContent = `已选 ${selected.size} 家`
  byId('total').textContent = n ? `${n} 家供应商，每个执行日共 ${times} 次` : '尚未选择供应商'
  byId('notice').textContent = live && !n ? '要清空全部供应商，请先暂停保活。' : dirty && !history ? (live ? '更改尚未保存，仍按原计划执行。' : '更改尚未保存。') : live ? nextLabel : '已暂停，保存设置不会发送请求。'
  byId('enable').hidden = live || history
  byId('enable').disabled = writing || !n || !catalog.size
  byId('save').hidden = history
  byId('save').textContent = live ? '保存更改' : '保存设置'
  byId('save').classList.toggle('primary', live)
  byId('save').disabled = writing || !dirty || (live && !n)
  byId('pause').hidden = !live
  byId('pause').disabled = writing
}

function changed() {
  dirty = true
  report(null)
  summary()
}

function fillControls(c) {
  selected.clear()
  for (const t of c.targets) selected.set(t.provider, { ...t })
  for (const b of byId('days').children) b.ariaPressed = String(c.days.includes(Number(b.value)))
  byId('rest').checked = !!c.lunch
  byId('lunchStart').disabled = byId('lunchEnd').disabled = !c.lunch
  byId('lunchStart').value = c.lunch?.[0] || '12:00'
  byId('lunchEnd').value = c.lunch?.[1] || '13:30'
  for (const k of ['start', 'end', 'min', 'max']) byId(k).value = c[k]
  drawHours()
  dirty = false
}

function identify(target) {
  const name = catalog.get(target.provider)?.name || target.provider
  const box = make('div')
  box.append(make('strong', name), make('p', target.model.slice(target.provider.length + 1), 'secondary'))
  return box
}

function renderHistory() {
  const plans = byId('plans')
  const events = byId('events')
  byId('today').textContent = `${current.date}  ${current.zone}`
  plans.replaceChildren()
  events.replaceChildren()
  if (current.config.enabled) {
    for (const p of current.plans) {
      const task = current.config.targets.find(t => t.provider === p.provider)
      const row = make('div', '', 'plan')
      const slots = make('div', '', 'slots')
      if (p.hold) slots.append(make('span', p.hold, 'issue'))
      else {
        if (!p.pending.length) slots.append(make('span', '今日暂无待执行请求', 'muted'))
        else slots.append(make('span', '待执行', 'muted'), ...p.pending.map(t => make('span', t, 'badge on')))
      }
      row.append(identify(task), slots)
      plans.append(row)
    }
  }
  if (!plans.children.length) plans.append(make('p', current.config.enabled ? '今天不在执行日内，下一执行日会自动排期。' : '保活已暂停。保存并启用后，执行时间会显示在这里。', 'empty'))
  const status = { ok: '成功', failed: '失败', skipped: '跳过', sending: '请求中', timeout: '超时', unknown: '未知' }
  for (const e of current.events) {
    const row = make('div', '', 'event')
    const when = make('div', e.slot)
    when.append(make('p', e.date, 'secondary'))
    when.title = `计划时间 ${e.slot}，记录时间 ${new Date(e.at).toLocaleTimeString('zh-CN', { hour12: false })}`
    const info = make('div', e.text || e.note)
    const elapsed = e.duration < 1000 ? `${e.duration} 毫秒` : `${(e.duration / 1000).toFixed(1)} 秒`
    if (e.text) info.append(make('p', e.note + (e.duration != null ? `  ${elapsed}` : ''), 'secondary'))
    row.append(when, make('span', status[e.status], `badge ${e.status}`), identify(e), info)
    events.append(row)
  }
  if (!events.children.length) events.append(make('p', '还没有执行记录。首次执行后可在这里查看结果。', 'empty'))
}

function changeTab(history) {
  byId('settingsTab').ariaPressed = String(!history)
  byId('historyTab').ariaPressed = String(history)
  byId('settings').hidden = history
  byId('history').hidden = !history
  if (history) renderHistory()
  summary()
}

async function persist(action) {
  if (writing) return
  writing = true
  byId('settings').inert = true
  summary()
  try {
    if (action === 'pause') {
      current = await api('pause')
      toast('已暂停后续请求，发出的请求可能仍在处理。')
    } else {
      current = await api('config', { config: draft(action === 'enable' || current.config.enabled), revision: current.revision })
      dirty = false
      toast(action === 'enable' ? '保活已启用，可在计划与记录中查看时间。' : '设置已保存。')
    }
    report(null)
    if (!byId('history').hidden) renderHistory()
  } catch (error) { report(error) }
  finally {
    byId('settings').inert = false
    writing = false
    summary()
  }
}

async function refreshStatus() {
  if (document.hidden || !current || writing || refreshBusy) return
  refreshBusy = true
  const last = current
  try {
    const result = await api('status')
    if (last !== current || writing) return
    if (result.revision !== last.revision) {
      if (dirty) return report(new Error('其他页面已修改设置，请重新载入后编辑。'))
      fillControls(result.config)
      renderProviders()
    }
    current = result
    summary()
    if (!byId('history').hidden) renderHistory()
  } catch (error) { report(error) }
  finally { refreshBusy = false }
}

async function start() {
  byId('reload').onclick = () => location.reload()
  for (const [i, day] of [...'一二三四五六日'].entries()) {
    const b = make('button', day)
    b.value = String(i + 1)
    b.setAttribute('aria-label', `周${day}`)
    b.onclick = () => { b.ariaPressed = String(b.ariaPressed !== 'true'); changed() }
    byId('days').append(b)
  }
  for (const key of ['min', 'max']) {
    for (let n = 1; n <= 8; n++) byId(key).add(new Option(`${n} 次`, String(n)))
    byId(key).onchange = () => {
      if (Number(byId('min').value) > Number(byId('max').value)) byId(key === 'min' ? 'max' : 'min').value = byId(key).value
      changed()
    }
  }
  for (const key of [...times, 'rest']) byId(key).oninput = () => {
    byId('lunchStart').disabled = byId('lunchEnd').disabled = !byId('rest').checked
    drawHours()
    changed()
  }
  try { current = await api('status') } catch (error) { byId('loading').hidden = true; return report(error) }
  fillControls(current.config)
  byId('zone').textContent = `本机时间  ${current.zone}`
  byId('settingsTab').onclick = () => changeTab(false)
  byId('historyTab').onclick = () => { changeTab(true); refreshStatus() }
  byId('refresh').onclick = loadProviders
  byId('only').onclick = () => {
    only = !only
    byId('only').textContent = only ? '查看全部' : '只看已选'
    byId('only').ariaPressed = String(only)
    renderProviders()
  }
  byId('search').oninput = renderProviders
  byId('another').onclick = () => {
    if (examples.length < 2) return
    sample = (sample + 1 + Math.floor(Math.random() * (examples.length - 1))) % examples.length
    showExample()
  }
  for (const id of ['pause', 'save', 'enable']) byId(id).onclick = () => persist(id)
  byId('loading').hidden = true
  byId('content').hidden = false
  summary()
  byId('providers').append(make('p', '正在读取供应商…', 'empty'))
  await loadProviders()
  setInterval(refreshStatus, 20_000)
  document.addEventListener('visibilitychange', refreshStatus)
}
start()
