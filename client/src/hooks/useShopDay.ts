import {useEffect, useState} from 'react'
import {calendarDayBoundsIso, normalizeShopTimezone, todayYmdInTimezone} from '../utils/shopTimezone'

// ISO date-only fields are civil dates. Only timestamps represent instants.
export function shopDate(raw: string | null | undefined, zone: string) {
  if (!raw) return ''
  if (/^\d{4}-\d\d-\d\d$/.test(raw)) return raw
  const date = new Date(raw)
  return Number.isFinite(date.getTime()) ? new Intl.DateTimeFormat('sv-SE', {timeZone: zone}).format(date) : ''
}

export function useShopDay(rawZone?: string) {
  const zone = normalizeShopTimezone(rawZone)
  const [day, setDay] = useState(() => todayYmdInTimezone(zone))
  useEffect(() => {
    let timer: number
    function update() {
      window.clearTimeout(timer)
      const today = todayYmdInTimezone(zone)
      setDay(today)
      const midnight = Date.parse(calendarDayBoundsIso(zone, today).end)
      timer = window.setTimeout(update, Math.max(1000, midnight - Date.now() + 50))
    }
    update()
    window.addEventListener('focus', update)
    window.addEventListener('pageshow', update)
    document.addEventListener('visibilitychange', update)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('focus', update)
      window.removeEventListener('pageshow', update)
      document.removeEventListener('visibilitychange', update)
    }
  }, [zone])
  return {zone, day}
}
