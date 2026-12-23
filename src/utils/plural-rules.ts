/**
 * Creates an Intl.PluralRules instance, falling back to English ('en')
 * if the given locale is not a valid BCP 47 language tag.
 *
 * This allows projects to use custom locale codes (e.g. 'E', 'F')
 * that are not recognized by the Intl API.
 */
export function safePluralRules (locale: string, options?: Intl.PluralRulesOptions): Intl.PluralRules {
  try {
    return new Intl.PluralRules(locale, options)
  } catch {
    return new Intl.PluralRules('en', options)
  }
}

const pluralForms = ['zero', 'one', 'two', 'few', 'many', 'other']

/**
 * Where i18next looks for the text of a missing ordinal key, in its order:
 * `place_ordinal_two` -> `place_two`, `place` (the base key, last).
 *
 * @returns undefined for a key that is no ordinal form
 */
export function getOldOrdinalKeys (key: string, pluralSeparator: string): string[] | undefined {
  const infix = `${pluralSeparator}ordinal${pluralSeparator}`
  const at = key.lastIndexOf(infix)
  const form = key.slice(at + infix.length)
  if (at < 1 || !pluralForms.includes(form)) return undefined
  const base = key.slice(0, at)
  return [`${base}${pluralSeparator}${form}`, base]
}
