import type { VercelRequest } from '@vercel/node'
import { createHash } from 'crypto'

// Lógica compartida de la Conversions API de Meta (la usan /api/capi y /api/lead).
// El guion bajo hace que Vercel no lo publique como endpoint.
// El pixel id y el access token viven solo en env vars de Vercel (META_PIXEL_ID, META_CAPI_TOKEN).
const GRAPH_VERSION = 'v23.0'

// Solo los eventos que dispara el funnel. Cualquier otro (ej. un Purchase inventado) se rechaza.
export const ALLOWED_EVENTS = new Set([
  'CompleteRegistration',
  'ViewContent',
  'Lead',
  'Schedule',
  'InitiateCheckout',
  'Purchase',
])

function hostOf(value: string | undefined): string | undefined {
  if (!value) return undefined
  try {
    return new URL(value).host
  } catch {
    return undefined
  }
}

/**
 * La página y /api viven en el mismo deployment, así que el Origin (o el Referer) del navegador
 * debe coincidir con el Host de la petición. Corta el abuso desde otros sitios; no es autenticación.
 */
export function isSameOrigin(req: VercelRequest): boolean {
  const host = (req.headers['x-forwarded-host'] as string | undefined) ?? req.headers.host
  const origin = hostOf(req.headers.origin as string | undefined) ?? hostOf(req.headers.referer)
  return Boolean(host && origin && origin === host)
}

function sha256(value: string): string {
  return createHash('sha256').update(value.trim().toLowerCase()).digest('hex')
}

export interface MetaUserData {
  email?: string
  phone?: string
  firstName?: string
  lastName?: string
  fbc?: string
  fbp?: string
}

export interface MetaEventInput {
  event_name: string
  event_id: string
  event_source_url?: string
  user_data?: MetaUserData
  custom_data?: Record<string, unknown>
}

export type MetaResult =
  | { status: 'skipped' }
  | { status: 'ok'; body: unknown }
  | { status: 'error'; httpStatus?: number; body?: unknown }

/** Manda un evento a Meta. Nunca lanza. Sin pixel o token configurados devuelve `skipped`. */
export async function sendMetaEvent(req: VercelRequest, input: MetaEventInput): Promise<MetaResult> {
  const pixelId = process.env.META_PIXEL_ID
  const token = process.env.META_CAPI_TOKEN
  if (!pixelId || !token) return { status: 'skipped' }

  const u = input.user_data ?? {}
  const forwardedFor = (req.headers['x-forwarded-for'] as string | undefined)?.split(',')[0]?.trim()
  const payload = {
    data: [
      {
        event_name: input.event_name,
        event_time: Math.floor(Date.now() / 1000),
        event_id: input.event_id,
        event_source_url: input.event_source_url,
        action_source: 'website',
        user_data: {
          em: u.email ? [sha256(u.email)] : undefined,
          ph: u.phone ? [sha256(u.phone.replace(/[^\d]/g, ''))] : undefined,
          fn: u.firstName ? [sha256(u.firstName)] : undefined,
          ln: u.lastName ? [sha256(u.lastName)] : undefined,
          fbc: u.fbc || undefined,
          fbp: u.fbp || undefined,
          client_ip_address: forwardedFor,
          client_user_agent: req.headers['user-agent'],
        },
        custom_data: input.custom_data ?? {},
      },
    ],
    ...(process.env.META_CAPI_TEST_EVENT_CODE ? { test_event_code: process.env.META_CAPI_TEST_EVENT_CODE } : {}),
    // En el cuerpo y no en la URL: así el token no queda en logs de proxies ni de Vercel.
    access_token: token,
  }

  try {
    const res = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${pixelId}/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
    const body = await res.json().catch(() => undefined)
    return res.ok ? { status: 'ok', body } : { status: 'error', httpStatus: res.status, body }
  } catch {
    return { status: 'error' }
  }
}
