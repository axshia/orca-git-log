// The Git Log view, shared by the right-sidebar panel and the `.gitlog` main-area editor.
// Talks to src/worker.ts through window.orca.plugin.request; never imports 'orca' at runtime.
import type { OrcaFrameApi } from 'orca/frame'
import { GRAPH_COLORS, groupRefBadges, layoutGraph, segmentPath, type GraphLayout, type RefBadge } from './graph'
import { exactDate, looksLikeHash, matchRanges, smartDate } from './format'
import { parseUnifiedDiff } from './parse'
import { ICONS, icon } from './icons'
import { getLocale, normalizeSetting, onLocaleChange, resolveLocale, setLocale, t } from './i18n'
import type { LanguageSetting } from './i18n'
import { commitMenu, initOps, onBannerClick, onToolbarAction, refMenu, refreshConflicts, renderBanner as renderOpBanner, toolbarHtml as opsToolbarHtml } from './ops-ui'
import type { RepoInfo } from './ops-ui'
import type {
  ChangedFile,
  Commit,
  CommitDetail,
  CommitQuery,
  CommitsResult,
  RefInfo,
  SortOrder,
  WorkspaceItem,
  WorkspacesResult
} from './types'

const orca = (window as unknown as { orca: OrcaFrameApi }).orca

// ------------------------------------------------------------------------------------ constants
const ROW_H = 26
const LANE_W = 14
const GRAPH_PAD = 8
const MAX_GRAPH_LANES = 18
const PAGE = 250
const OVERSCAN = 12
const COMPACT_BELOW = 760
const PREFS_KEY = 'prefs.v1'

function esc(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string)
}

function highlight(text: string, query: string): string {
  const ranges = matchRanges(text, query)
  if (!ranges.length) return esc(text)
  let out = ''
  let at = 0
  for (const [s, e] of ranges) {
    out += esc(text.slice(at, s)) + '<mark>' + esc(text.slice(s, e)) + '</mark>'
    at = e
  }
  return out + esc(text.slice(at))
}

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T

// ------------------------------------------------------------------------------------ state
type DatePreset = 'today' | '24h' | '7d' | '30d' | 'custom'
// Labels are computed at render time so a language switch relabels active filters too.
type DateFilter = { preset: DatePreset; since?: string; until?: string }
type AuthorFilter = { label: string; pattern: string; me?: boolean }
type BranchFilter = { label: string; refs: string[] }

type Prefs = {
  leftW: number
  rightW: number
  filesH: number
  detailsH: number
  topH: number
  leftCollapsed: boolean
  treeMode: boolean
  diffCollapsed: boolean
  sortOrder: SortOrder
  collapsedNodes: string[]
}

const prefs: Prefs = {
  leftW: 210,
  rightW: 390,
  filesH: 34,
  detailsH: 30,
  topH: 55,
  leftCollapsed: false,
  treeMode: true,
  diffCollapsed: false,
  sortOrder: 'topo',
  collapsedNodes: ['tags']
}

const state = {
  workspaces: [] as WorkspaceItem[],
  focusedId: null as string | null,
  workspaceId: null as string | null,
  followFocus: true,
  refs: null as RepoInfo | null,
  authors: null as { name: string; email: string; count: number }[] | null,
  branch: null as BranchFilter | null,
  search: '',
  regex: false,
  caseSensitive: false,
  author: null as AuthorFilter | null,
  date: null as DateFilter | null,
  paths: [] as string[],
  commits: [] as Commit[],
  index: new Map<string, number>(),
  layout: { rows: [], maxWidth: 0 } as GraphLayout,
  hasMore: false,
  loading: true,
  loadingMore: false,
  error: null as string | null,
  generation: 0,
  selected: null as string | null,
  detail: null as CommitDetail | null,
  detailLoading: false,
  selectedFile: null as string | null,
  diff: null as { path: string; text: string; truncated: boolean; size: number } | null,
  diffLoading: false,
  branchFilter: '',
  compact: false,
  drawerOpen: false,
  collapsedDirs: new Set<string>()
}
const collapsed = new Set<string>(prefs.collapsedNodes)

// ------------------------------------------------------------------------------------ bridge
async function request<T>(name: string, input?: Record<string, unknown>, options?: { timeoutMs?: number }): Promise<T> {
  // plugin.request takes JSON only: drop undefined fields.
  const json = input === undefined ? undefined : JSON.parse(JSON.stringify(input))
  return (await orca.plugin.request(name as never, json as never, options as never)) as T
}

function errorText(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error) return String((error as Error).message)
  return String(error)
}

let toastTimer = 0
function toast(text: string): void {
  const el = $('toast')
  el.textContent = text
  el.hidden = false
  clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => (el.hidden = true), 2200)
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    const area = document.createElement('textarea')
    area.value = text
    area.style.cssText = 'position:fixed;opacity:0;left:-1000px'
    document.body.append(area)
    area.select()
    let ok = false
    try {
      ok = document.execCommand('copy')
    } catch {
      ok = false
    }
    area.remove()
    return ok
  }
}

let prefsTimer = 0
function savePrefs(): void {
  prefs.collapsedNodes = [...collapsed]
  clearTimeout(prefsTimer)
  prefsTimer = window.setTimeout(() => {
    orca.storage?.set(PREFS_KEY, prefs as unknown as never).catch(() => undefined)
  }, 300)
}

async function loadPrefs(): Promise<void> {
  try {
    const stored = (await orca.storage?.get(PREFS_KEY)) as Partial<Prefs> | null
    if (stored && typeof stored === 'object') {
      Object.assign(prefs, stored)
      collapsed.clear()
      for (const n of prefs.collapsedNodes ?? []) collapsed.add(n)
    }
  } catch {
    // Storage is optional.
  }
}

// ------------------------------------------------------------------------------------ query
function currentQuery(): CommitQuery {
  return {
    workspaceId: state.workspaceId,
    refs: state.branch?.refs ?? [],
    search: state.search.trim() || undefined,
    regex: state.regex,
    caseSensitive: state.caseSensitive,
    author: state.author?.pattern,
    since: state.date?.since,
    until: state.date?.until,
    paths: state.paths,
    sortOrder: prefs.sortOrder
  }
}

function filtersActive(): boolean {
  return Boolean(state.branch || state.search.trim() || state.author || state.date || state.paths.length)
}

// ------------------------------------------------------------------------------------ loading
async function loadWorkspaces(): Promise<void> {
  try {
    const res = await request<WorkspacesResult>('git.workspaces')
    state.workspaces = res.workspaces
    state.focusedId = res.focusedId
    // Only pick one when none is set (or it vanished): a switch goes through switchWorkspace so
    // the shown data never belongs to another workspace.
    if (!state.workspaceId || !res.workspaces.some((w) => w.id === state.workspaceId)) {
      const focused = res.workspaces.find((w) => w.id === res.focusedId)
      state.workspaceId = focused?.id ?? state.workspaceId ?? res.workspaces[0]?.id ?? null
    }
  } catch (error) {
    state.error = errorText(error)
  }
  renderToolbar()
}

async function loadRefs(): Promise<void> {
  try {
    const refs = await request<RepoInfo>('git.refs', { workspaceId: state.workspaceId })
    state.refs = refs
    if (!state.workspaceId) state.workspaceId = refs.workspaceId
  } catch (error) {
    state.refs = null
    state.error = errorText(error)
  }
  renderTree()
  renderToolbar()
  renderOpBanner($('opbanner'))
  refreshConflicts()
}

async function reloadAll(keepSelection = true): Promise<void> {
  state.error = null
  state.authors = null
  const selected = keepSelection ? state.selected : null
  await loadRefs()
  await loadCommits(true)
  if (selected && state.index.has(selected)) {
    selectCommit(selected, { scroll: false, force: true })
  }
}

async function loadCommits(reset: boolean): Promise<void> {
  if (!reset && (state.loadingMore || !state.hasMore)) return
  const generation = reset ? ++state.generation : state.generation
  if (reset) {
    state.loading = true
    renderToolbar()
    renderStatus()
  } else {
    state.loadingMore = true
    renderStatus()
  }
  try {
    const skip = reset ? 0 : state.commits.length
    const res = await request<CommitsResult>('git.commits', { ...currentQuery(), skip, limit: PAGE } as never)
    if (generation !== state.generation) return
    state.error = null
    const commits = reset ? res.commits : state.commits.concat(res.commits.filter((c) => !state.index.has(c.hash)))
    setCommits(commits, res.hasMore)
    if (reset) {
      if (state.selected && !state.index.has(state.selected)) clearSelection()
      if (res.hashMatch && state.index.has(res.hashMatch)) selectCommit(res.hashMatch, { scroll: true })
      $('list').scrollTop = reset && !state.selected ? 0 : $('list').scrollTop
    }
  } catch (error) {
    if (generation !== state.generation) return
    state.error = errorText(error)
    if (reset) setCommits([], false)
  } finally {
    if (generation === state.generation) {
      state.loading = false
      state.loadingMore = false
    }
    renderToolbar()
    renderBanner()
    renderStatus()
    renderRows()
  }
}

function setCommits(commits: Commit[], hasMore: boolean): void {
  state.commits = commits
  state.hasMore = hasMore
  state.index = new Map(commits.map((c, i) => [c.hash, i]))
  state.layout = layoutGraph(commits)
  $('spacer').style.height = `${commits.length * ROW_H}px`
  renderRows()
}

function clearSelection(): void {
  state.selected = null
  state.detail = null
  state.selectedFile = null
  state.diff = null
  renderRight()
}

// ------------------------------------------------------------------------------------ toolbar
function renderToolbar(): void {
  const ws = state.workspaces.find((w) => w.id === state.workspaceId)
  const wsName = ws ? ws.name : state.refs ? state.refs.root.split('/').pop() ?? t('tb.repository') : t('tb.noRepository')
  const pill = (id: string, key: string, value: string | null) =>
    `<button class="pill ${value ? 'active' : ''}" data-pop="${id}" title="${esc(key)}${value ? ': ' + esc(value) : ''}">` +
    `<span class="k">${esc(key)}${value ? ':' : ''}</span>${value ? `<span class="v">${esc(value)}</span>` : ''}` +
    (value ? `<span class="x" data-clear="${id}" title="${esc(t('tb.clear'))}">${icon('close')}</span>` : icon('chevron', 'chev')) +
    `</button>`
  const searchEl = document.getElementById('search') as HTMLInputElement | null
  const hadFocus = searchEl && document.activeElement === searchEl
  const selStart = searchEl?.selectionStart ?? null
  $('toolbar').innerHTML = [
    `<button class="tb-btn ${!prefs.leftCollapsed && !state.compact ? 'on' : ''} ${state.compact && state.drawerOpen ? 'on' : ''}" data-act="toggle-left" title="${esc(t('tb.branches'))}">${icon('sidebar')}</button>`,
    `<button class="tb-btn ws-btn" data-pop="workspace" title="${esc(ws?.path ?? '')}">${icon('branch')}<span class="label">${esc(wsName)}</span>${icon('chevron', 'chev')}</button>`,
    `<span class="sep"></span>`,
    `<div class="search">${icon('search')}<input id="search" type="text" placeholder="${esc(t('tb.search'))}" spellcheck="false" autocomplete="off" value="${esc(state.search)}" />` +
      (state.search ? `<button class="toggle" data-act="clear-search" title="${esc(t('tb.clearSearch'))}">${icon('close')}</button>` : '') +
      `<button class="toggle ${state.regex ? 'on' : ''}" data-act="regex" title="${esc(t('tb.regex'))}">.*</button>` +
      `<button class="toggle ${state.caseSensitive ? 'on' : ''}" data-act="case" title="${esc(t('tb.matchCase'))}">Cc</button></div>`,
    pill('branch', t('tb.branch'), state.branch?.label ?? null),
    pill('user', t('tb.user'), state.author ? (state.author.me ? t('pop.me') : state.author.label) : null),
    pill('date', t('tb.date'), state.date ? dateLabel(state.date) : null),
    pill('paths', t('tb.paths'), state.paths.length ? (state.paths.length === 1 ? state.paths[0] : t('tb.pathsCount', { n: state.paths.length })) : null),
    `<button class="tb-btn" data-act="sort" title="${esc(prefs.sortOrder === 'topo' ? t('tb.sortTopoTip') : t('tb.sortDateTip'))}">${icon('sort')}<span style="font-size:11px;color:var(--muted)">${esc(prefs.sortOrder === 'topo' ? t('tb.sortTopo') : t('tb.sortDate'))}</span></button>`,
    `<span class="grow"></span>`,
    filtersActive() ? `<button class="tb-btn" data-act="reset" title="${esc(t('tb.reset'))}">${icon('reset')}<span style="font-size:12px">${esc(t('tb.resetShort'))}</span></button>` : '',
    state.loading ? `<span class="spinner" title="${esc(t('common.loading'))}"></span>` : '',
    opsToolbarHtml(),
    `<span class="sep"></span>`,
    `<button class="tb-btn" data-act="jump-head" title="${esc(t('tb.jumpHead'))}">${icon('jump')}</button>`,
    `<button class="tb-btn" data-act="refresh" title="${esc(t('tb.refresh'))}">${icon('refresh')}</button>`,
    `<button class="tb-btn lang-btn" data-pop="lang" title="${esc(t('tb.language'))}" aria-label="${esc(t('tb.language'))}">${icon('globe')}<span class="lang-code">${getLocale() === 'ja' ? 'JA' : 'EN'}</span></button>`
  ].join('')
  if (hadFocus) {
    const input = $('search') as HTMLInputElement
    input.focus()
    if (selStart !== null) input.setSelectionRange(selStart, selStart)
  }
}

let searchTimer = 0
function onSearchInput(value: string): void {
  state.search = value
  clearTimeout(searchTimer)
  searchTimer = window.setTimeout(() => {
    renderToolbar()
    void loadCommits(true)
  }, 250)
}

// ------------------------------------------------------------------------------------ popovers
type PopItem = {
  label: string
  hint?: string
  icon?: string
  iconCls?: string
  checked?: boolean
  group?: string
  sep?: boolean
  run?: () => void
}

let popCleanup: (() => void) | null = null

function closePopover(): void {
  const pop = $('popover')
  pop.hidden = true
  pop.innerHTML = ''
  popCleanup?.()
  popCleanup = null
}

function placePopover(anchor: HTMLElement): void {
  const pop = $('popover')
  const r = anchor.getBoundingClientRect()
  pop.style.left = '0px'
  pop.style.top = '0px'
  pop.hidden = false
  const w = pop.offsetWidth
  const left = Math.max(6, Math.min(r.left, window.innerWidth - w - 6))
  pop.style.left = `${left}px`
  pop.style.top = `${r.bottom + 4}px`
}

function openList(anchor: HTMLElement, items: () => PopItem[], options: { search?: string; width?: number } = {}): void {
  closePopover()
  const pop = $('popover')
  let query = ''
  let hl = -1
  pop.style.width = options.width ? `${options.width}px` : ''
  pop.innerHTML =
    (options.search ? `<div class="pop-search">${icon('search')}<input type="text" placeholder="${esc(options.search)}" spellcheck="false" /></div>` : '') +
    `<div class="pop-list"></div>`
  const list = pop.querySelector('.pop-list') as HTMLElement
  let visible: PopItem[] = []
  const draw = () => {
    const q = query.trim().toLowerCase()
    visible = items().filter((it) => it.sep || it.group || !q || it.label.toLowerCase().includes(q) || (it.hint ?? '').toLowerCase().includes(q))
    // Drop group headers and separators that no longer head anything.
    visible = visible.filter((it, i) => {
      if (!it.group && !it.sep) return true
      const nextItem = visible.slice(i + 1).find((n) => !n.sep)
      return Boolean(nextItem && !nextItem.group)
    })
    let actionable = -1
    list.innerHTML =
      visible
        .map((it) => {
          if (it.sep) return '<div class="pop-sep"></div>'
          if (it.group) return `<div class="pop-group">${esc(it.group)}</div>`
          actionable++
          return (
            `<div class="pop-item ${actionable === hl ? 'hl' : ''}" data-i="${actionable}">` +
            `<span class="chk">${it.checked ? icon('check') : ''}</span>` +
            (it.icon ? icon(it.icon, `ic ${it.iconCls ?? ''}`) : '') +
            `<span class="lbl">${q ? highlight(it.label, q) : esc(it.label)}</span>` +
            (it.hint ? `<span class="hint">${esc(it.hint)}</span>` : '') +
            `</div>`
          )
        })
        .join('') || `<div class="pop-empty">${esc(t('common.nothingFound'))}</div>`
  }
  const actionableItems = () => visible.filter((it) => !it.sep && !it.group)
  draw()
  list.addEventListener('click', (e) => {
    const el = (e.target as HTMLElement).closest('.pop-item') as HTMLElement | null
    if (!el) return
    const it = actionableItems()[Number(el.dataset.i)]
    closePopover()
    it?.run?.()
  })
  const input = pop.querySelector('input') as HTMLInputElement | null
  input?.addEventListener('input', () => {
    query = input.value
    hl = query ? 0 : -1
    draw()
  })
  pop.addEventListener('keydown', (e) => {
    const n = actionableItems().length
    if (e.key === 'ArrowDown') {
      hl = Math.min(n - 1, hl + 1)
      draw()
      e.preventDefault()
    } else if (e.key === 'ArrowUp') {
      hl = Math.max(0, hl - 1)
      draw()
      e.preventDefault()
    } else if (e.key === 'Enter' && hl >= 0) {
      const it = actionableItems()[hl]
      closePopover()
      it?.run?.()
      e.preventDefault()
    }
  })
  placePopover(anchor)
  input?.focus()
}

function openForm(anchor: HTMLElement, html: string, wire: (pop: HTMLElement) => void, width = 260): void {
  closePopover()
  const pop = $('popover')
  pop.style.width = `${width}px`
  pop.innerHTML = html
  wire(pop)
  placePopover(anchor)
  ;(pop.querySelector('input,textarea') as HTMLElement | null)?.focus()
}

function refIconCls(kind: 'local' | 'remote' | 'tag', name: string): string {
  if (kind === 'local' && state.refs?.currentBranch === name) return 'current'
  return kind
}

function setBranch(filter: BranchFilter | null): void {
  state.branch = filter
  renderToolbar()
  renderTree()
  void loadCommits(true)
}

function openBranchPopover(anchor: HTMLElement): void {
  const refs = state.refs
  openList(
    anchor,
    () => {
      const items: PopItem[] = [
        { label: t('common.all'), icon: 'all', checked: !state.branch, run: () => setBranch(null) },
        {
          label: t('pop.headCurrent'),
          icon: 'head',
          hint: refs?.currentBranch ?? t('pop.detached'),
          checked: state.branch?.refs[0] === 'HEAD',
          run: () => setBranch({ label: 'HEAD', refs: ['HEAD'] })
        }
      ]
      const add = (group: string, list: RefInfo[], kind: 'local' | 'remote' | 'tag') => {
        if (!list.length) return
        items.push({ label: '', sep: true }, { label: '', group })
        for (const r of list) {
          items.push({
            label: r.name,
            icon: kind === 'tag' ? 'tag' : kind === 'remote' ? 'remote' : 'branch',
            iconCls: refIconCls(kind, r.name),
            checked: state.branch?.refs.length === 1 && state.branch.refs[0] === r.full,
            run: () => setBranch({ label: r.name, refs: [r.full] })
          })
        }
      }
      if (refs) {
        add(t('pop.local'), refs.locals, 'local')
        add(t('pop.remote'), refs.remotes, 'remote')
        add(t('pop.tags'), refs.tags, 'tag')
      }
      return items
    },
    { search: t('pop.filterRefs'), width: 280 }
  )
}

async function openUserPopover(anchor: HTMLElement): Promise<void> {
  if (!state.authors) {
    try {
      state.authors = (await request<{ authors: { name: string; email: string; count: number }[] }>('git.authors', { workspaceId: state.workspaceId })).authors
    } catch {
      state.authors = []
    }
  }
  const me = state.refs?.me
  openList(
    anchor,
    () => {
      const items: PopItem[] = [{ label: t('common.all'), icon: 'all', checked: !state.author, run: () => setAuthor(null) }]
      if (me && (me.email || me.name)) {
        items.push({
          label: t('pop.me'),
          icon: 'user',
          hint: me.email || me.name,
          checked: state.author?.me === true,
          run: () => setAuthor({ label: me.name || me.email, pattern: me.email || me.name, me: true })
        })
      }
      if (state.authors?.length) items.push({ label: '', sep: true })
      for (const a of state.authors ?? []) {
        items.push({
          label: a.name,
          hint: a.email,
          checked: state.author?.pattern === a.email && !state.author.me,
          run: () => setAuthor({ label: a.name, pattern: a.email || a.name })
        })
      }
      return items
    },
    { search: t('pop.filterUsers'), width: 300 }
  )
}

function setAuthor(author: AuthorFilter | null): void {
  state.author = author
  renderToolbar()
  void loadCommits(true)
}

function localDay(offsetDays = 0): string {
  const d = new Date()
  d.setDate(d.getDate() + offsetDays)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function setDate(date: DateFilter | null): void {
  state.date = date
  renderToolbar()
  void loadCommits(true)
}

function dateLabel(d: DateFilter): string {
  switch (d.preset) {
    case 'today':
      return t('pop.today')
    case '24h':
      return t('pop.last24h')
    case '7d':
      return t('pop.last7d')
    case '30d':
      return t('pop.last30d')
  }
  const since = (d.since ?? '').slice(0, 10)
  const until = (d.until ?? '').slice(0, 10)
  if (since && until) return `${since} – ${until}`
  return since ? t('pop.rangeSince', { date: since }) : t('pop.rangeUntil', { date: until })
}

function openDatePopover(anchor: HTMLElement): void {
  const presets: [string, DateFilter | null][] = [
    [t('common.all'), null],
    [t('pop.today'), { preset: 'today', since: `${localDay()} 00:00` }],
    [t('pop.last24h'), { preset: '24h', since: '24 hours ago' }],
    [t('pop.last7d'), { preset: '7d', since: '7 days ago' }],
    [t('pop.last30d'), { preset: '30d', since: '30 days ago' }]
  ]
  const custom = state.date?.preset === 'custom' ? state.date : null
  const html =
    `<div class="pop-list">` +
    presets
      .map(
        ([label, f], i) =>
          `<div class="pop-item" data-i="${i}"><span class="chk">${(f === null ? !state.date : state.date?.preset === f.preset) ? icon('check') : ''}</span><span class="lbl">${esc(label)}</span></div>`
      )
      .join('') +
    `</div><div class="pop-sep"></div><div class="pop-group">${esc(t('pop.custom'))}</div>` +
    `<div class="pop-form"><label>${esc(t('pop.since'))}<input type="date" id="pf-since" value="${esc((custom?.since ?? '').slice(0, 10))}" /></label>` +
    `<label>${esc(t('pop.until'))}<input type="date" id="pf-until" value="${esc((custom?.until ?? '').slice(0, 10))}" /></label>` +
    `<div class="btns"><button class="btn primary" id="pf-apply">${esc(t('common.apply'))}</button></div></div>`
  openForm(
    anchor,
    html,
    (pop) => {
      pop.querySelector('.pop-list')!.addEventListener('click', (e) => {
        const el = (e.target as HTMLElement).closest('.pop-item') as HTMLElement | null
        if (!el) return
        closePopover()
        setDate(presets[Number(el.dataset.i)][1])
      })
      pop.querySelector('#pf-apply')!.addEventListener('click', () => {
        const since = (pop.querySelector('#pf-since') as HTMLInputElement).value
        const until = (pop.querySelector('#pf-until') as HTMLInputElement).value
        closePopover()
        if (!since && !until) return setDate(null)
        setDate({ preset: 'custom', since: since ? `${since} 00:00` : undefined, until: until ? `${until} 23:59:59` : undefined })
      })
    },
    240
  )
}

function openPathsPopover(anchor: HTMLElement): void {
  const html =
    `<div class="pop-form"><label>${esc(t('pop.pathsLabel'))}<textarea id="pf-paths" rows="4" spellcheck="false" placeholder="src/\npackage.json">${esc(state.paths.join('\n'))}</textarea></label>` +
    `<div class="btns"><button class="btn" id="pf-clear">${esc(t('common.clear'))}</button><button class="btn primary" id="pf-apply">${esc(t('common.apply'))}</button></div></div>`
  openForm(anchor, html, (pop) => {
    const area = pop.querySelector('#pf-paths') as HTMLTextAreaElement
    const apply = (paths: string[]) => {
      closePopover()
      state.paths = paths
      renderToolbar()
      void loadCommits(true)
    }
    pop.querySelector('#pf-apply')!.addEventListener('click', () =>
      apply(area.value.split(/\n|,/).map((p) => p.trim().replace(/^\.\//, '')).filter(Boolean))
    )
    pop.querySelector('#pf-clear')!.addEventListener('click', () => apply([]))
    area.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) (pop.querySelector('#pf-apply') as HTMLButtonElement).click()
    })
  }, 280)
}

function openWorkspacePopover(anchor: HTMLElement): void {
  void loadWorkspaces().then(() => {
    openList(
      anchor,
      () => {
        const items: PopItem[] = [
          {
            label: t('pop.followFocus'),
            icon: 'jump',
            checked: state.followFocus,
            run: () => {
              state.followFocus = true
              const focused = state.workspaces.find((w) => w.id === state.focusedId)
              if (focused && focused.id !== state.workspaceId) switchWorkspace(focused.id, true)
              else renderToolbar()
            }
          },
          { label: '', sep: true }
        ]
        for (const w of state.workspaces) {
          items.push({
            label: w.name,
            hint: [w.project, w.branch].filter(Boolean).join(' · '),
            icon: w.id === state.focusedId ? 'head' : 'folder',
            checked: w.id === state.workspaceId,
            run: () => switchWorkspace(w.id, false)
          })
        }
        if (!state.workspaces.length) items.push({ label: t('pop.noWorkspaces'), run: () => undefined })
        return items
      },
      { search: t('pop.filterWorkspaces'), width: 320 }
    )
  })
}

function switchWorkspace(id: string, follow: boolean): void {
  state.followFocus = follow
  if (id === state.workspaceId) {
    renderToolbar()
    return
  }
  state.workspaceId = id
  state.branch = null
  state.author = null
  state.authors = null
  state.paths = []
  state.collapsedDirs.clear()
  clearSelection()
  renderToolbar()
  void reloadAll(false)
}

// ------------------------------------------------------------------------------------ branch tree
type TreeNode = {
  key: string
  label: string
  kind: 'group' | 'folder' | 'local' | 'remote' | 'tag' | 'all' | 'head' | 'remote-root'
  ref?: RefInfo
  children: TreeNode[]
}

function buildRefTree(list: RefInfo[], kind: 'local' | 'remote' | 'tag', prefix: string, strip = ''): TreeNode[] {
  const root: TreeNode[] = []
  for (const ref of list) {
    const name = strip && ref.name.startsWith(strip) ? ref.name.slice(strip.length) : ref.name
    const parts = kind === 'tag' ? [name] : name.split('/')
    let level = root
    let path = prefix
    for (let i = 0; i < parts.length - 1; i++) {
      path += '/' + parts[i]
      let folder = level.find((n) => n.kind === 'folder' && n.label === parts[i])
      if (!folder) {
        folder = { key: path, label: parts[i], kind: 'folder', children: [] }
        level.push(folder)
      }
      level = folder.children
    }
    level.push({ key: `${prefix}:${ref.full}`, label: parts[parts.length - 1], kind, ref, children: [] })
  }
  const sort = (nodes: TreeNode[]) => {
    if (kind !== 'tag') nodes.sort((a, b) => (a.kind === 'folder' ? 0 : 1) - (b.kind === 'folder' ? 0 : 1) || a.label.localeCompare(b.label))
    for (const n of nodes) sort(n.children)
  }
  sort(root)
  return root
}

function refTree(): TreeNode[] {
  const refs = state.refs
  if (!refs) return []
  const remotesByName = new Map<string, RefInfo[]>()
  for (const r of refs.remotes) {
    const list = remotesByName.get(r.remote ?? '') ?? []
    list.push(r)
    remotesByName.set(r.remote ?? '', list)
  }
  return [
    { key: 'all', label: t('tree.all'), kind: 'all', children: [] },
    { key: 'head', label: t('tree.head'), kind: 'head', children: [] },
    { key: 'local', label: t('tree.local'), kind: 'group', children: buildRefTree(refs.locals, 'local', 'local') },
    {
      key: 'remote',
      label: t('tree.remote'),
      kind: 'group',
      children: [...remotesByName.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([remote, list]) => ({
          key: `remote/${remote}`,
          label: remote,
          kind: 'remote-root' as const,
          children: buildRefTree(list, 'remote', `remote/${remote}`, `${remote}/`)
        }))
    },
    { key: 'tags', label: t('tree.tags'), kind: 'group', children: buildRefTree(refs.tags, 'tag', 'tags') }
  ]
}

function filterTree(nodes: TreeNode[], q: string): TreeNode[] {
  if (!q) return nodes
  const out: TreeNode[] = []
  for (const n of nodes) {
    if (n.ref) {
      if (n.ref.name.toLowerCase().includes(q)) out.push(n)
    } else if (n.kind === 'all' || n.kind === 'head') {
      continue
    } else {
      const children = filterTree(n.children, q)
      if (children.length) out.push({ ...n, children })
    }
  }
  return out
}

function countRefs(n: TreeNode): number {
  return n.ref ? 1 : n.children.reduce((s, c) => s + countRefs(c), 0)
}

function renderTree(): void {
  const el = $('tree')
  const q = state.branchFilter.trim().toLowerCase()
  if (!state.refs) {
    el.innerHTML = `<div class="tree-empty">${state.error ? esc(state.error) : esc(t('common.loading'))}</div>`
    return
  }
  const nodes = filterTree(refTree(), q)
  const activeRef = state.branch?.refs.length === 1 ? state.branch.refs[0] : null
  const html: string[] = []
  const walk = (list: TreeNode[], depth: number) => {
    for (const n of list) {
      const isCollapsed = !q && collapsed.has(n.key)
      const pad = 6 + depth * 14
      const hasKids = n.children.length > 0
      const tw = hasKids ? `<span class="tw">${ICONS.chevron ? `<svg viewBox="0 0 16 16">${ICONS.chevron}</svg>` : ''}</span>` : '<span class="tw"></span>'
      if (n.kind === 'all' || n.kind === 'head') {
        const active = n.kind === 'all' ? !state.branch : activeRef === 'HEAD'
        html.push(
          `<div class="tnode ${active ? 'active' : ''}" data-key="${esc(n.key)}" data-kind="${n.kind}" style="padding-left:${pad}px"><span class="tw"></span>` +
            icon(n.kind === 'all' ? 'all' : 'head', `ic ${n.kind === 'head' ? 'current' : ''}`) +
            `<span class="nm">${esc(n.label)}</span>` +
            (n.kind === 'head' && state.refs?.currentBranch ? `<span class="cnt">${esc(state.refs.currentBranch)}</span>` : '') +
            (n.kind === 'head' ? `<button class="act" data-nav="HEAD" title="${esc(t('tree.navigateHead'))}">${icon('navigate')}</button>` : '') +
            `</div>`
        )
        continue
      }
      if (n.ref) {
        const kind = n.kind as 'local' | 'remote' | 'tag'
        const cls = refIconCls(kind, n.ref.name)
        const isCurrent = cls === 'current'
        html.push(
          `<div class="tnode ${activeRef === n.ref.full ? 'active' : ''}" data-key="${esc(n.key)}" data-ref="${esc(n.ref.full)}" data-name="${esc(n.ref.name)}" data-target="${esc(n.ref.target)}" style="padding-left:${pad}px" title="${esc(n.ref.name)}${n.ref.upstream ? ' → ' + esc(n.ref.upstream) : ''}">` +
            `<span class="tw"></span>` +
            icon(kind === 'tag' ? 'tag' : 'branch', `ic ${cls}`) +
            `<span class="nm">${highlight(n.label, q)}</span>` +
            (isCurrent ? `<span class="cur-dot" title="${esc(t('tree.current'))}">●</span>` : '') +
            `<button class="act" data-nav="${esc(n.ref.full)}" title="${esc(t('tree.navigateTo', { name: n.ref.name }))}">${icon('navigate')}</button>` +
            `</div>`
        )
        continue
      }
      const groupIcon = n.kind === 'group' ? '' : icon(n.kind === 'remote-root' ? 'remote' : 'folder', 'ic')
      html.push(
        `<div class="tnode ${n.kind === 'group' ? 'group' : ''} ${isCollapsed ? 'collapsed' : ''}" data-key="${esc(n.key)}" data-folder="1" style="padding-left:${pad}px">` +
          tw +
          groupIcon +
          `<span class="nm">${esc(n.label)}</span>` +
          (n.kind === 'group' ? `<span class="cnt">${countRefs(n)}</span>` : '') +
          `</div>`
      )
      if (!isCollapsed) walk(n.children, depth + 1)
    }
  }
  walk(nodes, 0)
  el.innerHTML = html.join('') || `<div class="tree-empty">${esc(t('tree.noMatch'))}</div>`
}

function onTreeClick(e: MouseEvent): void {
  const target = e.target as HTMLElement
  const nav = target.closest('[data-nav]') as HTMLElement | null
  if (nav) {
    e.stopPropagation()
    void navigateToRef(nav.dataset.nav!)
    return
  }
  const node = target.closest('.tnode') as HTMLElement | null
  if (!node) return
  const key = node.dataset.key!
  if (node.dataset.folder) {
    if (collapsed.has(key)) collapsed.delete(key)
    else collapsed.add(key)
    savePrefs()
    renderTree()
    return
  }
  if (node.dataset.kind === 'all') setBranch(null)
  else if (node.dataset.kind === 'head') setBranch({ label: 'HEAD', refs: ['HEAD'] })
  else if (node.dataset.ref) setBranch({ label: node.dataset.name!, refs: [node.dataset.ref] })
  if (state.compact) setDrawer(false)
}

function onTreeDblClick(e: MouseEvent): void {
  const node = (e.target as HTMLElement).closest('.tnode') as HTMLElement | null
  if (!node || node.dataset.folder) return
  if (node.dataset.ref) void navigateToRef(node.dataset.ref)
  else if (node.dataset.kind === 'head') void navigateToRef('HEAD')
}

async function navigateToRef(full: string): Promise<void> {
  const refs = state.refs
  if (!refs) return
  let hash: string | null = null
  if (full === 'HEAD') hash = refs.head
  else hash = [...refs.locals, ...refs.remotes, ...refs.tags].find((r) => r.full === full)?.target ?? null
  if (!hash) {
    toast(t('list.nothingToNavigate'))
    return
  }
  if (state.compact) setDrawer(false)
  if (state.branch) {
    state.branch = null
    renderToolbar()
    renderTree()
    await loadCommits(true)
  }
  await jumpTo(hash)
}

// ------------------------------------------------------------------------------------ commit list
function graphWidth(): number {
  const lanes = Math.max(1, Math.min(MAX_GRAPH_LANES, state.layout.maxWidth))
  return lanes * LANE_W + GRAPH_PAD
}

const laneX = (i: number) => GRAPH_PAD / 2 + LANE_W / 2 + Math.min(i, MAX_GRAPH_LANES + 1) * LANE_W

function rowSvg(i: number, width: number): string {
  const row = state.layout.rows[i]
  const commit = state.commits[i]
  if (!row || !commit) return ''
  const h = ROW_H
  const mid = h / 2
  const paths: string[] = []
  const color = (c: number) => GRAPH_COLORS[c % GRAPH_COLORS.length]
  for (const s of row.top) {
    paths.push(`<path d="${segmentPath(laneX(s.from), 0, laneX(s.to), mid)}" stroke="${color(s.color)}"/>`)
  }
  for (const s of row.bottom) {
    paths.push(`<path d="${segmentPath(laneX(s.from), mid, laneX(s.to), h)}" stroke="${color(s.color)}"/>`)
  }
  const x = laneX(row.col)
  const c = color(row.color)
  let dot: string
  if (commit.isHead) {
    dot = `<circle cx="${x}" cy="${mid}" r="6" fill="var(--bg)" stroke="${c}" stroke-width="2"/><circle cx="${x}" cy="${mid}" r="2.6" fill="${c}"/>`
  } else if (commit.parents.length > 1) {
    dot = `<circle cx="${x}" cy="${mid}" r="4.5" fill="var(--bg)" stroke="${c}" stroke-width="1.8"/><circle cx="${x}" cy="${mid}" r="1.6" fill="${c}"/>`
  } else {
    dot = `<circle cx="${x}" cy="${mid}" r="4" fill="${c}" stroke="var(--bg)" stroke-width="1"/>`
  }
  return `<svg class="g" width="${width}" height="${h}" viewBox="0 0 ${width} ${h}"><g fill="none" stroke-width="1.6" stroke-linecap="round">${paths.join('')}</g>${dot}</svg>`
}

function badgeHtml(b: RefBadge, compact = false): string {
  const ic = b.kind === 'tag' ? 'tag' : b.kind === 'remote' ? 'remote' : b.kind === 'head' ? 'head' : 'branch'
  const cls = b.current ? 'current' : b.kind === 'local-remote' ? 'local' : b.kind
  const both = b.kind === 'local-remote' ? icon('remote') : ''
  return `<span class="badge ${cls}" data-badge="${esc(b.refs[0])}" data-name="${esc(b.name)}" title="${esc(b.refs.join(', '))}">${icon(ic)}${both}<span class="bl">${esc(compact && b.label.length > 28 ? b.label.slice(0, 27) + '…' : b.label)}</span></span>`
}

function subjectHtml(subject: string): string {
  const q = state.search.trim()
  if (q && !state.regex && !looksLikeHash(q)) return highlight(subject, q)
  return esc(subject)
}

let renderQueued = false
function renderRows(): void {
  if (renderQueued) return
  renderQueued = true
  requestAnimationFrame(() => {
    renderQueued = false
    drawRows()
  })
}

function drawRows(): void {
  const list = $('list')
  const rowsEl = $('rows')
  const total = state.commits.length
  const top = list.scrollTop
  const height = list.clientHeight || 400
  const first = Math.max(0, Math.floor(top / ROW_H) - OVERSCAN)
  const last = Math.min(total, Math.ceil((top + height) / ROW_H) + OVERSCAN)
  const width = graphWidth()
  const now = new Date()
  const currentBranch = state.refs?.currentBranch ?? null
  const html: string[] = []
  for (let i = first; i < last; i++) {
    const c = state.commits[i]
    const badges = groupRefBadges(c.refs, currentBranch)
    const shown = badges.slice(0, 3)
    const more = badges.length - shown.length
    html.push(
      `<div class="row ${c.hash === state.selected ? 'sel' : ''} ${c.parents.length > 1 ? 'merge' : ''}" data-i="${i}" style="top:${i * ROW_H}px">` +
        rowSvg(i, width) +
        `<span class="subj" data-tip="${i}">${subjectHtml(c.subject)}</span>` +
        (badges.length ? `<span class="refs">${shown.map((b) => badgeHtml(b, true)).join('')}${more > 0 ? `<span class="badge more" title="${esc(badges.slice(3).map((b) => b.label).join(', '))}">+${more}</span>` : ''}</span>` : '') +
        `<span class="auth" title="${esc(c.authorName)} <${esc(c.authorEmail)}>">${esc(c.authorName)}</span>` +
        `<span class="date" title="${esc(exactDate(c.authorTime))}">${esc(smartDate(c.authorTime, now))}</span>` +
        `</div>`
    )
  }
  rowsEl.innerHTML = html.join('')
  renderEmpty()
  if (state.hasMore && !state.loadingMore && !state.loading && last >= total - 40) void loadCommits(false)
}

function renderEmpty(): void {
  const center = $('center')
  center.querySelector('.empty')?.remove()
  if (state.commits.length || state.loading) return
  const div = document.createElement('div')
  div.className = 'empty'
  if (state.error) div.innerHTML = `<div>${esc(state.error)}</div>`
  else if (filtersActive()) div.innerHTML = `<div>${esc(t('list.noMatch'))}</div><div class="link" data-act="reset">${esc(t('tb.reset'))}</div>`
  else div.innerHTML = `<div>${esc(t('list.empty'))}</div>`
  center.append(div)
}

function renderBanner(): void {
  const el = $('banner')
  if (state.error && state.commits.length) {
    el.hidden = false
    el.innerHTML = `${esc(state.error)}<span class="retry" data-act="refresh">${esc(t('list.retry'))}</span>`
  } else {
    el.hidden = true
  }
}

function renderStatus(): void {
  const el = $('list-status')
  if (state.loadingMore) {
    el.textContent = t('list.loadingMore')
    el.classList.add('show')
  } else if (state.commits.length && filtersActive()) {
    el.textContent = t(state.hasMore ? 'list.countMatchMore' : 'list.countMatch', { n: state.commits.length })
    el.classList.add('show')
  } else {
    el.classList.remove('show')
  }
}

function scrollToIndex(i: number, center = false): void {
  const list = $('list')
  const y = i * ROW_H
  if (center) {
    list.scrollTop = Math.max(0, y - list.clientHeight / 2 + ROW_H / 2)
  } else if (y < list.scrollTop) {
    list.scrollTop = y
  } else if (y + ROW_H > list.scrollTop + list.clientHeight) {
    list.scrollTop = y + ROW_H - list.clientHeight
  }
  renderRows()
}

function flashRow(hash: string): void {
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      const i = state.index.get(hash)
      const el = document.querySelector(`.row[data-i="${i}"]`)
      if (!el) return
      el.classList.remove('flash')
      void (el as HTMLElement).offsetWidth
      el.classList.add('flash')
    })
  })
}

async function jumpTo(hash: string): Promise<void> {
  let i = state.index.get(hash)
  if (i === undefined) {
    const prefix = [...state.index.keys()].find((h) => h.startsWith(hash))
    if (prefix) i = state.index.get(prefix)
  }
  if (i === undefined) {
    try {
      const { index } = await request<{ index: number }>('git.findCommitIndex', { ...currentQuery(), hash } as never)
      if (index < 0) {
        toast(t('list.notInLog'))
        return
      }
      if (index > 20000) {
        toast(t('list.tooFar'))
        return
      }
      while (state.commits.length <= index && state.hasMore) {
        const before = state.commits.length
        const generation = state.generation
        const res = await request<CommitsResult>('git.commits', { ...currentQuery(), skip: before, limit: 1000 } as never)
        if (generation !== state.generation) return
        setCommits(state.commits.concat(res.commits.filter((c) => !state.index.has(c.hash))), res.hasMore)
        if (state.commits.length === before) break
      }
      i = state.index.get(hash) ?? state.commits.findIndex((c) => c.hash.startsWith(hash))
      if (i === undefined || i < 0) {
        toast(t('list.notInLog'))
        return
      }
    } catch (error) {
      toast(errorText(error))
      return
    }
  }
  const commit = state.commits[i]
  selectCommit(commit.hash, { scroll: true, center: true })
  flashRow(commit.hash)
}

let detailTimer = 0
function selectCommit(hash: string, options: { scroll?: boolean; center?: boolean; force?: boolean } = {}): void {
  const i = state.index.get(hash)
  if (i === undefined) return
  const changed = state.selected !== hash
  state.selected = hash
  if (options.scroll) scrollToIndex(i, options.center)
  renderRows()
  if (!changed && !options.force) return
  state.selectedFile = null
  state.diff = null
  state.detailLoading = true
  if (!state.detail || state.detail.hash !== hash) renderRight()
  clearTimeout(detailTimer)
  detailTimer = window.setTimeout(() => void loadDetail(hash), 60)
}

async function loadDetail(hash: string): Promise<void> {
  try {
    const detail = await request<CommitDetail>('git.commitDetail', { workspaceId: state.workspaceId, hash })
    if (state.selected !== hash) return
    state.detail = detail
    state.detailLoading = false
    renderRight()
  } catch (error) {
    if (state.selected !== hash) return
    state.detail = null
    state.detailLoading = false
    renderRight(errorText(error))
  }
}

const isMenuKey = (e: KeyboardEvent) => e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')

/** Opens the commit menu for the selected row, below the row (keyboard). */
function openSelectedCommitMenu(): void {
  const c = state.selected ? state.commits[state.index.get(state.selected) ?? -1] : null
  if (!c) return
  const row = $('rows').querySelector(`.row[data-i="${state.index.get(c.hash)}"]`) as HTMLElement | null
  const r = (row ?? $('list')).getBoundingClientRect()
  commitMenu(r.left + 40, r.top + (row ? ROW_H : 0), c, { focusFirst: true })
}

function onListKey(e: KeyboardEvent): void {
  if (!state.commits.length) return
  if (isMenuKey(e)) {
    e.preventDefault()
    openSelectedCommitMenu()
    return
  }
  const list = $('list')
  const page = Math.max(1, Math.floor(list.clientHeight / ROW_H) - 1)
  const cur = state.selected ? state.index.get(state.selected) ?? -1 : -1
  let next = cur
  switch (e.key) {
    case 'ArrowDown':
      next = Math.min(state.commits.length - 1, cur + 1)
      break
    case 'ArrowUp':
      next = Math.max(0, cur - 1)
      break
    case 'PageDown':
      next = Math.min(state.commits.length - 1, cur + page)
      break
    case 'PageUp':
      next = Math.max(0, cur - page)
      break
    case 'Home':
      next = 0
      break
    case 'End':
      next = state.commits.length - 1
      break
    default:
      return
  }
  e.preventDefault()
  if (next !== cur && next >= 0) selectCommit(state.commits[next].hash, { scroll: true })
}

// ------------------------------------------------------------------------------------ right pane
type FileNode = { name: string; path: string; file?: ChangedFile; children: FileNode[] }

function fileTree(files: ChangedFile[]): FileNode[] {
  const root: FileNode = { name: '', path: '', children: [] }
  for (const f of files) {
    const parts = f.path.split('/')
    let node = root
    for (let i = 0; i < parts.length - 1; i++) {
      const path = parts.slice(0, i + 1).join('/')
      let child = node.children.find((c) => !c.file && c.name === parts[i])
      if (!child) {
        child = { name: parts[i], path, children: [] }
        node.children.push(child)
      }
      node = child
    }
    node.children.push({ name: parts[parts.length - 1], path: f.path, file: f, children: [] })
  }
  // Compress single-folder chains: src/main/java.
  const compress = (n: FileNode): FileNode => {
    n.children = n.children.map(compress)
    while (!n.file && n.name && n.children.length === 1 && !n.children[0].file) {
      const only = n.children[0]
      n = { name: `${n.name}/${only.name}`, path: only.path, children: only.children }
    }
    return n
  }
  const sorted = (nodes: FileNode[]): FileNode[] =>
    nodes
      .map((n) => ({ ...n, children: sorted(n.children) }))
      .sort((a, b) => (a.file ? 1 : 0) - (b.file ? 1 : 0) || a.name.localeCompare(b.name))
  return sorted(root.children.map(compress))
}

function fileRow(f: ChangedFile, depth: number, flat: boolean): string {
  const slash = f.path.lastIndexOf('/')
  const name = slash >= 0 ? f.path.slice(slash + 1) : f.path
  const dir = slash >= 0 ? f.path.slice(0, slash) : ''
  const nums = f.binary ? '<span class="d" style="color:var(--muted)">bin</span>' : `<span class="a">+${f.additions ?? 0}</span><span class="d">-${f.deletions ?? 0}</span>`
  const renamed = f.oldPath && f.oldPath !== f.path ? ` ← ${f.oldPath}` : ''
  return (
    `<div class="frow ${f.path === state.selectedFile ? 'sel' : ''} ${f.status === 'D' ? 'del' : ''}" data-path="${esc(f.path)}" style="padding-left:${8 + depth * 14}px" title="${esc(f.path + renamed)}">` +
    (flat ? '' : '<span class="tw"></span>') +
    `<span class="st st-${f.status}">${f.status}</span>` +
    `<span class="fn">${esc(name)}</span>` +
    (flat && dir ? `<span class="dir">${esc(dir)}${renamed ? esc(renamed) : ''}</span>` : `<span class="dir">${renamed ? esc(renamed) : ''}</span>`) +
    `<span class="nums">${nums}</span>` +
    `<span class="acts">` +
    (f.status !== 'D' ? `<button class="mini-btn" data-open="${esc(f.path)}" title="${esc(t('files.openInEditor'))}">${icon('open')}</button>` : '') +
    `<button class="mini-btn" data-copy="${esc(f.path)}" title="${esc(t('files.copyPath'))}">${icon('copy')}</button>` +
    `</span></div>`
  )
}

function renderFiles(detail: CommitDetail): string {
  if (!detail.files.length) return `<div class="placeholder">${esc(detail.parents.length > 1 ? t('files.noneFirstParent') : t('files.none'))}</div>`
  if (!prefs.treeMode) return detail.files.map((f) => fileRow(f, 0, true)).join('')
  const out: string[] = []
  const walk = (nodes: FileNode[], depth: number) => {
    for (const n of nodes) {
      if (n.file) {
        out.push(fileRow(n.file, depth, false))
        continue
      }
      const isCollapsed = state.collapsedDirs.has(n.path)
      const count = (x: FileNode): number => (x.file ? 1 : x.children.reduce((s, c) => s + count(c), 0))
      out.push(
        `<div class="frow dirrow ${isCollapsed ? 'collapsed' : ''}" data-dir="${esc(n.path)}" style="padding-left:${8 + depth * 14}px">` +
          `<span class="tw"><svg viewBox="0 0 16 16">${ICONS.chevron}</svg></span>${icon('folder', 'ic')}<span class="fn">${esc(n.name)}</span>` +
          `<span class="dir" style="font-size:11px">${count(n)}</span></div>`
      )
      if (!isCollapsed) walk(n.children, depth + 1)
    }
  }
  walk(fileTree(detail.files), 0)
  return out.join('')
}

function renderRight(error?: string): void {
  const right = $('right')
  const changes = $('changes')
  const details = $('details')
  const diff = $('diff')
  const detail = state.detail && state.detail.hash === state.selected ? state.detail : null
  const showDiff = Boolean(detail && state.selectedFile && !prefs.diffCollapsed)
  right.classList.toggle('with-diff', showDiff)

  if (!state.selected) {
    changes.innerHTML = `<div class="placeholder">${esc(t('right.selectCommit'))}</div>`
    details.innerHTML = `<div class="placeholder">${esc(t('right.details'))}</div>`
    diff.innerHTML = ''
    return
  }
  if (!detail) {
    changes.innerHTML = `<div class="placeholder">${esc(error ?? t('common.loading'))}</div>`
    details.innerHTML = `<div class="placeholder">${error ? '' : esc(t('common.loading'))}</div>`
    diff.innerHTML = ''
    return
  }
  const scrollTop = changes.querySelector('.files')?.scrollTop ?? 0
  const n = detail.files.length
  changes.innerHTML =
    `<div class="pane-head"><span class="title">${esc(t('files.changed', { n }))}</span>` +
    `<span class="add">+${detail.additions}</span><span class="del">-${detail.deletions}</span>` +
    (detail.filesTruncated ? `<span class="muted">${esc(t('files.firstN', { n }))}</span>` : '') +
    `<span class="grow"></span>` +
    `<button class="tb-btn ${prefs.treeMode ? 'on' : ''}" data-act="tree-mode" title="${esc(prefs.treeMode ? t('files.flat') : t('files.tree'))}">${icon(prefs.treeMode ? 'tree' : 'list')}</button>` +
    `<button class="tb-btn ${prefs.diffCollapsed ? '' : 'on'}" data-act="diff-toggle" title="${esc(prefs.diffCollapsed ? t('files.showDiff') : t('files.hideDiff'))}">${icon(prefs.diffCollapsed ? 'expandDiff' : 'collapseDiff')}</button>` +
    `</div><div class="files" tabindex="0">${renderFiles(detail)}</div>`
  const filesEl = changes.querySelector('.files') as HTMLElement
  filesEl.scrollTop = scrollTop
  renderDiff()
  renderDetails(detail)
}

function linkify(text: string): string {
  const re = /\bhttps?:\/\/[^\s<>"')\]]+/g
  let out = ''
  let at = 0
  for (const m of text.matchAll(re)) {
    out += esc(text.slice(at, m.index)) + `<a data-url="${esc(m[0])}">${esc(m[0])}</a>`
    at = (m.index ?? 0) + m[0].length
  }
  return out + esc(text.slice(at))
}

function renderDetails(detail: CommitDetail): void {
  const details = $('details')
  const badges = groupRefBadges(detail.refs, state.refs?.currentBranch ?? null)
  const sameCommitter = detail.committerName === detail.authorName && detail.committerEmail === detail.authorEmail
  const parents = detail.parents
    .map((p) => `<span class="d-link mono" data-jump="${esc(p)}" title="${esc(t('details.goTo', { hash: p }))}">${esc(p.slice(0, 8))}</span>`)
    .join(', ')
  const person = (name: string, email: string, time: number, label: string) =>
    `<div class="d-row" title="${esc(label)}: ${esc(name)} <${esc(email)}> ${esc(exactDate(time))}">` +
    `${icon('user', 'd-ic')}<span class="d-name">${esc(name)}</span>` +
    `<span class="d-email">&lt;${esc(email)}&gt;</span>` +
    `<span class="d-time">${esc(exactDate(time))}</span>` +
    (label === t('details.committer') ? `<span class="d-tag">${esc(label)}</span>` : '') +
    `</div>`
  // Metadata sits in a header outside the scroll area, so hash, copy, parents, author and refs
  // stay visible however long the message is; only the subject and body scroll below it.
  details.innerHTML =
    `<div class="d-head">` +
    `<div class="d-row">` +
    `<span class="mono d-sha" title="${esc(detail.hash)}">${esc(detail.hash.slice(0, 8))}</span>` +
    `<button class="copy-btn" data-copy-hash="${esc(detail.hash)}" title="${esc(t('details.copyHash'))}">${esc(t('details.copy'))}</button>` +
    `<span class="d-sep"></span>` +
    (parents
      ? `<span class="d-k">${esc(detail.parents.length > 1 ? t('details.parents') : t('details.parent'))}</span>${parents}`
      : `<span class="d-k">${esc(t('details.root'))}</span>`) +
    `</div>` +
    person(detail.authorName, detail.authorEmail, detail.authorTime, t('details.author')) +
    (sameCommitter && detail.committerTime === detail.authorTime
      ? ''
      : person(detail.committerName, detail.committerEmail, detail.committerTime, t('details.committer'))) +
    (badges.length ? `<div class="d-row d-badges">${badges.map((b) => badgeHtml(b)).join('')}</div>` : '') +
    `</div>` +
    `<div class="details-body">` +
    `<div class="d-subject">${linkify(detail.subject)}</div>` +
    (detail.body ? `<div class="d-body">${linkify(detail.body)}</div>` : '') +
    `</div>`
}

let typography = { family: '', size: 12, lineHeight: 18 }

function renderDiff(): void {
  const el = $('diff')
  if (!state.selectedFile || prefs.diffCollapsed) {
    el.innerHTML = ''
    return
  }
  const head =
    `<div class="pane-head"><span class="icon">${ICONS.file ? `<svg viewBox="0 0 16 16">${ICONS.file}</svg>` : ''}</span><span class="title" title="${esc(state.selectedFile)}">${esc(state.selectedFile)}</span><span class="grow"></span>` +
    `<button class="tb-btn" data-open="${esc(state.selectedFile)}" title="${esc(t('files.openInEditor'))}">${icon('open')}</button>` +
    `<button class="tb-btn" data-act="close-diff" title="${esc(t('diff.close'))}">${icon('close')}</button></div>`
  if (state.diffLoading || !state.diff || state.diff.path !== state.selectedFile) {
    el.innerHTML = head + `<div class="placeholder">${esc(t('diff.loading'))}</div>`
    return
  }
  const parsed = parseUnifiedDiff(state.diff.text)
  const notes: string[] = []
  if (state.diff.truncated) notes.push(t('diff.truncated', { shown: Math.round(state.diff.text.length / 1024), total: Math.round(state.diff.size / 1024) }))
  const rename = parsed.headers.find((h) => h.startsWith('rename from'))
  if (rename) notes.push(parsed.headers.filter((h) => h.startsWith('rename ') || h.startsWith('similarity')).join(' · '))
  const mode = parsed.headers.filter((h) => /^(new|deleted) file mode|^old mode|^new mode/.test(h))
  if (mode.length) notes.push(mode.join(' · '))
  if (parsed.binary) notes.push(t('diff.binary'))
  else if (!parsed.hunks.length) notes.push(t('diff.noChanges'))
  const lines: string[] = []
  for (const h of parsed.hunks) {
    lines.push(`<div class="dl hunk"><span class="ln"></span><span class="ln"></span><span class="sg"></span><span class="tx">${esc(h.header)}</span></div>`)
    for (const l of h.lines) {
      const sign = l.type === 'add' ? '+' : l.type === 'del' ? '-' : ''
      lines.push(
        `<div class="dl ${l.type}"><span class="ln">${l.oldNo ?? ''}</span><span class="ln">${l.newNo ?? ''}</span><span class="sg">${sign}</span><span class="tx">${esc(l.text)}</span></div>`
      )
    }
  }
  el.innerHTML =
    head +
    notes.map((n) => `<div class="diff-note">${esc(n)}</div>`).join('') +
    `<div class="diff-body"><div class="diff-table">${lines.join('')}</div></div>`
}

async function selectFile(path: string): Promise<void> {
  const detail = state.detail
  if (!detail) return
  const file = detail.files.find((f) => f.path === path)
  if (!file) return
  state.selectedFile = path
  if (prefs.diffCollapsed) {
    renderRight()
    return
  }
  state.diffLoading = true
  renderRight()
  try {
    const res = await request<{ diff: string; truncated: boolean; size: number }>('git.fileDiff', {
      workspaceId: state.workspaceId,
      hash: detail.hash,
      path: file.path,
      oldPath: file.oldPath
    })
    if (state.selectedFile !== path || state.detail?.hash !== detail.hash) return
    state.diff = { path, text: res.diff, truncated: res.truncated, size: res.size }
  } catch (error) {
    state.diff = { path, text: '', truncated: false, size: 0 }
    toast(errorText(error))
  } finally {
    state.diffLoading = false
    renderDiff()
  }
}

async function openInEditor(path: string): Promise<void> {
  try {
    await request('editor.openFile', { workspaceId: state.workspaceId, path })
  } catch (error) {
    toast(errorText(error))
  }
}

function onFilesKey(e: KeyboardEvent): void {
  const detail = state.detail
  if (!detail || !detail.files.length) return
  const rows = Array.from(document.querySelectorAll<HTMLElement>('#changes .frow[data-path]'))
  const paths = rows.map((r) => r.dataset.path!)
  const cur = state.selectedFile ? paths.indexOf(state.selectedFile) : -1
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    const next = e.key === 'ArrowDown' ? Math.min(paths.length - 1, cur + 1) : Math.max(0, cur - 1)
    e.preventDefault()
    if (paths[next]) {
      void selectFile(paths[next]).then(() => undefined)
      requestAnimationFrame(() => document.querySelector(`#changes .frow[data-path="${CSS.escape(paths[next])}"]`)?.scrollIntoView({ block: 'nearest' }))
    }
  } else if (e.key === 'Enter' && state.selectedFile) {
    e.preventDefault()
    void openInEditor(state.selectedFile)
  }
}

// ------------------------------------------------------------------------------------ layout
function applySizes(): void {
  const main = $('main')
  main.style.setProperty('--left-w', `${prefs.leftW}px`)
  main.style.setProperty('--right-w', `${prefs.rightW}px`)
  main.style.setProperty('--top-h', `${prefs.topH}%`)
  const right = $('right')
  right.style.setProperty('--files-h', `${prefs.filesH}%`)
  right.style.setProperty('--details-h', `${prefs.detailsH}%`)
  main.classList.toggle('no-left', prefs.leftCollapsed && !state.compact)
}

function setDrawer(open: boolean): void {
  state.drawerOpen = open
  $('main').classList.toggle('drawer-open', open)
  renderToolbar()
}

function updateResponsive(): void {
  const width = document.documentElement.clientWidth
  const compact = width < COMPACT_BELOW
  if (compact !== state.compact) {
    state.compact = compact
    $('main').classList.toggle('compact', compact)
    if (!compact) setDrawer(false)
    applySizes()
    renderToolbar()
  }
  const centerW = $('center').clientWidth
  $('center').classList.toggle('narrow', centerW < 560)
  $('center').classList.toggle('tiny', centerW < 380)
  renderRows()
}

function dragSplitter(id: string, onMove: (dx: number, dy: number, start: { w: number; h: number }) => void, measure: () => { w: number; h: number }): void {
  const el = $(id)
  el.addEventListener('pointerdown', (e) => {
    e.preventDefault()
    el.setPointerCapture(e.pointerId)
    el.classList.add('dragging')
    const sx = e.clientX
    const sy = e.clientY
    const start = measure()
    const move = (ev: PointerEvent) => onMove(ev.clientX - sx, ev.clientY - sy, start)
    const up = () => {
      el.classList.remove('dragging')
      el.removeEventListener('pointermove', move)
      el.removeEventListener('pointerup', up)
      el.removeEventListener('pointercancel', up)
      savePrefs()
      renderRows()
    }
    el.addEventListener('pointermove', move)
    el.addEventListener('pointerup', up)
    el.addEventListener('pointercancel', up)
  })
}

function wireSplitters(): void {
  const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))
  dragSplitter(
    'split-left',
    (dx, _dy, s) => {
      prefs.leftW = clamp(s.w + dx, 140, 480)
      applySizes()
    },
    () => ({ w: prefs.leftW, h: 0 })
  )
  dragSplitter(
    'split-right',
    (dx, _dy, s) => {
      prefs.rightW = clamp(s.w - dx, 240, Math.max(260, document.documentElement.clientWidth - prefs.leftW - 260))
      applySizes()
    },
    () => ({ w: prefs.rightW, h: 0 })
  )
  dragSplitter(
    'split-compact',
    (_dx, dy, s) => {
      const total = $('main').clientHeight || 1
      prefs.topH = clamp(((s.h + dy) / total) * 100, 15, 85)
      applySizes()
    },
    () => ({ w: 0, h: $('center').clientHeight })
  )
  dragSplitter(
    'split-files',
    (_dx, dy, s) => {
      const total = $('right').clientHeight || 1
      prefs.filesH = clamp(((s.h + dy) / total) * 100, 10, 75)
      applySizes()
    },
    () => ({ w: 0, h: $('changes').clientHeight })
  )
  dragSplitter(
    'split-details',
    (_dx, dy, s) => {
      const total = $('right').clientHeight || 1
      prefs.detailsH = clamp(((s.h - dy) / total) * 100, 8, 75)
      applySizes()
    },
    () => ({ w: 0, h: $('details').clientHeight })
  )
}

// ------------------------------------------------------------------------------------ events
function onToolbarClick(e: MouseEvent): void {
  const t = e.target as HTMLElement
  const clear = t.closest('[data-clear]') as HTMLElement | null
  if (clear) {
    e.stopPropagation()
    closePopover()
    const what = clear.dataset.clear
    if (what === 'branch') return setBranch(null)
    if (what === 'user') return setAuthor(null)
    if (what === 'date') return setDate(null)
    if (what === 'paths') {
      state.paths = []
      renderToolbar()
      void loadCommits(true)
    }
    return
  }
  const pop = t.closest('[data-pop]') as HTMLElement | null
  if (pop) {
    e.stopPropagation()
    const which = pop.dataset.pop
    if (!$('popover').hidden && $('popover').dataset.owner === which) {
      closePopover()
      return
    }
    if (which === 'branch') openBranchPopover(pop)
    else if (which === 'user') void openUserPopover(pop)
    else if (which === 'date') openDatePopover(pop)
    else if (which === 'paths') openPathsPopover(pop)
    else if (which === 'workspace') openWorkspacePopover(pop)
    else if (which === 'lang') openLanguagePopover(pop)
    $('popover').dataset.owner = which
    return
  }
  const act = (t.closest('[data-act]') as HTMLElement | null)?.dataset.act
  if (!act) return
  if (onToolbarAction(act)) return
  switch (act) {
    case 'toggle-left':
      if (state.compact) setDrawer(!state.drawerOpen)
      else {
        prefs.leftCollapsed = !prefs.leftCollapsed
        applySizes()
        savePrefs()
        renderToolbar()
        renderRows()
      }
      break
    case 'regex':
      state.regex = !state.regex
      renderToolbar()
      if (state.search.trim()) void loadCommits(true)
      break
    case 'case':
      state.caseSensitive = !state.caseSensitive
      renderToolbar()
      if (state.search.trim()) void loadCommits(true)
      break
    case 'clear-search':
      state.search = ''
      renderToolbar()
      void loadCommits(true)
      break
    case 'sort':
      prefs.sortOrder = prefs.sortOrder === 'topo' ? 'date' : 'topo'
      savePrefs()
      renderToolbar()
      void loadCommits(true)
      break
    case 'reset':
      resetFilters()
      break
    case 'jump-head':
      if (state.refs?.head) void jumpTo(state.refs.head)
      break
    case 'refresh':
      void loadWorkspaces().then(() => reloadAll(true))
      break
  }
}

function resetFilters(): void {
  state.branch = null
  state.search = ''
  state.author = null
  state.date = null
  state.paths = []
  renderToolbar()
  renderTree()
  void loadCommits(true)
}

let tipTimer = 0
function showTip(target: HTMLElement, text: string): void {
  clearTimeout(tipTimer)
  tipTimer = window.setTimeout(() => {
    const tip = $('tooltip')
    tip.textContent = text
    tip.hidden = false
    const r = target.getBoundingClientRect()
    const w = tip.offsetWidth
    tip.style.left = `${Math.max(6, Math.min(r.left, window.innerWidth - w - 6))}px`
    const below = r.bottom + 4
    tip.style.top = `${below + tip.offsetHeight > window.innerHeight ? r.top - tip.offsetHeight - 4 : below}px`
  }, 450)
}

function hideTip(): void {
  clearTimeout(tipTimer)
  $('tooltip').hidden = true
}

function wireEvents(): void {
  $('toolbar').addEventListener('click', onToolbarClick)
  $('toolbar').addEventListener('input', (e) => {
    const t = e.target as HTMLInputElement
    if (t.id === 'search') onSearchInput(t.value)
  })
  $('toolbar').addEventListener('keydown', (e) => {
    const t = e.target as HTMLInputElement
    if (t.id !== 'search') return
    if (e.key === 'Enter') {
      clearTimeout(searchTimer)
      state.search = t.value
      renderToolbar()
      void loadCommits(true)
    } else if (e.key === 'Escape') {
      if (t.value) {
        state.search = ''
        renderToolbar()
        void loadCommits(true)
      } else $('list').focus()
    } else if (e.key === 'ArrowDown') {
      $('list').focus()
      if (!state.selected && state.commits.length) selectCommit(state.commits[0].hash, { scroll: true })
    }
  })
  document.addEventListener('mousedown', (e) => {
    const pop = $('popover')
    if (!pop.hidden && !pop.contains(e.target as Node) && !(e.target as HTMLElement).closest('[data-pop]')) closePopover()
  })
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (!$('popover').hidden) closePopover()
      else if (state.drawerOpen) setDrawer(false)
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f' && !e.shiftKey) {
      e.preventDefault()
      ;($('search') as HTMLInputElement | null)?.focus()
    }
  })

  const list = $('list')
  list.addEventListener('scroll', () => {
    hideTip()
    renderRows()
  })
  list.addEventListener('keydown', onListKey)
  list.addEventListener('mousedown', (e) => {
    const badge = (e.target as HTMLElement).closest('.badge[data-badge]') as HTMLElement | null
    const row = (e.target as HTMLElement).closest('.row') as HTMLElement | null
    if (!row) return
    const c = state.commits[Number(row.dataset.i)]
    if (!c) return
    if (badge && e.detail === 1 && e.altKey) {
      setBranch({ label: badge.dataset.name!, refs: [badge.dataset.badge!] })
      return
    }
    selectCommit(c.hash)
  })
  list.addEventListener('mouseover', (e) => {
    const subj = (e.target as HTMLElement).closest('.subj') as HTMLElement | null
    if (!subj) return
    if (subj.scrollWidth > subj.clientWidth) {
      const c = state.commits[Number(subj.dataset.tip)]
      if (c) showTip(subj, c.subject)
    }
  })
  list.addEventListener('mouseout', (e) => {
    if ((e.target as HTMLElement).closest('.subj')) hideTip()
  })

  $('center').addEventListener('click', (e) => {
    const act = (e.target as HTMLElement).closest('[data-act]') as HTMLElement | null
    if (act?.dataset.act === 'reset') resetFilters()
    if (act?.dataset.act === 'refresh') void reloadAll(true)
  })

  const tree = $('tree')
  tree.addEventListener('click', onTreeClick)
  tree.addEventListener('dblclick', onTreeDblClick)
  tree.addEventListener('contextmenu', (e) => {
    const node = (e.target as HTMLElement).closest('.tnode[data-ref]') as HTMLElement | null
    if (!node) return
    e.preventDefault()
    refMenu(e.clientX, e.clientY, node.dataset.ref!)
  })
  tree.addEventListener('keydown', (e) => {
    if (!isMenuKey(e)) return
    const node = (tree.querySelector('.tnode.active[data-ref]') ?? tree.querySelector('.tnode[data-ref]')) as HTMLElement | null
    if (!node) return
    e.preventDefault()
    const r = node.getBoundingClientRect()
    refMenu(r.left + 24, r.bottom, node.dataset.ref!, { focusFirst: true })
  })
  list.addEventListener('contextmenu', (e) => {
    const row = (e.target as HTMLElement).closest('.row') as HTMLElement | null
    const c = row ? state.commits[Number(row.dataset.i)] : null
    if (!c) return
    e.preventDefault()
    const badge = (e.target as HTMLElement).closest('.badge[data-badge]') as HTMLElement | null
    selectCommit(c.hash)
    if (badge && badge.dataset.badge !== 'HEAD') refMenu(e.clientX, e.clientY, badge.dataset.badge!)
    else commitMenu(e.clientX, e.clientY, c)
  })
  $('opbanner').addEventListener('click', onBannerClick)
  $('branch-filter').addEventListener('input', (e) => {
    state.branchFilter = (e.target as HTMLInputElement).value
    renderTree()
  })
  $('branch-filter').addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      ;(e.target as HTMLInputElement).value = ''
      state.branchFilter = ''
      renderTree()
    } else if (e.key === 'Enter') {
      const first = $('tree').querySelector('.tnode[data-ref]') as HTMLElement | null
      if (first) setBranch({ label: first.dataset.name!, refs: [first.dataset.ref!] })
    }
  })
  $('drawer-backdrop').addEventListener('click', () => setDrawer(false))

  const right = $('right')
  right.addEventListener('click', async (e) => {
    const el = e.target as HTMLElement
    const open = el.closest('[data-open]') as HTMLElement | null
    if (open) {
      e.stopPropagation()
      void openInEditor(open.dataset.open!)
      return
    }
    const copy = el.closest('[data-copy]') as HTMLElement | null
    if (copy) {
      e.stopPropagation()
      toast((await copyText(copy.dataset.copy!)) ? t('common.copied', { what: t('what.path') }) : t('common.copyFailed'))
      return
    }
    const copyHash = el.closest('[data-copy-hash]') as HTMLElement | null
    if (copyHash) {
      const ok = await copyText(copyHash.dataset.copyHash!)
      copyHash.textContent = ok ? t('details.copied') : t('details.copyFailed')
      copyHash.classList.toggle('done', ok)
      setTimeout(() => {
        copyHash.textContent = t('details.copy')
        copyHash.classList.remove('done')
      }, 1400)
      return
    }
    const jump = el.closest('[data-jump]') as HTMLElement | null
    if (jump) {
      void jumpTo(jump.dataset.jump!)
      return
    }
    const url = el.closest('[data-url]') as HTMLElement | null
    if (url) {
      if (orca.host.has('shell.openExternal')) void orca.host.call('shell.openExternal', { url: url.dataset.url! }).catch(() => undefined)
      return
    }
    const badge = el.closest('.badge[data-badge]') as HTMLElement | null
    if (badge) {
      setBranch({ label: badge.dataset.name!, refs: [badge.dataset.badge!] })
      return
    }
    const act = (el.closest('[data-act]') as HTMLElement | null)?.dataset.act
    if (act === 'tree-mode') {
      prefs.treeMode = !prefs.treeMode
      savePrefs()
      renderRight()
      return
    }
    if (act === 'diff-toggle') {
      prefs.diffCollapsed = !prefs.diffCollapsed
      savePrefs()
      if (!prefs.diffCollapsed && state.selectedFile) void selectFile(state.selectedFile)
      else renderRight()
      return
    }
    if (act === 'close-diff') {
      state.selectedFile = null
      state.diff = null
      renderRight()
      return
    }
    const dir = el.closest('[data-dir]') as HTMLElement | null
    if (dir) {
      const p = dir.dataset.dir!
      if (state.collapsedDirs.has(p)) state.collapsedDirs.delete(p)
      else state.collapsedDirs.add(p)
      renderRight()
      return
    }
    const file = el.closest('.frow[data-path]') as HTMLElement | null
    if (file && file.dataset.path !== state.selectedFile) void selectFile(file.dataset.path!)
  })
  right.addEventListener('dblclick', (e) => {
    const file = (e.target as HTMLElement).closest('.frow[data-path]') as HTMLElement | null
    if (!file) return
    const f = state.detail?.files.find((x) => x.path === file.dataset.path)
    if (f && f.status !== 'D') void openInEditor(f.path)
  })
  right.addEventListener('keydown', (e) => {
    if ((e.target as HTMLElement).classList.contains('files')) onFilesKey(e as KeyboardEvent)
  })

  new ResizeObserver(() => updateResponsive()).observe(document.documentElement)
  new ResizeObserver(() => renderRows()).observe($('list'))
  wireSplitters()
}

// ------------------------------------------------------------------------------------ host events
function applyTypography(t: { cssFontFamily?: string; fontSize?: number; lineHeight?: number }): void {
  if (t.cssFontFamily) typography.family = t.cssFontFamily
  if (t.fontSize) typography.size = Math.max(10, Math.min(20, t.fontSize - 1))
  const lh = t.lineHeight && t.lineHeight > 0 ? (t.lineHeight < 4 ? t.lineHeight * typography.size : t.lineHeight) : typography.size * 1.5
  typography.lineHeight = Math.round(Math.max(typography.size * 1.25, Math.min(typography.size * 2, lh)))
  const root = document.documentElement
  if (typography.family) root.style.setProperty('--mono', typography.family)
  root.style.setProperty('--mono-size', `${typography.size}px`)
  root.style.setProperty('--mono-lh', `${typography.lineHeight}px`)
}

function wireHost(): void {
  orca.plugin.on('workspace.updated' as never, ((payload: { focusedId: string | null }) => {
    state.focusedId = payload?.focusedId ?? null
    if (!state.followFocus) {
      renderToolbar()
      return
    }
    const previous = state.workspaceId
    void loadWorkspaces().then(() => {
      const target = state.workspaces.find((w) => w.id === state.focusedId)
      if (target && target.id !== previous) {
        state.workspaceId = null
        switchWorkspace(target.id, true)
      } else if (target) {
        // Same workspace: its branch may have changed; refresh refs quietly.
        void loadRefs().then(() => renderRows())
      }
    })
  }) as never)
  try {
    orca.on('editor.typography.changed' as never, ((t: Parameters<typeof applyTypography>[0]) => applyTypography(t)) as never)
  } catch {
    // Older Orca.
  }
  if (orca.host.has('editor.readTypography')) {
    orca.host
      .call('editor.readTypography', {})
      .then((t) => applyTypography(t))
      .catch(() => undefined)
  }
  orca.on('theme', () => renderRows())
  // Another view or the pop-out window changed the repository.
  let changedTimer = 0
  orca.plugin.on('git.stateChanged' as never, ((payload: { workspaceId?: string }) => {
    if (payload?.workspaceId && state.workspaceId && payload.workspaceId !== state.workspaceId) return
    clearTimeout(changedTimer)
    changedTimer = window.setTimeout(() => void reloadAll(true), 150)
  }) as never)
}

// ------------------------------------------------------------------------------------ language
// The `language` setting (ja / en / auto) lives in Orca's plugin settings, so the settings page,
// the toolbar menu and the pop-out window all edit the same value and every view follows it live.
let languageSetting: LanguageSetting = 'ja'
const LANGUAGE_OPTIONS: LanguageSetting[] = ['ja', 'en', 'auto']

function systemLocale(): string | undefined {
  return orca.locale || navigator.language
}

function applyLanguage(value: unknown): void {
  languageSetting = normalizeSetting(value)
  setLocale(resolveLocale(languageSetting, systemLocale()))
  // setLocale only notifies on a real change; the toolbar check mark may still need updating.
  if (!$('popover').hidden && $('popover').dataset.owner === 'lang') closePopover()
}

async function loadLanguage(): Promise<void> {
  try {
    applyLanguage(await orca.settings.get('language'))
  } catch {
    applyLanguage(undefined)
  }
}

async function chooseLanguage(value: LanguageSetting): Promise<void> {
  applyLanguage(value)
  try {
    await orca.settings.set('language', value)
  } catch (error) {
    toast(errorText(error))
  }
}

function openLanguagePopover(anchor: HTMLElement): void {
  openList(
    anchor,
    () => [
      { label: '', group: t('lang.title') },
      ...LANGUAGE_OPTIONS.map((v) => ({
        label: t(`lang.${v}`),
        hint: v === 'auto' ? systemLocale() : undefined,
        checked: languageSetting === v,
        run: () => void chooseLanguage(v)
      }))
    ],
    { width: 230 }
  )
}

function wireLanguage(): void {
  try {
    orca.settings.onDidChange((change) => {
      if (change?.key === 'language') void loadLanguage()
    })
  } catch {
    // Without settings:own the toolbar menu still switches this view.
  }
}

/** Strings that live in view.html. */
function renderStaticText(): void {
  ;($('branch-filter') as HTMLInputElement).placeholder = t('tree.filter')
  for (const el of document.querySelectorAll<HTMLElement>('.splitter, [id^="split-"]')) el.title = t('common.dragToResize')
}

function rerenderForLocale(): void {
  closePopover()
  renderStaticText()
  renderToolbar()
  renderTree()
  renderRows()
  renderStatus()
  renderBanner()
  renderEmpty()
  renderRight()
  renderOpBanner($('opbanner'))
  refreshConflicts()
}

// ------------------------------------------------------------------------------------ boot
async function boot(): Promise<void> {
  initOps({
    workspaceId: () => state.workspaceId,
    repo: () => state.refs,
    request,
    reload: () => reloadAll(true),
    rerenderToolbar: renderToolbar,
    copy: (text, what) => void copyText(text).then((ok) => toast(ok ? t('common.copied', { what }) : t('common.copyFailed'))),
    jumpTo: (hash) => void jumpTo(hash),
    systemLocale
  })
  await Promise.all([loadPrefs(), loadLanguage()])
  renderStaticText()
  onLocaleChange(() => rerenderForLocale())
  wireLanguage()
  state.compact = document.documentElement.clientWidth < COMPACT_BELOW
  $('main').classList.toggle('compact', state.compact)
  applySizes()
  renderToolbar()
  renderTree()
  renderRight()
  wireEvents()
  wireHost()
  updateResponsive()
  const firstLoad = (async () => {
    await loadWorkspaces()
    await reloadAll(false)
    // Start on HEAD, as JetBrains does after opening the log.
    const head = state.refs?.head
    if (!state.selected && head && state.index.has(head)) {
      selectCommit(head, { scroll: true })
      clearTimeout(detailTimer)
      await loadDetail(head)
    }
  })()
  // As a custom editor, ask for the document once the log has drawn (or after 3 s), so Orca
  // knows the editor is ready; the file's content is unused.
  if (orca.document) {
    void Promise.race([firstLoad, new Promise((r) => setTimeout(r, 3000))]).then(() =>
      orca.document!.get().catch(() => undefined)
    )
  }
  await firstLoad
  $('list').focus({ preventScroll: true })
}

void boot()
