// Pop-out "Merge Revisions" window, served by merge-server.ts on 127.0.0.1 with a per-session
// token. Talks to the worker over POST /api. Type-strippable: served as-is.
import { completeLabel, conflictRowsHtml, mergeable, operationTitle, sideTitle, sidesHtml } from './conflicts-ui'
import type { OpState } from './conflicts-ui'
import { icon } from './icons'
import { mountMergeView } from './merge-ui'
import type { MergeFile, MergeViewHandle } from './merge-ui'
import { alertDialog, confirmDialog, esc, modal, toast } from './ui-kit'
import { getLocale, normalizeSetting, onLocaleChange, resolveLocale, setLocale, t } from './i18n'
import type { LanguageSetting } from './i18n'

type Config = { token: string; workspaceId: string; path: string; lang?: string }

const root = document.getElementById('popout-root') as HTMLElement
const config = JSON.parse(root.dataset.config ?? '{}') as Config

// Theme: follow the system, or force it with #light / #dark.
function applyTheme(): void {
  const forced = location.hash.replace('#', '')
  const dark = forced ? forced === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches
  document.documentElement.className = dark ? 'dark' : 'light'
}
applyTheme()
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme)
addEventListener('hashchange', applyTheme)

// ---------------------------------------------------------------- language
// The worker owns the setting (Orca's plugin settings); this window reads it on start and every
// few seconds, and the pill below writes it, which also re-renders Orca's Git Log panels.
let languageSetting: LanguageSetting = normalizeSetting(config.lang)
setLocale(resolveLocale(languageSetting, navigator.language))
document.documentElement.setAttribute('lang', getLocale())

const langPill = document.createElement('div')
langPill.className = 'po-lang'
langPill.setAttribute('role', 'radiogroup')
document.body.append(langPill)
function renderLangPill(): void {
  langPill.setAttribute('aria-label', t('lang.title'))
  langPill.title = t('lang.title')
  langPill.innerHTML = (['ja', 'en', 'auto'] as const)
    .map(
      (v) =>
        `<button class="${v === languageSetting ? 'on' : ''}" data-lang="${v}" role="radio" aria-checked="${v === languageSetting}" title="${esc(t(`lang.${v}`))}">` +
        `${esc(v === 'auto' ? t('lang.autoShort') : t(`lang.${v}`))}</button>`
    )
    .join('')
}
renderLangPill()
langPill.addEventListener('click', async (e) => {
  const b = (e.target as HTMLElement).closest('button[data-lang]') as HTMLButtonElement | null
  if (!b) return
  const r = await api<{ setting: string; locale: string }>('setLanguage', { value: b.dataset.lang })
  applyLanguage(r.setting, r.locale)
})
function applyLanguage(setting: string, locale: string): void {
  languageSetting = normalizeSetting(setting)
  setLocale(locale === 'en' ? 'en' : 'ja')
  // ja -> auto (still Japanese) does not change the locale; the pill must still move.
  renderLangPill()
}
onLocaleChange(() => {
  renderLangPill()
  if (state) document.title = `${state.operation ? operationTitle(state) : t('po.title')} — Git Log`
  if (!view) renderList()
})
async function syncLanguage(): Promise<void> {
  try {
    const r = await api<{ setting: string; locale: string }>('language')
    if (normalizeSetting(r.setting) !== languageSetting || r.locale !== getLocale()) {
      applyLanguage(r.setting, r.locale)
      renderLangPill()
    }
  } catch {
    // The list shows the error on the next refresh.
  }
}

async function api<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  const res = await fetch('/api', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-merge-token': config.token },
    body: JSON.stringify({ method, workspaceId: config.workspaceId, params })
  })
  if (res.status === 403) throw new Error(t('po.expired'))
  const body = (await res.json()) as { ok: boolean; result?: T; error?: string }
  if (!body.ok) throw new Error(body.error ?? 'Request failed')
  return body.result as T
}

type OpResult = { ok: boolean; kind?: 'conflict' | 'error'; message: string; stderr?: string; state: OpState }

let state: OpState | null = null
let view: MergeViewHandle | null = null
let currentPath: string | null = config.path || null
const resolved = new Set<string>()

async function refresh(): Promise<void> {
  try {
    state = await api<OpState>('state')
  } catch (error) {
    root.innerHTML = `<div class="po-empty">${icon('warn')}<div>${esc((error as Error).message)}</div></div>`
    return
  }
  document.title = `${state.operation ? operationTitle(state) : t('po.title')} — Git Log`
  if (view) return // keep the open editor untouched
  if (currentPath && state.conflicts.some((c) => c.path === currentPath && mergeable(c.code))) await openFile(currentPath)
  else renderList()
}

function renderList(): void {
  view?.destroy()
  view = null
  currentPath = null
  const s = state
  if (!s || !s.operation) {
    root.innerHTML = `<div class="po-empty">${icon('check')}<div>${esc(t('po.idle'))}</div><button class="btn" data-act="close">${esc(t('po.closeWindow'))}</button></div>`
    root.querySelector('[data-act=close]')?.addEventListener('click', () => window.close())
    return
  }
  const left = s.conflicts.length
  root.innerHTML =
    `<div class="po-list">` +
    `<div class="po-title">${esc(operationTitle(s))}</div>` +
    sidesHtml(s) +
    `<div class="mg-count ${left ? 'bad' : 'done'}" style="align-self:flex-start">${esc(left ? t('po.conflictCount', { n: left }) : t('conflicts.allResolved'))}</div>` +
    `<div class="cf-list">${conflictRowsHtml(s, resolved, { popout: true })}</div>` +
    `<div class="m-foot" style="padding:0"><button class="btn danger" data-act="abort">${esc(t('banner.abort'))}</button><span class="mg-grow"></span><button class="btn" data-act="close">${esc(t('po.closeWindow'))}</button><button class="btn primary" data-act="complete" ${left ? `disabled title="${esc(t('banner.resolveFirst'))}"` : ''}>${esc(completeLabel(s))}</button></div>` +
    `</div>`
  root.querySelector('.po-list')!.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest('button') as HTMLButtonElement | null
    if (!b || b.disabled) return
    const path = b.closest<HTMLElement>('.cf-row')?.dataset.path
    void action(b.dataset.act ?? '', path)
  })
}

async function action(act: string, path?: string): Promise<void> {
  if (!state) return
  if (act === 'close') return window.close()
  if (act === 'merge' && path) return openFile(path)
  if ((act === 'left' || act === 'right') && path) {
    const r = await api<OpResult>('resolveSide', { path, side: act })
    if (!r.ok) return alertDialog(t('conflicts.couldNotResolve'), r.message, { detail: r.stderr })
    resolved.add(path)
    state = r.state
    toast(t('conflicts.resolvedToast', { path }), 'ok')
    return renderList()
  }
  if (act === 'abort') {
    if (!(await confirmDialog(t('abort.title'), t('abort.confirm', { title: operationTitle(state) }), { confirm: t('banner.abort'), danger: true }))) return
    const r = await api<OpResult>('abort')
    if (!r.ok) return alertDialog(t('abort.failed'), r.message, { detail: r.stderr })
    resolved.clear()
    state = r.state
    toast(t('abort.done'), 'ok')
    return renderList()
  }
  if (act === 'complete') return complete()
}

async function complete(): Promise<void> {
  if (!state) return
  let message: string | undefined
  if (state.operation === 'merge') {
    const r = await modal({
      title: t('complete.messageTitle'),
      icon: 'merge',
      width: 560,
      fields: [{ kind: 'textarea', name: 'message', label: t('complete.message'), value: state.message, rows: 8, mono: true }],
      buttons: [
        { label: t('common.cancel'), value: 'cancel' },
        { label: t('complete.commit'), value: 'ok', primary: true }
      ],
      validate: (v) => (String(v.message ?? '').trim() ? null : t('complete.emptyMessage'))
    })
    if (!r) return
    message = String(r.values.message)
  }
  const r = await api<OpResult>('continue', message === undefined ? {} : { message })
  state = r.state
  resolved.clear()
  if (r.ok) toast(t('complete.done'), 'ok')
  else if (r.kind === 'conflict') toast(t('complete.nextConflicts'), 'error')
  else await alertDialog(t('complete.couldNot'), r.message, { detail: r.stderr })
  renderList()
}

async function openFile(path: string): Promise<void> {
  if (!state) return
  let file: MergeFile
  try {
    file = await api<MergeFile>('stages', { path })
  } catch (error) {
    return alertDialog(t('conflicts.loadFailed'), (error as Error).message)
  }
  if (file.binary) {
    await alertDialog(t('conflicts.binaryTitle'), t('po.binary', { path }))
    return renderList()
  }
  view?.destroy()
  root.innerHTML = ''
  currentPath = path
  const files = state.conflicts.filter((c) => mergeable(c.code)).map((c) => ({ path: c.path, resolved: false }))
  view = mountMergeView(root, {
    file,
    files,
    narrow: false,
    sideLabels: () => (state ? { left: sideTitle(state, 'left'), right: sideTitle(state, 'right') } : { left: file.leftLabel, right: file.rightLabel }),
    onApply: async (text) => {
      const r = await api<OpResult>('save', { path, content: text })
      if (!r.ok) return alertDialog(t('po.saveFailed'), r.message, { detail: r.stderr })
      resolved.add(path)
      state = r.state
      toast(t('conflicts.resolvedToast', { path }), 'ok')
      view?.destroy()
      view = null
      const next = state.conflicts.find((c) => mergeable(c.code))
      if (next) return openFile(next.path)
      renderList()
    },
    onCancel: () => renderList(),
    onSwitchFile: (p) => void openFile(p)
  })
}

void syncLanguage().then(refresh)
// Another window (Orca) may resolve files, finish the operation or switch the language.
setInterval(() => {
  if (document.visibilityState !== 'visible') return
  void syncLanguage()
  if (!view) void refresh()
}, 3000)
