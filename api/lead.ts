import type { VercelRequest, VercelResponse } from '@vercel/node'
import { ALLOWED_EVENTS, isSameOrigin, sendMetaEvent } from './_meta.js'

// Un solo punto de entrada para cada lead: primero GHL (con reintentos), después Meta (CAPI).
// Si GHL no recibe el lead, Meta tampoco (ni CAPI aquí ni Pixel en el navegador, que espera esta
// respuesta). Así Meta y GHL cuentan los mismos leads, y cada fallo queda en los logs de Vercel
// con su event_id (sin datos personales) para poder cuadrar.

const ATTEMPTS = 3
const TIMEOUT_MS = 6000
const BACKOFF_MS = [0, 500, 1500]

/** Solo webhooks entrantes de GoHighLevel (evita usar este endpoint para llamar a cualquier URL). */
function isGhlWebhook(value: string): boolean {
  try {
    const u = new URL(value)
    return u.protocol === 'https:' && (u.hostname === 'leadconnectorhq.com' || u.hostname.endsWith('.leadconnectorhq.com'))
  } catch {
    return false
  }
}

type GhlResult = { status: 'ok' | 'skipped' | 'error'; httpStatus?: number; attempts: number }

async function deliverToGhl(url: string, payload: Record<string, unknown>): Promise<GhlResult> {
  if (!url) return { status: 'skipped', attempts: 0 }
  let httpStatus: number | undefined
  for (let i = 0; i < ATTEMPTS; i++) {
    if (BACKOFF_MS[i]) await new Promise((r) => setTimeout(r, BACKOFF_MS[i]))
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
      httpStatus = res.status
      if (res.ok) return { status: 'ok', httpStatus, attempts: i + 1 }
      // 4xx (salvo 429) no mejora reintentando: webhook borrado o mal copiado
      if (res.status < 500 && res.status !== 429) return { status: 'error', httpStatus, attempts: i + 1 }
    } catch {
      httpStatus = undefined // timeout o red
    }
  }
  return { status: 'error', httpStatus, attempts: ATTEMPTS }
}

interface LeadBody {
  webhook_url?: string
  payload?: Record<string, unknown>
  meta?: { event?: string; custom?: Record<string, unknown> }
}

const str = (v: unknown) => (typeof v === 'string' ? v : '')

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method not allowed' })
    return
  }
  if (!isSameOrigin(req)) {
    res.status(403).json({ error: 'Forbidden' })
    return
  }

  const { webhook_url = '', payload, meta } = (req.body ?? {}) as LeadBody
  const eventId = str(payload?.event_id)
  if (!payload || typeof payload !== 'object' || !eventId) {
    res.status(400).json({ error: 'payload con event_id es requerido' })
    return
  }
  if (webhook_url && !isGhlWebhook(webhook_url)) {
    res.status(400).json({ error: 'webhook_url no es de GoHighLevel' })
    return
  }
  if (meta?.event && !ALLOWED_EVENTS.has(meta.event)) {
    res.status(400).json({ error: 'evento de Meta no permitido' })
    return
  }

  const ghl = await deliverToGhl(webhook_url, payload)

  let metaStatus = 'none'
  if (meta?.event) {
    if (ghl.status === 'error') {
      metaStatus = 'not_sent_ghl_failed'
    } else {
      const r = await sendMetaEvent(req, {
        event_name: meta.event,
        event_id: eventId,
        event_source_url: str(payload.url_pagina),
        user_data: {
          email: str(payload.email),
          phone: str(payload.telefono),
          firstName: str(payload.nombre),
          lastName: str(payload.apellido),
          fbc: str(payload.fbc),
          fbp: str(payload.fbp),
        },
        custom_data: meta.custom ?? {},
      })
      metaStatus = r.status
    }
  }

  // Una línea por lead en los logs de Vercel: sirve para cuadrar con Meta y GHL por event_id.
  const log = JSON.stringify({
    lead: true,
    etapa: str(payload.etapa),
    event_id: eventId,
    ghl: ghl.status,
    ghl_http: ghl.httpStatus ?? null,
    ghl_intentos: ghl.attempts,
    meta_evento: meta?.event ?? null,
    meta: metaStatus,
  })
  if (ghl.status === 'error' || metaStatus === 'error') console.error(log)
  else console.log(log)

  res.status(ghl.status === 'error' ? 502 : 200).json({ ghl: ghl.status, meta: metaStatus })
}
