// JetBrains-style "Merge Revisions" window: Yours | Result (editable) | Theirs, with SVG ribbons,
// » / × gutter actions, conflict navigation and undo. Used inside Orca and in the pop-out window,
// so it only touches the DOM it is given. Type-strippable: served as-is to the pop-out window.
import { icon } from './icons'
import { MergeSession } from './merge3'
import type { ChunkView, Side } from './merge3'
import { confirmDialog, esc, showMenu } from './ui-kit'
import { onLocaleChange, t as tr } from './i18n'

export type MergeFile = {
  path: string
  code: string | null
  base: string | null
  left: string | null
  right: string | null
  leftLabel: string
  rightLabel: string
  binary: boolean
}

export type MergeViewOptions = {
  file: MergeFile
  /** Conflicted files for the footer switcher. */
  files?: { path: string; resolved: boolean }[]
  /** Shows the Pop out button (inside Orca). */
  onPopout?: () => void
  /** Shows the narrow-panel hint. */
  narrow?: boolean
  onApply: (text: string) => Promise<void> | void
  onCancel: () => void
  onSwitchFile?: (path: string) => void
  /** Localized column titles; called again when the language changes. */
  sideLabels?: () => { left: string; right: string }
}

export type MergeViewHandle = { destroy(): void; session: MergeSession; root: HTMLElement }

const LH = 20

type Band = 'conflict' | 'mod' | 'ins' | 'del' | 'same'

function sideBand(c: ChunkView, side: Side): Band | null {
  if (c.kind === 'equal') return null
  if (c.kind === 'both-same') return 'same'
  if (c.kind === 'conflict') return 'conflict'
  if ((c.kind === 'left') !== (side === 'left')) return null
  const range = side === 'left' ? c.left : c.right
  if (c.base.end === c.base.start) return 'ins'
  if (range.end === range.start) return 'del'
  return 'mod'
}

function centerBand(c: ChunkView): Band | null {
  if (c.kind === 'equal') return null
  if (c.kind === 'both-same') return 'same'
  if (c.kind === 'conflict') return 'conflict'
  return sideBand(c, c.kind === 'left' ? 'left' : 'right')
}

function lineRows(lines: string[]): string {
  let out = ''
  for (let i = 0; i < lines.length; i++) {
    out += `<div class="ml"><span class="ln">${i + 1}</span><span class="lt">${esc(lines[i]) || ' '}</span></div>`
  }
  return out
}

export function mountMergeView(host: HTMLElement, o: MergeViewOptions): MergeViewHandle {
  const file = o.file
  const session = new MergeSession(file.base ?? '', file.left ?? '', file.right ?? '')
  const root = document.createElement('div')
  root.className = 'mg'
  root.tabIndex = -1
  const files = o.files ?? []
  const fileIndex = files.findIndex((f) => f.path === file.path)
  const labels = () => o.sideLabels?.() ?? { left: file.leftLabel, right: file.rightLabel }
  const toolsHtml = () => `
        <button class="tb-btn" data-a="prev" title="${esc(tr('mg.prev'))}">${icon('up')}</button>
        <button class="tb-btn" data-a="next" title="${esc(tr('mg.next'))}">${icon('down')}</button>
        <span class="sep"></span>
        <button class="tb-btn txt" data-a="nonconf" title="${esc(tr('mg.nonConflictingAll'))}">${icon('check')}<span>${esc(tr('mg.nonConflicting'))}</span>${icon('chevron', 'chev')}</button>
        <button class="tb-btn txt" data-a="all-left" title="${esc(tr('mg.allLeftTip'))}">«<span>${esc(tr('mg.allLeft'))}</span></button>
        <button class="tb-btn txt" data-a="all-right" title="${esc(tr('mg.allRightTip'))}"><span>${esc(tr('mg.allRight'))}</span>»</button>
        <span class="sep"></span>
        <button class="tb-btn" data-a="undo" title="${esc(tr('mg.undo'))}">${icon('undo')}</button>
        <button class="tb-btn" data-a="redo" title="${esc(tr('mg.redo'))}">${icon('redo')}</button>
        <button class="tb-btn txt" data-a="reset" title="${esc(tr('mg.resetTip'))}">${icon('reset')}<span>${esc(tr('mg.reset'))}</span></button>
        ${o.onPopout ? `<span class="sep"></span><button class="tb-btn txt accent" data-a="popout" title="${esc(tr('mg.popoutTip'))}">${icon('popout')}<span>${esc(tr('mg.popout'))}</span></button>` : ''}`
  const narrowHtml = () => `${icon('warn')}<span>${esc(tr('mg.narrow'))}</span><button class="btn primary" data-a="popout">${esc(tr('mg.popout'))}</button>`
  const labelsHtml = () => {
    const l = labels()
    return `
      <div class="mg-label side-l" title="${esc(l.left)}">${esc(l.left)}</div>
      <div></div>
      <div class="mg-label side-c">${esc(tr('mg.result'))} <span class="mg-hint">${esc(tr('mg.editable'))}</span></div>
      <div></div>
      <div class="mg-label side-r" title="${esc(l.right)}">${esc(l.right)}</div>`
  }
  const footHtml = () => `
      ${files.length > 1 ? `<button class="btn" data-a="prev-file" ${fileIndex <= 0 ? 'disabled' : ''}>${esc(tr('mg.prevFile'))}</button><span class="mg-filepos">${esc(tr('mg.filePos', { i: fileIndex + 1, n: files.length }))}</span><button class="btn" data-a="next-file" ${fileIndex < 0 || fileIndex >= files.length - 1 ? 'disabled' : ''}>${esc(tr('mg.nextFile'))}</button>` : ''}
      <span class="mg-grow"></span>
      <button class="btn" data-a="cancel">${esc(tr('mg.cancel'))}</button>
      <button class="btn primary" data-a="apply">${esc(tr('mg.apply'))}</button>`
  root.innerHTML = `
    <div class="mg-head">
      <span class="mg-file">${icon('file')}<span class="mg-path" title="${esc(file.path)}">${esc(file.path)}</span>${file.code ? `<span class="mg-code">${esc(file.code)}</span>` : ''}</span>
      <span class="mg-count" data-count></span>
      <span class="mg-grow"></span>
      <div class="mg-tools">${toolsHtml()}</div>
    </div>
    ${o.narrow && o.onPopout ? `<div class="mg-narrow">${narrowHtml()}</div>` : ''}
    <div class="mg-labels">${labelsHtml()}</div>
    <div class="mg-body">
      <div class="mg-pane side-l"><div class="mg-content"><div class="mg-bands"></div><div class="mg-lines"></div><div class="mg-acts"></div></div></div>
      <svg class="mg-gutter l"></svg>
      <div class="mg-pane side-c"><div class="mg-content"><div class="mg-bands"></div><div class="mg-gnum"></div><textarea class="mg-text" spellcheck="false" wrap="off" autocapitalize="off" autocomplete="off"></textarea></div></div>
      <svg class="mg-gutter r"></svg>
      <div class="mg-pane side-r"><div class="mg-content"><div class="mg-bands"></div><div class="mg-lines"></div><div class="mg-acts"></div></div></div>
    </div>
    <div class="mg-foot">${footHtml()}</div>`
  host.append(root)

  const q = <T extends Element>(sel: string) => root.querySelector(sel) as T
  const paneL = q<HTMLElement>('.mg-pane.side-l')
  const paneC = q<HTMLElement>('.mg-pane.side-c')
  const paneR = q<HTMLElement>('.mg-pane.side-r')
  const gutL = q<SVGSVGElement>('.mg-gutter.l')
  const gutR = q<SVGSVGElement>('.mg-gutter.r')
  const text = q<HTMLTextAreaElement>('.mg-text')
  const countEl = q<HTMLElement>('[data-count]')

  paneL.querySelector('.mg-lines')!.innerHTML = lineRows(session.left)
  paneR.querySelector('.mg-lines')!.innerHTML = lineRows(session.right)
  const contentC = paneC.querySelector('.mg-content') as HTMLElement
  const gnum = q<HTMLElement>('.mg-gnum')
  const measure = document.createElement('canvas').getContext('2d')
  /** Pixel width of the widest Result line, measured off-screen (never touches scroll positions). */
  const widestLine = (lines: string[]): number => {
    let maxChars = 0
    for (const l of lines) if (l.length > maxChars) maxChars = l.length
    if (!measure || !maxChars) return maxChars * 8
    const cs = getComputedStyle(text)
    measure.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`
    const tab = ' '.repeat(Number.parseInt(cs.tabSize, 10) || 4)
    let widest = 0
    // Only lines close to the longest by characters can be the widest (tabs aside).
    for (const l of lines) {
      if (l.length < maxChars * 0.6 && !l.includes('\t')) continue
      widest = Math.max(widest, measure.measureText(l.replace(/\t/g, tab)).width)
    }
    return widest
  }
  /** Sizes all three panes so the Result textarea never scrolls internally: the center pane
   *  scrolls horizontally like Yours / Theirs, and its scrollLeft stays in lockstep with them. */
  const setSize = () => {
    ;(paneL.querySelector('.mg-content') as HTMLElement).style.height = `${(session.left.length + 2) * LH}px`
    ;(paneR.querySelector('.mg-content') as HTMLElement).style.height = `${(session.right.length + 2) * LH}px`
    const lines = text.value.split('\n')
    contentC.style.height = `${(lines.length + 2) * LH}px`
    text.style.height = `${(lines.length + 1) * LH}px`
    // 44px line numbers + text + the textarea's 60px right padding + caret room.
    const width = Math.max(paneC.clientWidth, Math.ceil(44 + widestLine(lines) + 60 + 8))
    const left = paneC.scrollLeft
    contentC.style.width = `${width}px`
    text.style.width = `${width - 44}px`
    paneC.scrollLeft = left
    text.scrollLeft = 0
  }
  const setText = () => {
    text.value = session.lines.join('\n')
    setSize()
  }
  setText()

  let current = -1
  let pendingEdit = 0
  let composing = false

  const flushEdit = () => {
    if (!pendingEdit) return
    clearTimeout(pendingEdit)
    pendingEdit = 0
    if (session.setResultText(text.value)) draw()
  }

  function draw(): void {
    const views = session.views()
    // Bands.
    const bands = (pane: HTMLElement, rangeOf: (c: ChunkView) => { start: number; end: number }, bandOf: (c: ChunkView) => Band | null) => {
      let html = ''
      for (const c of views) {
        const band = bandOf(c)
        if (!band) continue
        const r = rangeOf(c)
        const empty = r.end === r.start
        const cls = `mb b-${band}${c.resolved ? ' resolved' : ''}${c.index === current ? ' current' : ''}${empty ? ' mb-empty' : ''}`
        html += `<div class="${cls}" style="top:${r.start * LH - (empty ? 1 : 0)}px;height:${empty ? 2 : (r.end - r.start) * LH}px"></div>`
      }
      ;(pane.querySelector('.mg-bands') as HTMLElement).innerHTML = html
    }
    bands(paneL, (c) => c.left, (c) => sideBand(c, 'left'))
    bands(paneR, (c) => c.right, (c) => sideBand(c, 'right'))
    bands(paneC, (c) => c.result, centerBand)
    // Line numbers of Result.
    const n = Math.max(1, session.lines.length)
    let nums = ''
    for (let i = 1; i <= n; i++) nums += `<div>${i}</div>`
    ;(paneC.querySelector('.mg-gnum') as HTMLElement).innerHTML = nums
    // Gutter actions on the inner edge of each side.
    const acts = (pane: HTMLElement, side: Side) => {
      let html = ''
      for (const c of views) {
        const state = side === 'left' ? c.leftState : c.rightState
        if (state !== 'pending') continue
        const r = side === 'left' ? c.left : c.right
        const other = side === 'left' ? c.rightState : c.leftState
        const append = c.kind === 'conflict' && other === 'accepted'
        const arrow = side === 'left' ? '»' : '«'
        const top = Math.max(0, r.start * LH - (r.end === r.start ? LH / 2 : 0))
        const accept = `<button class="mg-act accept${c.kind === 'conflict' ? ' conflict' : ''}" data-accept="${c.index}" data-side="${side}" title="${esc(tr(side === 'left' ? (append ? 'mg.appendLeft' : 'mg.acceptLeft') : append ? 'mg.appendRight' : 'mg.acceptRight'))}">${arrow}</button>`
        const ignore = `<button class="mg-act ignore" data-ignore="${c.index}" data-side="${side}" title="${esc(tr(side === 'left' ? 'mg.ignoreLeft' : 'mg.ignoreRight'))}">×</button>`
        html += `<div class="mg-actrow side-${side === 'left' ? 'l' : 'r'}" style="top:${top}px">${side === 'left' ? ignore + accept : accept + ignore}</div>`
      }
      ;(pane.querySelector('.mg-acts') as HTMLElement).innerHTML = html
    }
    acts(paneL, 'left')
    acts(paneR, 'right')
    // Counter and buttons.
    const counts = session.counts()
    countEl.className = `mg-count${counts.resolved ? ' done' : counts.conflicts ? ' bad' : ''}`
    countEl.textContent = counts.resolved
      ? tr('mg.allResolved')
      : counts.conflicts && counts.nonConflicting
        ? tr('mg.count', { c: counts.conflicts, n: counts.nonConflicting })
        : counts.conflicts
          ? tr('mg.countConflicts', { c: counts.conflicts })
          : tr('mg.countChanges', { n: counts.nonConflicting })
    ;(q('[data-a="undo"]') as HTMLButtonElement).disabled = !session.canUndo
    ;(q('[data-a="redo"]') as HTMLButtonElement).disabled = !session.canRedo
    ribbons(views)
  }

  function ribbons(views = session.views()): void {
    const draw1 = (svg: SVGSVGElement, side: Side) => {
      const w = svg.clientWidth || 44
      const sidePane = side === 'left' ? paneL : paneR
      const sTop = sidePane.scrollTop
      const cTop = paneC.scrollTop
      let paths = ''
      for (const c of views) {
        const band = side === 'left' ? sideBand(c, 'left') : sideBand(c, 'right')
        if (!band) continue
        const r = side === 'left' ? c.left : c.right
        const ys1 = r.start * LH - sTop
        const ys2 = r.end * LH - sTop
        const yc1 = c.result.start * LH - cTop
        const yc2 = c.result.end * LH - cTop
        if (Math.max(ys2, yc2) < -LH || Math.min(ys1, yc1) > svg.clientHeight + LH) continue
        // x0 sits on the side pane, x1 on Result.
        const [x0, x1] = side === 'left' ? [0, w] : [w, 0]
        const m = w / 2
        const d = `M${x0} ${ys1}C${m} ${ys1} ${m} ${yc1} ${x1} ${yc1}L${x1} ${yc2}C${m} ${yc2} ${m} ${ys2} ${x0} ${ys2}Z`
        const cls = `rb b-${band}${c.resolved ? ' resolved' : ''}${c.index === current ? ' current' : ''}`
        paths += `<path class="${cls}" d="${d}"/>`
        if (ys1 === ys2 || yc1 === yc2) {
          paths += `<path class="rb-line b-${band}${c.resolved ? ' resolved' : ''}" d="M${x0} ${ys1}C${m} ${ys1} ${m} ${yc1} ${x1} ${yc1}"/>`
        }
      }
      svg.innerHTML = paths
    }
    draw1(gutL, 'left')
    draw1(gutR, 'right')
  }

  // ---------------------------------------------------------------------- scroll sync
  // Result drives; a side pane maps its scroll through the chunks back to Result.
  const mapLine = (line: number, from: 'center' | Side, to: 'center' | Side): number => {
    const views = session.views()
    const rangeOf = (c: ChunkView, k: 'center' | Side) => (k === 'center' ? c.result : k === 'left' ? c.left : c.right)
    for (const c of views) {
      const a = rangeOf(c, from)
      const b = rangeOf(c, to)
      if (line < a.end || (a.start === a.end && line <= a.start)) {
        if (line < a.start) return b.start - (a.start - line)
        const t = a.end > a.start ? (line - a.start) / (a.end - a.start) : 0
        return b.start + t * (b.end - b.start)
      }
    }
    const last = views[views.length - 1]
    return last ? rangeOf(last, to).end + (line - rangeOf(last, from).end) : line
  }
  // » / × buttons and the Result line numbers stay at the left edge when a pane scrolls
  // horizontally (Yours / Theirs line numbers are sticky in CSS).
  const actsL = paneL.querySelector('.mg-acts') as HTMLElement
  const actsR = paneR.querySelector('.mg-acts') as HTMLElement
  const pinGutters = () => {
    actsL.style.transform = `translateX(${paneL.scrollLeft}px)`
    actsR.style.transform = `translateX(${paneR.scrollLeft}px)`
    gnum.style.transform = `translateX(${paneC.scrollLeft}px)`
  }
  let syncing: HTMLElement | null = null
  const sync = (src: HTMLElement) => {
    if (syncing && syncing !== src) return
    syncing = src
    const from: 'center' | Side = src === paneC ? 'center' : src === paneL ? 'left' : 'right'
    const line = src.scrollTop / LH
    const centerLine = from === 'center' ? line : mapLine(line, from, 'center')
    if (src !== paneC) paneC.scrollTop = centerLine * LH
    if (src !== paneL) paneL.scrollTop = mapLine(centerLine, 'center', 'left') * LH
    if (src !== paneR) paneR.scrollTop = mapLine(centerLine, 'center', 'right') * LH
    for (const p of [paneL, paneC, paneR]) if (p !== src) p.scrollLeft = src.scrollLeft
    pinGutters()
    ribbons()
    requestAnimationFrame(() => {
      syncing = null
    })
  }
  for (const p of [paneL, paneC, paneR]) p.addEventListener('scroll', () => sync(p), { passive: true })

  const reveal = (i: number) => {
    if (i < 0) return
    current = i
    const c = session.views()[i]
    paneC.scrollTop = Math.max(0, c.result.start * LH - paneC.clientHeight / 3)
    sync(paneC)
    draw()
  }

  // ---------------------------------------------------------------------- actions
  const act = (fn: () => unknown) => {
    flushEdit()
    fn()
    setText()
    draw()
  }

  root.addEventListener('click', async (e) => {
    const t = e.target as HTMLElement
    const accept = t.closest('[data-accept]') as HTMLElement | null
    if (accept) {
      const i = Number(accept.dataset.accept)
      act(() => session.accept(i, accept.dataset.side as Side))
      current = i
      return
    }
    const ignore = t.closest('[data-ignore]') as HTMLElement | null
    if (ignore) {
      act(() => session.ignore(Number(ignore.dataset.ignore), ignore.dataset.side as Side))
      return
    }
    const a = (t.closest('[data-a]') as HTMLElement | null)?.dataset.a
    if (!a) return
    switch (a) {
      case 'prev':
        flushEdit()
        reveal(session.findUnresolved(current < 0 ? 0 : current, -1, session.counts().conflicts > 0))
        break
      case 'next':
        flushEdit()
        reveal(session.findUnresolved(current, 1, session.counts().conflicts > 0))
        break
      case 'nonconf': {
        const r = (t.closest('[data-a]') as HTMLElement).getBoundingClientRect()
        showMenu(r.left, r.bottom + 4, [
          { label: tr('mg.nonConflictingAll'), icon: 'check', run: () => act(() => session.applyNonConflicting('all')) },
          { label: tr('mg.nonConflictingLeft'), icon: 'up', run: () => act(() => session.applyNonConflicting('left')) },
          { label: tr('mg.nonConflictingRight'), icon: 'up', run: () => act(() => session.applyNonConflicting('right')) }
        ])
        break
      }
      case 'all-left':
        act(() => session.acceptAll('left'))
        break
      case 'all-right':
        act(() => session.acceptAll('right'))
        break
      case 'undo':
        act(() => session.undo())
        break
      case 'redo':
        act(() => session.redo())
        break
      case 'reset':
        act(() => session.reset())
        break
      case 'popout':
        o.onPopout?.()
        break
      case 'cancel':
        flushEdit()
        if (session.canUndo && !(await confirmDialog(tr('mg.resetConfirmTitle'), tr('mg.resetConfirm'), { confirm: tr('mg.discard'), danger: true }))) return
        o.onCancel()
        break
      case 'apply': {
        flushEdit()
        const counts = session.counts()
        if (!counts.resolved) {
          const ok = await confirmDialog(
            tr('mg.unresolvedTitle'),
            tr('mg.unresolved', { c: counts.conflicts, n: counts.nonConflicting }),
            { confirm: tr('mg.saveAnyway'), danger: counts.conflicts > 0 }
          )
          if (!ok) return
        }
        const btn = t.closest('button') as HTMLButtonElement
        btn.disabled = true
        try {
          await o.onApply(session.resultText())
        } finally {
          btn.disabled = false
        }
        break
      }
      case 'prev-file':
      case 'next-file': {
        const next = files[fileIndex + (a === 'next-file' ? 1 : -1)]
        if (!next) return
        flushEdit()
        if (session.canUndo && !(await confirmDialog(tr('mg.leaveTitle'), tr('mg.leave'), { confirm: tr('mg.leaveButton') }))) return
        o.onSwitchFile?.(next.path)
        break
      }
    }
  })

  text.addEventListener('compositionstart', () => {
    composing = true
  })
  text.addEventListener('compositionend', () => {
    composing = false
    text.dispatchEvent(new Event('input'))
  })
  // The textarea is always as large as its text; undo any internal scroll the caret causes.
  text.addEventListener('scroll', () => {
    if (text.scrollLeft || text.scrollTop) {
      text.scrollLeft = 0
      text.scrollTop = 0
    }
  })
  text.addEventListener('input', () => {
    setSize()
    if (composing) return
    clearTimeout(pendingEdit)
    pendingEdit = window.setTimeout(() => {
      pendingEdit = 0
      if (session.setResultText(text.value)) draw()
    }, 300)
  })

  const onKey = (e: KeyboardEvent) => {
    if (!root.isConnected || document.querySelector('.modal-backdrop')) return
    const mod = e.metaKey || e.ctrlKey
    if (mod && e.key.toLowerCase() === 'z') {
      e.preventDefault()
      act(() => (e.shiftKey ? session.redo() : session.undo()))
    } else if (mod && e.key.toLowerCase() === 'y') {
      e.preventDefault()
      act(() => session.redo())
    } else if (e.altKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault()
      flushEdit()
      reveal(session.findUnresolved(current, e.key === 'ArrowDown' ? 1 : -1))
    }
  }
  document.addEventListener('keydown', onKey)
  // Language switches re-render the chrome in place; the session and scroll state stay.
  const offLocale = onLocaleChange(() => {
    q<HTMLElement>('.mg-tools').innerHTML = toolsHtml()
    const narrow = root.querySelector('.mg-narrow') as HTMLElement | null
    if (narrow) narrow.innerHTML = narrowHtml()
    q<HTMLElement>('.mg-labels').innerHTML = labelsHtml()
    q<HTMLElement>('.mg-foot').innerHTML = footHtml()
    draw()
  })
  const ro = new ResizeObserver(() => {
    setSize()
    ribbons()
  })
  ro.observe(root)

  draw()
  requestAnimationFrame(() => reveal(session.findUnresolved(-1, 1, true) >= 0 ? session.findUnresolved(-1, 1, true) : session.findUnresolved(-1, 1)))

  return {
    session,
    root,
    destroy() {
      document.removeEventListener('keydown', onKey)
      offLocale()
      ro.disconnect()
      clearTimeout(pendingEdit)
      root.remove()
    }
  }
}
