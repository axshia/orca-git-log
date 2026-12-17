// Date and text helpers for the view. Pure: tested in Node.
import { getLocale, t } from './i18n'
import type { Locale } from './i18n'

const pad = (n: number) => String(n).padStart(2, '0')

function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
}

/** JetBrains-style smart date: `7分前` / `7 minutes ago`, `今日 14:30` / `Today 14:30`,
 *  `昨日 09:37` / `Yesterday 09:37`, else `2024/05/01 10:02`. */
export function smartDate(unixSeconds: number, now: Date = new Date(), locale: Locale = getLocale()): string {
  const date = new Date(unixSeconds * 1000)
  const diffMs = now.getTime() - date.getTime()
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`
  if (diffMs >= 0 && diffMs < 60 * 60 * 1000) {
    const minutes = Math.floor(diffMs / 60000)
    if (minutes < 1) return t('date.justNow', undefined, locale)
    return minutes === 1 ? t('date.minuteAgo', undefined, locale) : t('date.minutesAgo', { n: minutes }, locale)
  }
  if (sameDay(date, now)) return t('date.today', { time }, locale)
  const yesterday = new Date(now)
  yesterday.setDate(now.getDate() - 1)
  if (sameDay(date, yesterday)) return t('date.yesterday', { time }, locale)
  return fullDate(unixSeconds)
}

/** `2024/05/01 10:02`. */
export function fullDate(unixSeconds: number): string {
  const d = new Date(unixSeconds * 1000)
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** `2024/05/01 10:02:33 +09:00`. */
export function exactDate(unixSeconds: number): string {
  const d = new Date(unixSeconds * 1000)
  const offset = -d.getTimezoneOffset()
  const sign = offset >= 0 ? '+' : '-'
  const abs = Math.abs(offset)
  return `${fullDate(unixSeconds)}:${pad(d.getSeconds())} ${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
}

/** Index ranges of `query` inside `text` (case-insensitive), for speed-search highlight. */
export function matchRanges(text: string, query: string): [number, number][] {
  const q = query.trim().toLowerCase()
  if (!q) return []
  const t = text.toLowerCase()
  const ranges: [number, number][] = []
  let i = t.indexOf(q)
  while (i >= 0) {
    ranges.push([i, i + q.length])
    i = t.indexOf(q, i + q.length)
  }
  return ranges
}

/** True when the search text looks like a commit hash prefix. */
export function looksLikeHash(text: string): boolean {
  return /^[0-9a-f]{4,64}$/i.test(text.trim())
}
