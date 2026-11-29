'use server'

import { cookies } from 'next/headers'
import { createClient } from '@supabase/supabase-js'
import { ADMIN_SESSION_COOKIE, verifyAdminSession } from '@/lib/admin/session'
import { clearFeedbackComment, type ClearCommentResult } from '@/lib/admin/feedback'

/**
 * Admin-only: permanently clear one written end-of-game comment. A Server
 * Action — Next.js accepts it only as a same-origin POST (Origin/Host check),
 * and the admin session cookie is httpOnly, SameSite=Lax and scoped to /admin.
 * The session is verified HERE on the server, independently of middleware.
 */
export async function deleteFeedbackComment(id: string): Promise<ClearCommentResult> {
  const session = (await cookies()).get(ADMIN_SESSION_COOKIE)?.value
  if (!(await verifyAdminSession(session))) return { ok: false, error: 'unauthorized' }
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !serviceKey) return { ok: false, error: 'failed' }
  return clearFeedbackComment({
    service: createClient(url, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
      // Fail within 10 s instead of leaving the admin waiting on a hung connection.
      global: { fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(10_000) }) },
    }),
    id,
    authorized: true,
  })
}
