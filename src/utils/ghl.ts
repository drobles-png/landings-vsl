/**
 * Envíos a GoHighLevel con el contrato estándar (ver references/contrato-ghl.md).
 * Todos los webhooks de la subcuenta actualizan el MISMO contacto (GHL deduplica por email/teléfono
 * si la desduplicación está activa), así que el avance de etapa reutiliza el webhook de contacto.
 */
import { FUNNEL_TAG, GHL_CONTACT_WEBHOOK } from '@/config/funnel'
import { getStoredFbParams } from './fbclid'

export function generateEventId(prefix = 'evt'): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2)}`
}

const IS_LOCALHOST = /^(localhost|127\.0\.0\.1)$/.test(window.location.hostname)
// En localhost no sale nada al CRM del cliente (solo se ve en consola como [GHL stub]),
// salvo que la página se abra con ?ghl=1 para probar los workflows a propósito.
const LOCAL_STUB = IS_LOCALHOST && !new URLSearchParams(window.location.search).has('ghl')

/** Evento de Meta que acompaña a un envío: sale solo si GHL recibió el lead. */
export interface MetaEvent {
  event: string
  custom: Record<string, unknown>
}

/**
 * Manda el lead por /api/lead: el servidor lo entrega a GHL (con reintentos) y recién entonces
 * manda la CAPI a Meta. El Pixel del navegador se dispara después, solo si GHL lo recibió, con el
 * mismo event_id. Así Meta y GHL cuentan los mismos leads. Devuelve true si GHL lo recibió.
 * Nunca lanza: el tracking jamás bloquea la UX (no hace falta esperarla para navegar).
 */
export async function postToGhl(url: string, body: Record<string, unknown>, meta?: MetaEvent): Promise<boolean> {
  if (!url && !meta) return true
  const firePixel = () => meta && fbq('track', meta.event, meta.custom, { eventID: body.event_id })

  if (LOCAL_STUB) {
    console.info('[GHL stub]', body.etapa, body, meta?.event ?? '')
    firePixel()
    return true
  }
  if (IS_LOCALHOST) {
    // Local con ?ghl=1 (sin servidor de Vercel): directo al webhook para probar los workflows.
    if (url) {
      await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), keepalive: true }).catch(() => {})
    }
    firePixel()
    return true
  }

  let ok = false
  try {
    const res = await fetch('/api/lead', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ webhook_url: url, payload: body, meta }),
      keepalive: true, // si cierran la pestaña, el servidor igual entrega el lead y la CAPI
    })
    ok = res.ok
    if (!ok) console.warn('[lead] GHL no recibió el envío', body.etapa, body.event_id, res.status)
  } catch {
    console.warn('[lead] sin conexión con /api/lead', body.etapa, body.event_id)
  }
  if (ok) firePixel()
  return ok
}

export interface ContactoNota {
  nombre?: string
  apellido?: string
  email?: string
  telefono?: string
  ciudad?: string
  pais?: string
}

const SEP = '━━━━━━━━━━━━━━━━━━━━━━━━'

/**
 * Nota legible para el CRM. Va en `nota` y `notas` (el workflow usa cualquiera).
 * @param titulo   primera línea, ej. "✅ CALIFICA" o "📝 NUEVO REGISTRO"
 * @param detalle  pares etiqueta → valor legible (usar siempre la versión _label)
 */
export function buildNota(
  titulo: string,
  contacto: ContactoNota,
  detalle: Record<string, string> = {},
  eventId = '',
): string {
  const fb = getStoredFbParams()
  const origen = (
    ['fbclid', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'utm_id'] as const
  )
    .filter((k) => fb[k])
    .map((k) => `${k}=${fb[k]}`)

  return [
    `${titulo} — ${FUNNEL_TAG}`,
    SEP,
    `👤 ${`${contacto.nombre ?? ''} ${contacto.apellido ?? ''}`.trim() || '—'}`,
    `📧 ${contacto.email || '—'}`,
    `📱 ${contacto.telefono || '—'}`,
    ...(contacto.ciudad ? [`🏙️ ${contacto.ciudad}`] : []),
    ...(contacto.pais ? [`🌎 ${contacto.pais}`] : []),
    ...(Object.keys(detalle).length ? [SEP, ...Object.entries(detalle).map(([k, v]) => `${k}: ${v}`)] : []),
    SEP,
    origen.length ? `📣 Origen: ${origen.join(' · ')}` : '📣 Origen: directo / orgánico (sin fbclid ni UTM)',
    `🕐 ${new Date().toLocaleString('es-EC', { timeZone: 'America/Guayaquil' })}`,
    ...(eventId ? [`🔑 event_id: ${eventId}`] : []),
  ].join('\n')
}

/**
 * Payload estándar: contacto + etapa + tags + nota/notas + event_id + atribución.
 * `extra` agrega campos de la etapa (respuestas, *_label, califica, resultado…).
 */
export function buildPayload(
  etapa: string,
  contacto: ContactoNota,
  opts: { tags: string[]; titulo: string; detalle?: Record<string, string>; eventId?: string; extra?: Record<string, unknown> },
): Record<string, unknown> {
  const event_id = opts.eventId ?? generateEventId(etapa)
  const nota = buildNota(opts.titulo, contacto, opts.detalle, event_id)
  return {
    ...contacto,
    etapa,
    // ads-bakano: todo lead que llega de una landing de Bakano (pauta de Bakano) va marcado así en GHL
    tags: [FUNNEL_TAG, 'ads-bakano', ...opts.tags],
    nota,
    notas: nota,
    event_id,
    timestamp: new Date().toISOString(),
    url_pagina: window.location.href,
    ...getStoredFbParams(),
    ...(opts.extra ?? {}),
  }
}

/** Avance de etapa del mismo contacto por el webhook de contacto (+ su evento de Meta, si tiene). */
export function trackStage(
  etapa: string,
  contacto: ContactoNota,
  opts: { tags: string[]; titulo: string; detalle?: Record<string, string>; eventId?: string; extra?: Record<string, unknown> },
  meta?: MetaEvent,
): Promise<boolean> {
  return postToGhl(GHL_CONTACT_WEBHOOK, buildPayload(etapa, contacto, opts), meta)
}

export function fbq(...args: unknown[]) {
  ;(window as unknown as { fbq?: (...a: unknown[]) => void }).fbq?.(...args)
}
