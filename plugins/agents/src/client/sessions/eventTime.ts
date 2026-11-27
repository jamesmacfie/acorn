// Building an `Intl.DateTimeFormat` costs hundreds of times what formatting with one does, and this
// runs for every transcript card and every sidebar row's tooltip. So each locale and zone builds its
// pair once.
const formatters = new Map<string, { short: Intl.DateTimeFormat; full: Intl.DateTimeFormat }>()

// The device's zone, read again only when its offset moves, since reading it builds a formatter too.
// An offset is how a zone change shows (travel, daylight saving) without asking for the zone.
let deviceZone: { offset: number; name: string } | undefined
function deviceTimeZone(): string {
  const offset = new Date().getTimezoneOffset()
  if (deviceZone?.offset !== offset) deviceZone = { offset, name: Intl.DateTimeFormat().resolvedOptions().timeZone }
  return deviceZone.name
}

/** The Node stores an instant. The reader's device decides how that instant is displayed. */
export function eventTime(at: number, locale?: string, timeZone = deviceTimeZone()): { short: string; full: string } {
  const key = `${locale ?? ''} ${timeZone}`
  let pair = formatters.get(key)
  if (!pair) {
    pair = {
      short: new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit', timeZone }),
      full: new Intl.DateTimeFormat(locale, {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        second: '2-digit',
        timeZoneName: 'shortOffset',
        timeZone,
      }),
    }
    formatters.set(key, pair)
  }
  const date = new Date(at)
  return { short: pair.short.format(date), full: `${pair.full.format(date)} · ${timeZone}` }
}
