// Study logging in the browser: whether a session is being recorded (the
// backend is the source of truth, so a recording survives page reloads), and
// logEvent(), which the game calls at every decision a child makes.
//
// Events are queued and sent about once a second, in order; with nothing
// recording they are dropped. Pictures go in their own request (keepalive
// requests are capped at 64 KB).

import { useSyncExternalStore } from 'react'
import { endStudySession, sendStudyEvents, startStudySession, studyStatus, type StudyEventIn, type StudySessionMeta } from '../api/study'
import { loadCustomPoses } from '../poseDesigner/customPoses'

export type StudyState =
  /** Not asked the server yet (or it's unreachable). */
  | { kind: 'unknown' }
  /** Not recording. `declined`: the facilitator chose to play without recording (this tab). */
  | { kind: 'off'; declined: boolean }
  | { kind: 'recording'; session: StudySessionMeta }

const DECLINED_KEY = 'coral.study.declined'
const FLUSH_MS = 1000
const RETRY_MS = 3000

let state: StudyState = { kind: 'unknown' }
const listeners = new Set<() => void>()
let queue: StudyEventIn[] = []
let flushTimer: ReturnType<typeof setTimeout> | undefined
let sending: Promise<void> = Promise.resolve()

function set(next: StudyState) {
  state = next
  listeners.forEach((l) => l())
}

const declined = () => sessionStorage.getItem(DECLINED_KEY) === '1'

/** The recording state, kept current. */
export function useStudy(): StudyState {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    () => state,
  )
}

export const isRecording = () => state.kind === 'recording'

/** Ask the server whether a session is recording. Retries while it's unreachable. */
export async function refreshStudy(): Promise<void> {
  try {
    const active = await studyStatus()
    set(active ? { kind: 'recording', session: active } : { kind: 'off', declined: declined() })
    scheduleFlush()
  } catch {
    setTimeout(refreshStudy, RETRY_MS)
  }
}

export async function startRecording(group: string): Promise<void> {
  sessionStorage.removeItem(DECLINED_KEY)
  const session = await startStudySession(group)
  set({ kind: 'recording', session })
}

/** Play on without recording (asked again in a new tab). */
export function declineRecording(): void {
  sessionStorage.setItem(DECLINED_KEY, '1')
  set({ kind: 'off', declined: true })
}

/** Show the start screen again (after "Play without recording"). */
export function offerRecording(): void {
  sessionStorage.removeItem(DECLINED_KEY)
  set({ kind: 'off', declined: false })
}

/** End the recording; false if the password is wrong. Sends what's queued first. */
export async function endRecording(password: string): Promise<boolean> {
  if (state.kind !== 'recording') return true
  await flush()
  const result = await endStudySession(state.session.id, password)
  if (result === 'wrong-password') return false
  set({ kind: 'off', declined: false })
  return true
}

/** Record something the child did (or that happened to them). No-op unless recording. */
export function logEvent(type: string, data: Record<string, unknown> = {}, imageB64?: string | null): void {
  if (state.kind === 'off') return
  queue.push({ t: Date.now(), type, data, ...(imageB64 ? { image_b64: imageB64 } : {}) })
  scheduleFlush()
}

function scheduleFlush() {
  if (flushTimer || queue.length === 0) return
  flushTimer = setTimeout(() => {
    flushTimer = undefined
    flush()
  }, FLUSH_MS)
}

/** Send the queue, in order: pictures one per request, the rest together. */
function flush(keepalive = false): Promise<void> {
  sending = sending.then(async () => {
    if (state.kind === 'off') queue = []
    if (state.kind !== 'recording' || queue.length === 0) return
    const { id } = state.session
    const batch = queue
    queue = []
    const groups: StudyEventIn[][] = []
    for (const e of batch) {
      const last = groups[groups.length - 1]
      if (e.image_b64 || !last || last[0].image_b64) groups.push([e])
      else last.push(e)
    }
    for (const g of groups) {
      try {
        const res = await sendStudyEvents(id, g, keepalive && !g[0].image_b64)
        if (res.status === 409) return void refreshStudy() // ended elsewhere
      } catch (e) {
        console.warn('study log: events not sent, will retry', e)
        queue = [...batch.slice(batch.indexOf(g[0])), ...queue]
        setTimeout(scheduleFlush, RETRY_MS)
        return
      }
    }
  })
  return sending
}

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => void flush(true))
}

// ── Helpers for what goes in an event ────────────────────────────────────────

/** A move as logged: enough to draw it later even if it's changed or deleted. */
export interface LoggedPose {
  id: string
  name: string
  pulses: Record<string, number>
}

/** The child's moves by id, for events that refer to moves by id. */
export function movesById(ids?: Iterable<string>): Record<string, LoggedPose> {
  const want = ids ? new Set(ids) : null
  return Object.fromEntries(loadCustomPoses().filter((p) => !want || want.has(p.id)).map((p) => [p.id, p]))
}
