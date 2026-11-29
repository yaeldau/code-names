import { describe, expect, it } from 'vitest'
import { jerusalemDateTime } from '@/lib/admin/datetime'

describe('jerusalemDateTime ("מחובר מאז" column)', () => {
  it('winter (IST, UTC+2): date DD/MM/YYYY + 24-hour HH:mm', () => {
    expect(jerusalemDateTime('2026-11-29T09:12:57.826635+00:00')).toEqual({ date: '29/11/2026', time: '11:12' })
  })

  it('summer (IDT, UTC+3), including a date that rolls over to the next Israel day', () => {
    expect(jerusalemDateTime('2026-07-01T09:05:00Z')).toEqual({ date: '01/07/2026', time: '12:05' })
    expect(jerusalemDateTime('2026-07-01T21:30:00Z')).toEqual({ date: '02/07/2026', time: '00:30' })
  })

  it('daylight-saving switches (27 Mar 2026 02:00→03:00, 25 Oct 2026 02:00→01:00)', () => {
    expect(jerusalemDateTime('2026-03-26T23:59:00Z')).toEqual({ date: '27/03/2026', time: '01:59' })
    expect(jerusalemDateTime('2026-03-27T00:00:00Z')).toEqual({ date: '27/03/2026', time: '03:00' })
    expect(jerusalemDateTime('2026-10-24T22:59:00Z')).toEqual({ date: '25/10/2026', time: '01:59' })
    expect(jerusalemDateTime('2026-10-24T23:00:00Z')).toEqual({ date: '25/10/2026', time: '01:00' })
  })

  it('midnight is 00:mm, never 24:mm; output is plain digits with / and :', () => {
    const r = jerusalemDateTime('2026-11-28T22:07:00Z')!
    expect(r).toEqual({ date: '29/11/2026', time: '00:07' })
    expect(r.date).toMatch(/^\d{2}\/\d{2}\/\d{4}$/)
    expect(r.time).toMatch(/^\d{2}:\d{2}$/)
  })

  it('always returns the date, even for a connection from today', () => {
    expect(jerusalemDateTime(new Date().toISOString())?.date).toMatch(/^\d{2}\/\d{2}\/\d{4}$/)
  })

  it('missing or invalid timestamps → null (rendered as "—")', () => {
    for (const bad of [null, undefined, '', '   ', 'yesterday', 'not-a-date']) expect(jerusalemDateTime(bad)).toBeNull()
  })
})
