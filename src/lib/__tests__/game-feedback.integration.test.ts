/**
 * End-of-game feedback (migration 015) — integration tests against an
 * ISOLATED local Supabase. Exercises the real server handler and the real
 * admin queries. Skipped unless SUPABASE_TEST_* is set; refuses any
 * non-localhost URL. Test rows are removed afterwards.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { handleGameFeedback } from '@/lib/game-feedback-server'
import { clearFeedbackComment, getFeedbackPage } from '@/lib/admin/feedback'

const url = process.env.SUPABASE_TEST_URL ?? ''
const anonKey = process.env.SUPABASE_TEST_ANON_KEY ?? ''
const serviceKey = process.env.SUPABASE_TEST_SERVICE_ROLE_KEY ?? ''
const dockerDb = process.env.SUPABASE_TEST_DOCKER_DB ?? ''
const isLocal = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(url)
const describeIntegration = url && anonKey && serviceKey && isLocal && process.env.SUPABASE_TEST_PRE015 !== '1' ? describe : describe.skip
const itDocker = dockerDb === 'supabase_db_code-names' ? it : it.skip
const psql = (sql: string) => execFileSync('docker', ['exec', '-i', dockerDb, 'psql', '-U', 'postgres', '-d', 'postgres', '-Atq', '-v', 'ON_ERROR_STOP=1'], { input: sql }).toString().trim()

describeIntegration('end-of-game feedback — local Supabase', () => {
  let service: SupabaseClient
  let anon: SupabaseClient
  const ids: string[] = []
  const newId = () => { const id = crypto.randomUUID(); ids.push(id); return id }
  const submit = (o: object, dailyCap?: number) => handleGameFeedback({ service, rawBody: JSON.stringify(o), dailyCap })
  const rowOf = async (id: string) => (await service.from('game_feedback').select('*').eq('id', id).maybeSingle()).data

  beforeAll(async () => {
    service = createClient(url, serviceKey, { auth: { persistSession: false } })
    anon = createClient(url, anonKey, { auth: { persistSession: false } })
  })
  afterAll(async () => {
    if (ids.length) await service.from('game_feedback').delete().in('id', ids)
    // Idle PostgREST connections publish their table statistics up to
    // PGSTAT_IDLE_INTERVAL (10 s) later. Wait them out so this file's writes
    // can't land inside another file's "writes nothing" measurement.
    if (dockerDb) await new Promise((r) => setTimeout(r, 11_000))
  }, 30_000)

  it('each rating is stored with exactly the minimal columns; time rounded to the hour', async () => {
    for (const rating of ['great', 'nice', 'issue']) {
      const id = newId()
      expect(await submit({ id, rating })).toEqual({ status: 200, body: { ok: true } })
      const row = await rowOf(id)
      expect(Object.keys(row!).sort()).toEqual(['comment', 'created_at', 'id', 'rating', 'reasons'])
      expect(row).toMatchObject({ rating, reasons: [], comment: null })
      const t = new Date(row!.created_at)
      expect(t.getUTCMinutes() + t.getUTCSeconds() + t.getUTCMilliseconds()).toBe(0)
    }
  })

  it('negative feedback with zero, one and several reasons, with and without a comment', async () => {
    const cases = [
      { reasons: [], comment: undefined },
      { reasons: ['words'], comment: undefined },
      { reasons: ['technical', 'connection', 'mobile'], comment: 'הלוח נתקע אצלי בטלפון' },
      { reasons: [], comment: 'רק הערה' },
    ]
    for (const c of cases) {
      const id = newId()
      expect((await submit({ id, rating: 'issue', ...c })).status).toBe(200)
      expect(await rowOf(id)).toMatchObject({ reasons: c.reasons, comment: c.comment ?? null })
    }
  })

  it('a malicious comment is stored verbatim as plain text (rendering escapes it)', async () => {
    const id = newId()
    const evil = '<img src=x onerror=alert(1)><script>alert(2)</script> \'; DROP TABLE game_feedback; --'
    expect((await submit({ id, rating: 'issue', comment: evil })).status).toBe(200)
    expect((await rowOf(id))!.comment).toBe(evil)
  })

  it('retries and duplicate clicks: the same submission id is stored once (sequential and 10× concurrent)', async () => {
    const id = newId()
    for (let i = 0; i < 5; i++) expect((await submit({ id, rating: 'great' })).status).toBe(200)
    const id2 = newId()
    const res = await Promise.all(Array.from({ length: 10 }, () => submit({ id: id2, rating: 'nice' })))
    expect(res.every((r) => r.status === 200)).toBe(true)
    const { count } = await service.from('game_feedback').select('id', { count: 'exact', head: true }).in('id', [id, id2])
    expect(count).toBe(2)
  })

  it('global rolling-24h cap: concurrent submissions never overshoot it; retries of stored ones still succeed', async () => {
    const { count: before } = await service.from('game_feedback').select('id', { count: 'exact', head: true }).gt('created_at', new Date(Date.now() - 86_400_000).toISOString())
    const cap = (before ?? 0) + 3
    const res = await Promise.all(Array.from({ length: 12 }, () => submit({ id: newId(), rating: 'great' }, cap)))
    expect(res.filter((r) => r.status === 200)).toHaveLength(3)
    expect(res.filter((r) => r.status === 429)).toHaveLength(9)
    const storedId = ids[ids.length - 12 + res.findIndex((r) => r.status === 200)]
    expect((await submit({ id: storedId, rating: 'great' }, cap)).status).toBe(200) // duplicate answered before the cap
  })

  it('database constraints back up the API validation (direct RPC with bad values is rejected)', async () => {
    for (const args of [
      { p_id: crypto.randomUUID(), p_rating: 'love', p_reasons: [], p_comment: null, p_daily_cap: 1000 },
      { p_id: crypto.randomUUID(), p_rating: 'great', p_reasons: ['words'], p_comment: null, p_daily_cap: 1000 },
      { p_id: crypto.randomUUID(), p_rating: 'issue', p_reasons: ['nope'], p_comment: null, p_daily_cap: 1000 },
      { p_id: crypto.randomUUID(), p_rating: 'issue', p_reasons: [], p_comment: 'x'.repeat(501), p_daily_cap: 1000 },
    ]) {
      const { error } = await service.rpc('game_feedback_submit', args)
      expect(error?.code, JSON.stringify(args).slice(0, 60)).toBe('23514')
    }
  })

  it('public clients can neither read, write nor call anything', async () => {
    expect((await anon.from('game_feedback').select('*').limit(1)).error?.code).toBe('42501')
    expect((await anon.from('game_feedback').insert({ id: crypto.randomUUID(), rating: 'great' })).error?.code).toBe('42501')
    expect((await anon.rpc('game_feedback_submit', { p_id: crypto.randomUUID(), p_rating: 'great', p_reasons: [], p_comment: null, p_daily_cap: 9 })).error?.code).toBe('42501')
    expect((await anon.rpc('admin_feedback_summary', { p_days: null })).error?.code).toBe('42501')
  })

  itDocker('privileges: no API-role access, no PUBLIC grants; no IP / device / game columns exist', () => {
    expect(psql(`SELECT count(*) FROM unnest(ARRAY['anon','authenticated']) r, unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) p WHERE has_table_privilege(r,'public.game_feedback',p)`)).toBe('0')
    expect(psql(`SELECT count(*) FROM pg_proc p, LATERAL aclexplode(p.proacl) a WHERE p.proname IN ('game_feedback_submit','admin_feedback_summary','admin_feedback_clear_comment') AND a.grantee = 0`)).toBe('0')
    expect(psql(`SELECT string_agg(privilege_type || '(' || column_name || ')', ',') FROM information_schema.column_privileges WHERE table_name='game_feedback' AND grantee='service_role' AND privilege_type='UPDATE'`)).toBe('UPDATE(comment)')
    expect(psql(`SELECT string_agg(column_name, ',' ORDER BY column_name) FROM information_schema.columns WHERE table_name='game_feedback'`)).toBe('comment,created_at,id,rating,reasons')
  })

  it('a submission id can never overwrite stored feedback; a duplicate at the cap succeeds without using capacity', async () => {
    const id = newId()
    expect((await submit({ id, rating: 'issue', reasons: ['words'], comment: 'מקור' })).status).toBe(200)
    expect((await submit({ id, rating: 'great' })).status).toBe(200) // same id, other content: ignored
    expect(await rowOf(id)).toMatchObject({ rating: 'issue', reasons: ['words'], comment: 'מקור' })
    const { count } = await service.from('game_feedback').select('id', { count: 'exact', head: true }).gt('created_at', new Date(Date.now() - 86_400_000).toISOString())
    const atCap = count ?? 0
    expect((await submit({ id, rating: 'issue', reasons: ['words'], comment: 'מקור' }, atCap)).status).toBe(200) // retry at the cap
    expect((await submit({ id: newId(), rating: 'great' }, atCap)).status).toBe(429) // a new one is refused
    const { count: after } = await service.from('game_feedback').select('id', { count: 'exact', head: true }).gt('created_at', new Date(Date.now() - 86_400_000).toISOString())
    expect(after).toBe(atCap)
  })

  it('the 2 KB limit applies to the actual body, whatever Content-Length claims', async () => {
    const padded = JSON.stringify({ id: crypto.randomUUID(), rating: 'great', pad: 'x'.repeat(2100) })
    expect((await handleGameFeedback({ service, rawBody: padded })).status).toBe(413)
  })

  it('admin comment deletion: clears only the text, keeps rating/reasons/time; repeats harmless; unauthorized does nothing', async () => {
    const id = newId()
    expect((await submit({ id, rating: 'issue', reasons: ['mobile', 'words'], comment: 'למחיקה' })).status).toBe(200)
    const before = await rowOf(id)
    expect(await clearFeedbackComment({ service, id, authorized: false })).toEqual({ ok: false, error: 'unauthorized' })
    expect((await rowOf(id))!.comment).toBe('למחיקה')
    expect(await clearFeedbackComment({ service, id: 'not-a-uuid', authorized: true })).toEqual({ ok: false, error: 'invalid' })
    expect(await clearFeedbackComment({ service, id, authorized: true })).toEqual({ ok: true })
    expect(await rowOf(id)).toEqual({ ...before, comment: null })
    expect(await clearFeedbackComment({ service, id, authorized: true })).toEqual({ ok: true }) // repeat
    expect(await clearFeedbackComment({ service, id: crypto.randomUUID(), authorized: true })).toEqual({ ok: true }) // nothing there
    const { data } = await service.rpc('admin_feedback_clear_comment', { p_id: id })
    expect(data).toBe('already_cleared')
  })

  it('public clients cannot clear comments or update feedback directly', async () => {
    const id = newId()
    await submit({ id, rating: 'issue', comment: 'נשאר' })
    expect((await anon.rpc('admin_feedback_clear_comment', { p_id: id })).error?.code).toBe('42501')
    expect((await anon.from('game_feedback').update({ comment: null }).eq('id', id)).error?.code).toBe('42501')
    expect((await rowOf(id))!.comment).toBe('נשאר')
  })

  it('after deleting a comment the dashboard keeps the rating and reason counts, minus one comment', async () => {
    const id = newId()
    await submit({ id, rating: 'issue', reasons: ['technical'], comment: 'הערה שתימחק' })
    const before = await getFeedbackPage(service, '7', 1)
    await clearFeedbackComment({ service, id, authorized: true })
    const after = await getFeedbackPage(service, '7', 1)
    if (before.state !== 'ok' || after.state !== 'ok') throw new Error('dashboard')
    expect(after.summary.total).toBe(before.summary.total)
    expect(after.summary.issue).toBe(before.summary.issue)
    expect(after.summary.reasons.find((r) => r.value === 'technical')!.count).toBe(before.summary.reasons.find((r) => r.value === 'technical')!.count)
    expect(after.summary.comments).toBe(before.summary.comments - 1)
    expect(after.comments.some((c) => c.id === id)).toBe(false)
  })

  it('admin aggregates: totals, distribution, reasons (can exceed issue count), date filters, paginated comments only', async () => {
    // Fixtures at known ages (service role = test setup only).
    const day = 86_400_000
    const mk = (rating: string, ageDays: number, reasons: string[] = [], comment: string | null = null) => {
      const id = newId()
      return { id, rating, reasons, comment, created_at: new Date(Date.now() - ageDays * day).toISOString() }
    }
    const before = { d7: await getFeedbackPage(service, '7', 1), d30: await getFeedbackPage(service, '30', 1), all: await getFeedbackPage(service, 'all', 1) }
    const rows = [mk('great', 1), mk('nice', 3), mk('issue', 2, ['words', 'mobile'], 'הערה חדשה'), mk('issue', 20, ['words']), mk('great', 100, [], null)]
    expect((await service.from('game_feedback').insert(rows)).error).toBeNull()
    const after = { d7: await getFeedbackPage(service, '7', 1), d30: await getFeedbackPage(service, '30', 1), all: await getFeedbackPage(service, 'all', 1) }
    for (const k of ['d7', 'd30', 'all'] as const) { expect(before[k].state).toBe('ok'); expect(after[k].state).toBe('ok') }
    const s = (x: typeof after.d7) => (x.state === 'ok' ? x.summary : null)!
    expect(s(after.d7).total - s(before.d7).total).toBe(3)
    expect(s(after.d30).total - s(before.d30).total).toBe(4)
    expect(s(after.all).total - s(before.all).total).toBe(5)
    expect(s(after.d7).issue - s(before.d7).issue).toBe(1)
    const words = (x: ReturnType<typeof s>) => x.reasons.find((r) => r.value === 'words')!.count
    expect(words(s(after.d30)) - words(s(before.d30))).toBe(2)
    const a = after.d7.state === 'ok' ? after.d7 : null
    expect(a!.comments.some((c) => c.comment === 'הערה חדשה')).toBe(true)
    expect(a!.comments.every((c) => typeof c.comment === 'string' && c.comment.length > 0)).toBe(true)
    expect(Object.keys(a!.comments[0]).sort()).toEqual(['comment', 'createdAt', 'id', 'reasons']) // id only for the admin delete action
  })
})

// Run with SUPABASE_TEST_PRE015=1 against a database WITHOUT migration 015 (production today).
const describePre015 = url && anonKey && serviceKey && isLocal && process.env.SUPABASE_TEST_PRE015 === '1' ? describe : describe.skip
describePre015('end-of-game feedback — database without migration 015', () => {
  it('submissions answer 503 not_available (the UI shows a retryable error, never success); admin shows unavailable', async () => {
    const service = createClient(url, serviceKey, { auth: { persistSession: false } })
    expect(await handleGameFeedback({ service, rawBody: JSON.stringify({ id: crypto.randomUUID(), rating: 'great' }) }))
      .toEqual({ status: 503, body: { error: 'not_available' } })
    expect(await getFeedbackPage(service, '30', 1)).toEqual({ state: 'unavailable' })
  })
})
