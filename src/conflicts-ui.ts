// Shared pieces of the conflicts list (Orca view and pop-out window). Type-strippable.
import { icon } from './icons'
import { t } from './i18n'
import type { MessageKey } from './i18n'
import { esc } from './ui-kit'

export type ConflictCode = 'UU' | 'AA' | 'DD' | 'AU' | 'UA' | 'DU' | 'UD'
export type SideInfo = { stage: 2 | 3; label: string; ref: string }
export type OpState = {
  operation: 'merge' | 'rebase' | 'cherry-pick' | 'revert' | null
  branch: string | null
  incoming: string | null
  incomingHash: string | null
  message: string
  step: { current: number; total: number } | null
  conflicts: { path: string; code: ConflictCode; label: string }[]
  staged: number
  sides: { left: SideInfo; right: SideInfo }
}

export function codeText(code: string): string {
  return t(`code.${code}` as MessageKey)
}

/** Files that cannot go through the 3-way merge window (one side is missing). */
export function mergeable(code: string): boolean {
  return code === 'UU' || code === 'AA'
}

/** "'feature' を 'main' にマージ中" etc. */
export function operationTitle(s: OpState): string {
  const hash = s.incomingHash ? s.incomingHash.slice(0, 8) : ''
  const ours = s.branch ?? 'HEAD'
  switch (s.operation) {
    case 'merge':
      return t('state.merge', { theirs: s.incoming ?? hash, ours })
    case 'rebase':
      return s.step
        ? t('state.rebaseStep', { ours, onto: s.incoming ?? hash, step: s.step.current, total: s.step.total })
        : t('state.rebase', { ours, onto: s.incoming ?? hash })
    case 'cherry-pick':
      return t('state.cherryPick', { hash, ours })
    case 'revert':
      return t('state.revert', { hash, ours })
    default:
      return t('po.title')
  }
}

/** Lower-case operation name for sentences ("マージ", "rebase"). */
export function operationName(s: OpState): string {
  return s.operation ? t(`opname.${s.operation}` as MessageKey) : ''
}

export function completeLabel(s: OpState): string {
  return t(`complete.${s.operation ?? 'merge'}` as MessageKey)
}

/** Title of the left / right side. During a rebase git swaps the stages: the left side shows
 *  your commit being replayed (stage 3), the right side the commit you are rebasing onto. */
export function sideTitle(s: OpState, side: 'left' | 'right'): string {
  const short = (h: string | null | undefined) => (h ? h.slice(0, 8) : '')
  if (s.operation === 'rebase') {
    if (side === 'left') {
      const replayed = short(s.sides.left.ref)
      return t('side.replayed', { label: `${s.branch ?? 'HEAD'}${replayed ? ' @ ' + replayed : ''}` })
    }
    return t('side.onto', { label: s.incoming ?? short(s.incomingHash) })
  }
  if (side === 'left') return t('side.yours', { label: s.branch ?? 'HEAD' })
  const theirs = s.operation === 'merge' ? s.incoming ?? short(s.incomingHash) : short(s.incomingHash)
  return t('side.theirs', { label: theirs || '?' })
}

/** The side legend: which version is left and which is right. */
export function sidesHtml(s: OpState): string {
  return `<div class="cf-sides"><b>${esc(t('conflicts.legendLeft', { label: sideTitle(s, 'left') }))}</b><b>${esc(t('conflicts.legendRight', { label: sideTitle(s, 'right') }))}</b></div>`
}

/** Rows for unresolved conflicts plus the files resolved in this session (marked ✓). */
export function conflictRowsHtml(s: OpState, resolved: Iterable<string>, options: { popout?: boolean } = {}): string {
  const open = new Set(s.conflicts.map((c) => c.path))
  // During a rebase "yours" and "theirs" are ambiguous: name the sides by position instead.
  const rebase = s.operation === 'rebase'
  const leftBtn = t(rebase ? 'conflicts.acceptLeft' : 'conflicts.acceptYours')
  const rightBtn = t(rebase ? 'conflicts.acceptRight' : 'conflicts.acceptTheirs')
  let out = ''
  for (const c of s.conflicts) {
    const canMerge = mergeable(c.code)
    out +=
      `<div class="cf-row" data-path="${esc(c.path)}">` +
      `<span class="cf-code" title="${esc(codeText(c.code))}">${esc(c.code)}</span>` +
      `<span class="cf-path"><span class="p" title="${esc(c.path)}">${esc(c.path)}</span><span class="d">${esc(codeText(c.code))}</span></span>` +
      `<span class="cf-btns">` +
      `<button class="btn" data-act="left" title="${esc(t('conflicts.useSide', { label: sideTitle(s, 'left') }))}">${esc(leftBtn)}</button>` +
      `<button class="btn" data-act="right" title="${esc(t('conflicts.useSide', { label: sideTitle(s, 'right') }))}">${esc(rightBtn)}</button>` +
      `<button class="btn primary" data-act="merge" ${canMerge ? '' : `disabled title="${esc(t(c.code === 'DD' ? 'conflicts.noMergeDD' : 'conflicts.noMergeOneSide'))}"`}>${esc(t('conflicts.merge'))}</button>` +
      (options.popout ? '' : `<button class="btn" data-act="popout" ${canMerge ? '' : 'disabled'} title="${esc(t('conflicts.popout'))}">${icon('popout')}</button>`) +
      `</span></div>`
  }
  for (const path of resolved) {
    if (open.has(path)) continue
    out +=
      `<div class="cf-row resolved" data-path="${esc(path)}">` +
      `<span class="cf-code">✓</span>` +
      `<span class="cf-path"><span class="p">${esc(path)}</span><span class="d">${esc(t('conflicts.resolved'))}</span></span></div>`
  }
  if (!out) out = `<div class="cf-row"><span class="cf-path"><span class="d">${esc(t('conflicts.none'))}</span></span></div>`
  return out
}
