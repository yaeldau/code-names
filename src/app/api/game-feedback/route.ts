import { NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { handleGameFeedback, readBodyLimited } from '@/lib/game-feedback-server'
import { MAX_FEEDBACK_BODY_BYTES } from '@/lib/game-feedback'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * Optional end-of-game feedback. Reads only the JSON body — never the IP,
 * cookies or other request metadata — and stores via the service role
 * (migration 015). Called only when a player explicitly submits feedback.
 */
export async function POST(request: Request) {
  const reply = (status: number, body: object) => {
    const res = NextResponse.json(body, { status })
    res.headers.set('Cache-Control', 'no-store')
    return res
  }
  try {
    // Fast path on the declared size; the actual body is also capped while reading.
    if (Number(request.headers.get('content-length') ?? '0') > MAX_FEEDBACK_BODY_BYTES) return reply(413, { error: 'too_large' })
    const rawBody = await readBodyLimited(request.body)
    if (rawBody === null) return reply(413, { error: 'too_large' })
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL
    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY
    if (!url || !serviceKey) return reply(503, { error: 'not_available' })
    const result = await handleGameFeedback({
      service: createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } }),
      rawBody,
    })
    return reply(result.status, result.body)
  } catch (err) {
    console.error('[game-feedback] unhandled error', err instanceof Error ? err.name : 'unknown')
    return reply(503, { error: 'unavailable' })
  }
}
