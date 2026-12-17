// Small DOM kit shared by the Orca view and the pop-out window: context menus, modal dialogs,
// confirmations and toasts. Type-strippable (served as-is to the pop-out window).
import { icon } from './icons'
import { t } from './i18n'

export function esc(text: string): string {
  return String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string)
}

// ------------------------------------------------------------------------------------ context menu

export type MenuItem = {
  label?: string
  icon?: string
  hint?: string
  danger?: boolean
  /** A reason string disables the item and shows as its tooltip. */
  disabled?: string | false | null
  sep?: boolean
  run?: () => void
}

let menuEl: HTMLElement | null = null
let menuCleanup: (() => void) | null = null

export function closeMenu(): void {
  menuEl?.remove()
  menuEl = null
  menuCleanup?.()
  menuCleanup = null
}

/** Opens a floating menu at (x, y), clamped to the viewport, with keyboard navigation. */
export function showMenu(x: number, y: number, items: MenuItem[], options: { focusFirst?: boolean } = {}): void {
  closeMenu()
  const el = document.createElement('div')
  el.className = 'ctx-menu'
  el.setAttribute('role', 'menu')
  el.tabIndex = -1
  const actionable: { item: MenuItem; node: HTMLElement }[] = []
  for (const item of items) {
    if (item.sep) {
      // Skip leading, trailing and doubled separators.
      if (!el.lastElementChild || el.lastElementChild.classList.contains('ctx-sep')) continue
      const sep = document.createElement('div')
      sep.className = 'ctx-sep'
      el.append(sep)
      continue
    }
    const node = document.createElement('div')
    node.className = `ctx-item${item.danger ? ' danger' : ''}${item.disabled ? ' disabled' : ''}`
    node.setAttribute('role', 'menuitem')
    if (item.disabled) {
      node.setAttribute('aria-disabled', 'true')
      node.title = String(item.disabled)
    }
    node.innerHTML = `${item.icon ? icon(item.icon, 'ctx-ic') : '<span class="ctx-ic icon"></span>'}<span class="ctx-lbl">${esc(item.label ?? '')}</span>${item.hint ? `<span class="ctx-hint">${esc(item.hint)}</span>` : ''}`
    el.append(node)
    if (!item.disabled) actionable.push({ item, node })
    node.addEventListener('click', (e) => {
      e.stopPropagation()
      if (item.disabled) return
      closeMenu()
      item.run?.()
    })
    node.addEventListener('mouseenter', () => setActive(actionable.findIndex((a) => a.node === node)))
  }
  if (el.lastElementChild?.classList.contains('ctx-sep')) el.lastElementChild.remove()
  document.body.append(el)
  menuEl = el
  let active = -1
  function setActive(i: number) {
    actionable.forEach((a, j) => a.node.classList.toggle('active', j === i))
    active = i
    actionable[i]?.node.scrollIntoView({ block: 'nearest' })
  }
  const vw = window.innerWidth
  const vh = window.innerHeight
  const w = el.offsetWidth
  const h = el.offsetHeight
  el.style.left = `${Math.max(4, Math.min(x, vw - w - 4))}px`
  el.style.top = `${Math.max(4, y + h > vh - 4 ? Math.max(4, y - h) : y)}px`
  el.style.maxHeight = `${vh - 8}px`
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      closeMenu()
    } else if (e.key === 'ArrowDown') {
      e.preventDefault()
      setActive((active + 1) % actionable.length)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActive((active - 1 + actionable.length) % actionable.length)
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      const a = actionable[active]
      if (a) {
        closeMenu()
        a.item.run?.()
      }
    } else if (e.key === 'Tab') {
      closeMenu()
    }
  }
  const onDown = (e: MouseEvent) => {
    if (!el.contains(e.target as Node)) closeMenu()
  }
  const onBlur = () => closeMenu()
  document.addEventListener('keydown', onKey, true)
  setTimeout(() => document.addEventListener('mousedown', onDown, true), 0)
  window.addEventListener('blur', onBlur)
  window.addEventListener('resize', onBlur)
  menuCleanup = () => {
    document.removeEventListener('keydown', onKey, true)
    document.removeEventListener('mousedown', onDown, true)
    window.removeEventListener('blur', onBlur)
    window.removeEventListener('resize', onBlur)
  }
  el.focus({ preventScroll: true })
  if (options.focusFirst) setActive(0)
}

// ------------------------------------------------------------------------------------ modal

export type FieldOption = { value: string; label: string; description?: string; danger?: boolean }
export type Field =
  | { kind: 'text'; name: string; label: string; value?: string; placeholder?: string; mono?: boolean }
  | { kind: 'textarea'; name: string; label: string; value?: string; rows?: number; mono?: boolean }
  | { kind: 'checkbox'; name: string; label: string; value?: boolean; description?: string }
  | { kind: 'radio'; name: string; label?: string; value?: string; options: FieldOption[] }
  | { kind: 'select'; name: string; label: string; value?: string; options: FieldOption[] }
  | { kind: 'html'; html: string }

export type ModalButton = { label: string; value: string; primary?: boolean; danger?: boolean; warn?: boolean; disabled?: boolean }
export type ModalValues = Record<string, string | boolean>
export type ModalResult = { button: string; values: ModalValues } | null

export type ModalOptions = {
  title: string
  icon?: string
  message?: string
  html?: string
  fields?: Field[]
  buttons: ModalButton[]
  width?: number
  /** Returns an error to show, or null when the values may be submitted (with `button`). */
  validate?: (values: ModalValues, button: string) => string | null
  /** Called when a field changes; may return HTML for the dynamic area. */
  onChange?: (values: ModalValues, area: HTMLElement) => void
}

function fieldHtml(f: Field, i: number): string {
  switch (f.kind) {
    case 'text':
      return `<label class="m-field"><span class="m-label">${esc(f.label)}</span><input type="text" name="${esc(f.name)}" value="${esc(f.value ?? '')}" placeholder="${esc(f.placeholder ?? '')}" spellcheck="false" autocomplete="off" class="${f.mono ? 'mono' : ''}" /></label>`
    case 'textarea':
      return `<label class="m-field"><span class="m-label">${esc(f.label)}</span><textarea name="${esc(f.name)}" rows="${f.rows ?? 4}" spellcheck="false" class="${f.mono ? 'mono' : ''}">${esc(f.value ?? '')}</textarea></label>`
    case 'checkbox':
      return `<label class="m-check"><input type="checkbox" name="${esc(f.name)}" ${f.value ? 'checked' : ''} /><span><span class="m-check-label">${esc(f.label)}</span>${f.description ? `<span class="m-desc">${esc(f.description)}</span>` : ''}</span></label>`
    case 'radio':
      return (
        (f.label ? `<div class="m-label">${esc(f.label)}</div>` : '') +
        `<div class="m-radios">` +
        f.options
          .map(
            (o) =>
              `<label class="m-radio${o.danger ? ' danger' : ''}"><input type="radio" name="${esc(f.name)}" value="${esc(o.value)}" ${o.value === f.value ? 'checked' : ''} /><span><span class="m-radio-label">${esc(o.label)}</span>${o.description ? `<span class="m-desc">${esc(o.description)}</span>` : ''}</span></label>`
          )
          .join('') +
        `</div>`
      )
    case 'select':
      return `<label class="m-field"><span class="m-label">${esc(f.label)}</span><select name="${esc(f.name)}">${f.options.map((o) => `<option value="${esc(o.value)}" ${o.value === f.value ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}</select></label>`
    case 'html':
      return `<div class="m-html" data-i="${i}">${f.html}</div>`
  }
}

function readValues(root: HTMLElement): ModalValues {
  const values: ModalValues = {}
  root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>('input[name],textarea[name],select[name]').forEach((el) => {
    if (el instanceof HTMLInputElement && el.type === 'checkbox') values[el.name] = el.checked
    else if (el instanceof HTMLInputElement && el.type === 'radio') {
      if (el.checked) values[el.name] = el.value
    } else values[el.name] = el.value
  })
  return values
}

/** A modal dialog; resolves with the pressed button and the field values, or null when dismissed. */
export function modal(o: ModalOptions): Promise<ModalResult> {
  closeMenu()
  return new Promise((resolve) => {
    const back = document.createElement('div')
    back.className = 'modal-backdrop'
    const box = document.createElement('div')
    box.className = 'modal'
    box.setAttribute('role', 'dialog')
    box.setAttribute('aria-modal', 'true')
    if (o.width) box.style.width = `${o.width}px`
    box.innerHTML =
      `<div class="m-head">${o.icon ? icon(o.icon, 'm-ic') : ''}<span class="m-title">${esc(o.title)}</span></div>` +
      `<div class="m-body">` +
      (o.message ? `<div class="m-message">${esc(o.message)}</div>` : '') +
      (o.html ?? '') +
      (o.fields ?? []).map(fieldHtml).join('') +
      `<div class="m-dynamic"></div><div class="m-error" hidden></div></div>` +
      `<div class="m-foot">${o.buttons
        .map((b) => `<button class="btn${b.primary ? ' primary' : ''}${b.danger ? ' danger' : ''}${b.warn ? ' warn' : ''}" data-value="${esc(b.value)}" ${b.disabled ? 'disabled' : ''}>${esc(b.label)}</button>`)
        .join('')}</div>`
    back.append(box)
    document.body.append(back)
    const errorEl = box.querySelector('.m-error') as HTMLElement
    const dynamic = box.querySelector('.m-dynamic') as HTMLElement
    const finish = (result: ModalResult) => {
      document.removeEventListener('keydown', onKey, true)
      back.remove()
      resolve(result)
    }
    const submit = (button: string) => {
      const values = readValues(box)
      const error = o.validate?.(values, button) ?? null
      if (error) {
        errorEl.textContent = error
        errorEl.hidden = false
        return
      }
      finish({ button, values })
    }
    box.querySelector('.m-foot')!.addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest('button') as HTMLButtonElement | null
      if (!b || b.disabled) return
      const value = b.dataset.value!
      if (value === 'cancel') finish(null)
      else submit(value)
    })
    const change = () => {
      errorEl.hidden = true
      o.onChange?.(readValues(box), dynamic)
    }
    box.addEventListener('input', change)
    box.addEventListener('change', change)
    back.addEventListener('mousedown', (e) => {
      if (e.target === back) finish(null)
    })
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        finish(null)
      } else if (e.key === 'Enter' && !(e.target instanceof HTMLTextAreaElement && !(e.metaKey || e.ctrlKey))) {
        const primary = o.buttons.find((b) => b.primary && !b.disabled)
        if (primary && !(e.target instanceof HTMLButtonElement)) {
          e.preventDefault()
          submit(primary.value)
        }
      }
    }
    document.addEventListener('keydown', onKey, true)
    o.onChange?.(readValues(box), dynamic)
    const first = box.querySelector<HTMLElement>('input[type=text],textarea,select,input:checked') ?? box.querySelector<HTMLElement>('.btn.primary')
    first?.focus()
    if (first instanceof HTMLInputElement && first.type === 'text') first.select()
  })
}

export async function confirmDialog(
  title: string,
  message: string,
  options: { confirm?: string; danger?: boolean; icon?: string; html?: string } = {}
): Promise<boolean> {
  const r = await modal({
    title,
    icon: options.icon ?? (options.danger ? 'warn' : undefined),
    message,
    html: options.html,
    buttons: [
      { label: t('common.cancel'), value: 'cancel' },
      { label: options.confirm ?? t('common.ok'), value: 'ok', primary: true, danger: options.danger }
    ]
  })
  return r?.button === 'ok'
}

export async function alertDialog(title: string, message: string, options: { icon?: string; detail?: string } = {}): Promise<void> {
  await modal({
    title,
    icon: options.icon ?? 'warn',
    message,
    html: options.detail ? `<pre class="m-pre">${esc(options.detail)}</pre>` : undefined,
    buttons: [{ label: t('common.close'), value: 'ok', primary: true }]
  })
}

// ------------------------------------------------------------------------------------ toast

let toastTimer: ReturnType<typeof setTimeout> | null = null

export function toast(text: string, kind: 'info' | 'ok' | 'error' = 'info', ms = 2600): void {
  let el = document.getElementById('kit-toast')
  if (!el) {
    el = document.createElement('div')
    el.id = 'kit-toast'
    el.className = 'kit-toast'
    document.body.append(el)
  }
  el.className = `kit-toast ${kind}`
  el.textContent = text
  el.hidden = false
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    if (el) el.hidden = true
  }, ms)
}
