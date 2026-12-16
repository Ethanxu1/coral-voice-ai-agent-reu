// Study logging calls on the main backend (:8000): recording a session, and
// reading sessions back in the log viewer. See backend/app/api/routes/study.py.

import { SERVER_BASE } from '../config'
import { postJSON } from './http'

const BASE = `${SERVER_BASE}/study`

export interface StudySessionMeta {
  id: string
  group: string
  started_at: string
  ended_at: string | null
  imported_from?: string
}

export interface StudySessionSummary extends StudySessionMeta {
  title: string
  tags: string[]
  events: number
}

/** What gets sent: `t` is when it happened (ms), `type` "area.what". */
export interface StudyEventIn {
  t: number
  type: string
  data: Record<string, unknown>
  image_b64?: string
}

/** As stored: numbered, with the server's time and a snapshot file name. */
export interface StudyEvent {
  seq: number
  t: number
  at: string
  type: string
  data: Record<string, any>
  image?: string
}

export interface EventNote {
  tags: string[]
  note: string
}

export interface Annotations {
  title: string
  notes: string
  tags: string[]
  events: Record<string, EventNote>
}

export interface StudySession {
  meta: StudySessionMeta
  events: StudyEvent[]
  annotations: Partial<Annotations>
}

async function getJSON<T>(url: string): Promise<T> {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`${url} failed: ${res.status}`)
  return res.json()
}

/** The session recording now, or null. */
export async function studyStatus(): Promise<StudySessionMeta | null> {
  return (await getJSON<{ active: StudySessionMeta | null }>(`${BASE}/status`)).active
}

export const startStudySession = (group: string) => postJSON<StudySessionMeta>(`${BASE}/sessions`, { group }, 'start session')

/** End a recording; the facilitator password guards it. */
export async function endStudySession(id: string, password: string): Promise<'ok' | 'wrong-password'> {
  const res = await fetch(`${BASE}/sessions/${id}/end`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
  })
  if (res.status === 403) return 'wrong-password'
  if (!res.ok) throw new Error(`end session failed: ${res.status}`)
  return 'ok'
}

/** Send events; `keepalive` lets the last batch outlive a page unload. 409: the session has ended. */
export async function sendStudyEvents(id: string, events: StudyEventIn[], keepalive = false): Promise<Response> {
  return fetch(`${BASE}/sessions/${id}/events`, {
    method: 'POST',
    keepalive,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ events }),
  })
}

export async function listStudySessions(): Promise<StudySessionSummary[]> {
  return (await getJSON<{ sessions: StudySessionSummary[] }>(`${BASE}/sessions`)).sessions
}

export const getStudySession = (id: string) => getJSON<StudySession>(`${BASE}/sessions/${id}`)

export const studyImageUrl = (id: string, name: string) => `${BASE}/sessions/${id}/images/${name}`

export const studyExportUrl = (id: string) => `${BASE}/sessions/${id}/export`

export async function saveAnnotations(id: string, annotations: Annotations): Promise<void> {
  const res = await fetch(`${BASE}/sessions/${id}/annotations`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(annotations),
  })
  if (!res.ok) throw new Error(`save notes failed: ${res.status}`)
}

export async function importStudySession(file: File): Promise<StudySessionMeta> {
  const res = await fetch(`${BASE}/import`, { method: 'POST', headers: { 'Content-Type': 'application/zip' }, body: file })
  if (!res.ok) {
    const body = await res.json().catch(() => null)
    throw new Error(body?.detail ?? `import failed: ${res.status}`)
  }
  return res.json()
}

/** Whether the study portal has this session. `uploaded` is null when the
 *  portal can't say (`error` says why); `configured` false: no portal set up. */
export interface PortalStatus {
  configured: boolean
  uploaded: boolean | null
  error: string | null
}

export const getPortalStatus = (id: string) => getJSON<PortalStatus>(`${BASE}/sessions/${id}/portal`)

/** Upload this session to the study portal now; throws with the reason if it didn't go. */
export async function uploadToPortal(id: string): Promise<void> {
  const res = await fetch(`${BASE}/sessions/${id}/portal`, { method: 'POST' })
  if (!res.ok) {
    const body = await res.json().catch(() => null)
    throw new Error(body?.detail ?? `upload failed: ${res.status}`)
  }
}
