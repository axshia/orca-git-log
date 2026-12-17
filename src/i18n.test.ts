// Catalog parity, locale resolution, interpolation and localized dates.
import { assert, test } from 'orca/testing'
import { CATALOGS, LOCALES, normalizeSetting, placeholders, resolveLocale, t } from './i18n'
import type { MessageKey } from './i18n'
import { smartDate } from './format'

test('every locale has the same keys, none empty, with identical placeholders', () => {
  const keys = Object.keys(CATALOGS.ja).sort()
  assert.ok(keys.length > 200, `catalog has ${keys.length} keys`)
  for (const locale of LOCALES) {
    const catalog = CATALOGS[locale]
    assert.deepEqual(Object.keys(catalog).sort(), keys, `${locale}: same keys as ja`)
    for (const key of keys as MessageKey[]) {
      assert.ok(catalog[key].trim().length > 0, `${locale}.${key} is empty`)
      assert.deepEqual(placeholders(catalog[key]), placeholders(CATALOGS.ja[key]), `${locale}.${key}: placeholders differ from ja`)
    }
  }
})

test('language setting resolves to a locale', () => {
  assert.equal(resolveLocale('ja', 'en-US'), 'ja')
  assert.equal(resolveLocale('en', 'ja-JP'), 'en')
  assert.equal(resolveLocale('auto', 'ja-JP'), 'ja')
  assert.equal(resolveLocale('auto', 'ja'), 'ja')
  assert.equal(resolveLocale('auto', 'en-US'), 'en')
  assert.equal(resolveLocale('auto', 'fr-FR'), 'en')
  assert.equal(resolveLocale('auto', undefined), 'en')
  assert.equal(resolveLocale(undefined, 'en-US'), 'ja', 'missing setting falls back to Japanese')
  assert.equal(resolveLocale('de', 'en-US'), 'ja', 'unknown setting falls back to Japanese')
  assert.equal(normalizeSetting(42), 'ja')
})

test('t() fills placeholders and English plurals', () => {
  assert.equal(t('files.changed', { n: 5 }, 'ja'), '5 個のファイルが変更')
  assert.equal(t('files.changed', { n: 1 }, 'en'), '1 file changed')
  assert.equal(t('files.changed', { n: 5 }, 'en'), '5 files changed')
  assert.equal(t('menu.mergeInto', { src: 'feature', dst: 'main' }, 'ja'), "'feature' を 'main' にマージ")
  assert.equal(t('mg.count', { c: 1, n: 2 }, 'en'), '1 unresolved conflict · 2 non-conflicting changes')
  assert.equal(t('diff.truncated', { shown: 300, total: 900 }, 'ja'), '差分が大きいため先頭 300 KB / 900 KB のみ表示しています')
  assert.equal(t('state.merge', { theirs: 'x' }, 'en'), "Merging 'x' into '{ours}'", 'missing params stay visible')
})

test('smart dates are localized', () => {
  const now = new Date(2024, 4, 10, 15, 0, 0)
  const at = (d: Date) => Math.floor(d.getTime() / 1000)
  assert.equal(smartDate(at(new Date(2024, 4, 10, 14, 59, 40)), now, 'ja'), 'たった今')
  assert.equal(smartDate(at(new Date(2024, 4, 10, 14, 59, 40)), now, 'en'), 'just now')
  assert.equal(smartDate(at(new Date(2024, 4, 10, 14, 59)), now, 'ja'), '1分前')
  assert.equal(smartDate(at(new Date(2024, 4, 10, 14, 53)), now, 'ja'), '7分前')
  assert.equal(smartDate(at(new Date(2024, 4, 10, 14, 53)), now, 'en'), '7 minutes ago')
  assert.equal(smartDate(at(new Date(2024, 4, 10, 9, 5)), now, 'ja'), '今日 09:05')
  assert.equal(smartDate(at(new Date(2024, 4, 9, 9, 37)), now, 'ja'), '昨日 09:37')
  assert.equal(smartDate(at(new Date(2024, 4, 9, 9, 37)), now, 'en'), 'Yesterday 09:37')
  assert.equal(smartDate(at(new Date(2023, 0, 2, 3, 4)), now, 'ja'), '2023/01/02 03:04')
  assert.equal(smartDate(at(new Date(2023, 0, 2, 3, 4)), now, 'en'), '2023/01/02 03:04')
})
