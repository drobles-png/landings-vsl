import type { VercelRequest, VercelResponse } from '@vercel/node'
import { ALLOWED_EVENTS, isSameOrigin, sendMetaEvent, type MetaEventInput } from './_meta.js'

// Conversions API para eventos que NO pasan por GHL (hoy solo ViewContent).
// Los eventos con contacto (registro, Lead, Schedule, checkout, Purchase) salen por /api/lead,
// que primero entrega el lead a GHL y recién ahí avisa a Meta.
export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method not allowed' })
    return
  }
  if (!isSameOrigin(req)) {
    res.status(403).json({ error: 'Forbidden' })
    return
  }

  const body = (req.body ?? {}) as Partial<MetaEventInput>
  if (typeof body.event_name !== 'string' || typeof body.event_id !== 'string' || !body.event_id) {
    res.status(400).json({ error: 'event_name y event_id son requeridos' })
    return
  }
  if (!ALLOWED_EVENTS.has(body.event_name)) {
    res.status(400).json({ error: 'event_name no permitido' })
    return
  }

  const result = await sendMetaEvent(req, body as MetaEventInput)
  if (result.status === 'skipped') res.status(200).json({ skipped: true })
  else if (result.status === 'ok') res.status(200).json(result.body)
  else res.status(502).json(result.body ?? { error: 'CAPI request failed' })
}
