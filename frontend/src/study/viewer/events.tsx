// How each study-log event reads in the viewer: an icon, a one-line summary,
// and (for the important ones) the pictures: snapshots, poses before/after,
// the conversation, the dance program.

import type { StudyEvent } from '../../api/study'
import { studyImageUrl } from '../../api/study'
import type { LoggedStep } from '../danceEvents'
import type { LoggedPose } from '../studyLog'
import { PoseFigure } from './PoseFigure'

export type Category = 'moves' | 'talk' | 'dance' | 'other'

export const CATEGORY_LABEL: Record<Category, string> = {
  moves: '📸 Making moves',
  talk: '🗣️ Talking to CORAL',
  dance: '💃 Dancing',
  other: '⚙️ Other',
}

export function categoryOf(type: string): Category {
  if (type === 'convo.turn' || type === 'convo.mic_off') return 'talk'
  if (type.startsWith('studio.') || type.startsWith('move')) return 'moves'
  if (type.startsWith('dance.') || type.startsWith('program.')) return 'dance'
  return 'other'
}

/** Bookkeeping rows, shown small (and hidden with "Key moments only"). */
export function isMinor(type: string): boolean {
  return ['studio.step', 'dance.end', 'game.help', 'moves.export', 'program.export', 'studio.close'].includes(type)
}

const STEP_LABEL: Record<string, string> = { snap: '📸 Take a picture', fix: '🗣️ Fix it', name: '⭐ Name it' }
const VIA_LABEL: Record<string, string> = { voice: '🎤 said', typed: '⌨️ typed', idea: '💡 tapped idea', button: '🔘 tapped' }
const ACTION_LABEL: Record<string, string> = {
  propose: 'CORAL suggested a change',
  accept: 'Accepted the change',
  reject: 'Said no to the change',
  done: 'Said they were done',
  chat: 'Chatted',
  error: "CORAL couldn't answer (server)",
}
const MODE_LABEL: Record<string, string> = { dance: 'Danced', simulate: 'Simulated the dance', execute: 'Ran the dance on the real robot' }

const quote = (s: unknown) => `“${String(s ?? '')}”`

/** The icon and one-line summary of an event. */
export function summary(e: StudyEvent): { icon: string; text: string } {
  const d = e.data
  switch (e.type) {
    case 'session.start': return { icon: '●', text: `Session started${d.group ? ` · ${d.group}` : ''}` }
    case 'session.end': return { icon: '■', text: 'Session ended' }
    case 'game.open': return { icon: '💃', text: `Opened the Dance Game (${Object.keys(d.moves ?? {}).length} moves already made)` }
    case 'game.help': return { icon: '❓', text: 'Opened “How to play”' }
    case 'studio.open': return d.mode === 'edit'
      ? { icon: '✏️', text: `Started changing ${quote(d.move?.name)}` }
      : { icon: '＋', text: 'Started a new move' }
    case 'studio.step': return { icon: '→', text: `Step: ${STEP_LABEL[d.step] ?? d.step}` }
    case 'studio.snapshot': return d.ok
      ? { icon: '📸', text: 'Took a picture; CORAL copied the pose' }
      : { icon: '📸', text: `Picture didn't work: ${d.problem ?? 'unknown'}` }
    case 'studio.retake': return { icon: '🔁', text: 'Chose to retake the picture' }
    case 'studio.keep_old': return { icon: '↩', text: 'Kept the old pose instead of a new picture' }
    case 'studio.close': return { icon: '✕', text: d.saved ? 'Closed the move maker (saved)' : `Closed the move maker without saving (at ${STEP_LABEL[d.step] ?? d.step})` }
    case 'move.save': return d.mode === 'edit'
      ? { icon: '⭐', text: d.before?.name && d.before.name !== d.move?.name ? `Saved changes to ${quote(d.before.name)}, renamed ${quote(d.move?.name)}` : `Saved changes to ${quote(d.move?.name)}` }
      : { icon: '⭐', text: `Saved a new move: ${quote(d.move?.name)}` }
    case 'move.delete': return { icon: '🗑️', text: `Deleted ${quote(d.move?.name ?? d.move?.id)}` }
    case 'convo.turn': return { icon: d.action === 'error' ? '⚠️' : '🗣️', text: ACTION_LABEL[d.action] ?? d.action }
    case 'convo.mic_off': return { icon: '🎤', text: 'Microphone stopped working' }
    case 'dance.edit': return { icon: '🧩', text: 'Changed the dance program' }
    case 'dance.play': return { icon: '▶', text: MODE_LABEL[d.mode] ?? 'Danced' }
    case 'dance.end': return { icon: '⏹', text: `Dance ${d.result}` }
    case 'moves.import': return { icon: '📥', text: `Imported moves (${d.imported} new, ${d.skipped} already there)` }
    case 'moves.export': return { icon: '📤', text: 'Exported their moves' }
    case 'program.import': return { icon: '📥', text: 'Imported a dance program' }
    case 'program.export': return { icon: '📤', text: 'Exported the dance program' }
    default: return { icon: '•', text: e.type }
  }
}

// ── Pictures ─────────────────────────────────────────────────────────────────

/** MediaPipe body points joined into a skeleton (shoulders, arms, torso, legs). */
const LIMBS: [number, number][] = [[11, 12], [11, 13], [13, 15], [12, 14], [14, 16], [11, 23], [12, 24], [23, 24], [23, 25], [25, 27], [24, 26], [26, 28]]
const SEEN = 0.5

/** The camera snapshot, with the body points CORAL read the pose from drawn over it. */
function Snapshot({ sessionId, image, landmarks }: { sessionId: string; image?: string; landmarks?: [number, number, number][] }) {
  if (!image) return null
  const seen = (i: number) => landmarks?.[i] && landmarks[i][2] >= SEEN
  return (
    <div className="sl-snapshot">
      <img src={studyImageUrl(sessionId, image)} alt="Camera snapshot" />
      {landmarks && landmarks.length > 0 && (
        <svg viewBox="0 0 1 1" preserveAspectRatio="none">
          {LIMBS.filter(([a, b]) => seen(a) && seen(b)).map(([a, b]) => (
            <line key={`${a}-${b}`} x1={landmarks[a][0]} y1={landmarks[a][1]} x2={landmarks[b][0]} y2={landmarks[b][1]} />
          ))}
        </svg>
      )}
    </div>
  )
}

function Changes({ changes, struck }: { changes?: { label: string; degrees: number }[] | null; struck?: boolean }) {
  if (!changes?.length) return null
  return (
    <ul className={`sl-changes ${struck ? 'struck' : ''}`}>
      {changes.map((c) => (
        <li key={c.label}>{c.label} <b>{c.degrees > 0 ? '+' : ''}{c.degrees}°</b></li>
      ))}
    </ul>
  )
}

const Arrow = () => <span className="sl-arrow">➜</span>

function Turn({ d }: { d: Record<string, any> }) {
  return (
    <div className="sl-turn">
      <div className="sl-said child"><small>{VIA_LABEL[d.via] ?? d.via}</small>{quote(d.text)}</div>
      {d.reply && <div className="sl-said coral"><small>CORAL</small>{d.reply}{d.problem && <em> {d.problem}</em>}</div>}
      {d.action === 'propose' && (
        <div className="sl-poses">
          <PoseFigure pulses={d.pose_before} label="before" />
          <Arrow />
          <PoseFigure pulses={d.proposed_pulses} label="suggested" tone="proposed" />
          <Changes changes={d.changes} />
        </div>
      )}
      {d.action === 'accept' && d.pose_after && (
        <div className="sl-poses">
          <PoseFigure pulses={d.pose_before} label="before" />
          <Arrow />
          <PoseFigure pulses={d.pose_after} label={d.outcome === 'clamped' ? 'after (as far as it could)' : 'after'} tone="after" />
          <Changes changes={d.waiting} />
        </div>
      )}
      {d.action === 'accept' && d.outcome === 'blocked' && <p className="sl-warn">Would have tipped over: pose unchanged.</p>}
      {d.action === 'reject' && <Changes changes={d.waiting} struck />}
    </div>
  )
}

function Program({ steps, moves }: { steps: LoggedStep[]; moves: Record<string, LoggedPose> }) {
  if (steps.length === 0) return <p className="sl-empty">(no blocks under “when Dance! is pressed”)</p>
  return (
    <div className="sl-program">
      {steps.map((s, i) =>
        s.kind === 'pose' ? (
          <PoseFigure key={i} pulses={moves[s.pose]?.pulses} label={`${moves[s.pose]?.name ?? '(deleted move)'}${s.speed !== 'normal' ? ` · ${s.speed}` : ''}`} size={48} />
        ) : (
          <div key={i} className="sl-repeat">
            <span>🔁 ×{s.times}</span>
            <Program steps={s.body} moves={moves} />
          </div>
        ),
      )}
    </div>
  )
}

/** The moves in a program, in order, by name (repeats unrolled once). */
function names(steps: LoggedStep[], moves: Record<string, LoggedPose>): string[] {
  return steps.flatMap((s) => (s.kind === 'pose' ? [moves[s.pose]?.name ?? '?'] : names(s.body, moves)))
}

/** What changed since the program before: added/removed moves, else order, repeats or speed. */
export function programChange(prev: Record<string, any> | null, next: Record<string, any>): string {
  const a = prev ? names(prev.program, prev.moves) : []
  const b = names(next.program, next.moves)
  const count = (xs: string[]) => xs.reduce((m, x) => m.set(x, (m.get(x) ?? 0) + 1), new Map<string, number>())
  const [ca, cb] = [count(a), count(b)]
  const added = [...cb].flatMap(([n, k]) => Array(Math.max(0, k - (ca.get(n) ?? 0))).fill(n))
  const removed = [...ca].flatMap(([n, k]) => Array(Math.max(0, k - (cb.get(n) ?? 0))).fill(n))
  const parts = [...(added.length ? [`added ${added.join(', ')}`] : []), ...(removed.length ? [`removed ${removed.join(', ')}`] : [])]
  if (parts.length) return parts.join('; ')
  return a.join() !== b.join() ? 'changed the order' : 'changed a repeat or speed'
}

/** The pictures and details of an event (nothing for the small ones). */
export function EventDetail({ e, sessionId, change }: { e: StudyEvent; sessionId: string; change?: string }) {
  const d = e.data
  switch (e.type) {
    case 'game.open':
      return Object.keys(d.moves ?? {}).length ? (
        <div className="sl-poses wrap">
          {Object.values(d.moves as Record<string, LoggedPose>).map((m) => <PoseFigure key={m.id} pulses={m.pulses} label={m.name} size={56} />)}
        </div>
      ) : null
    case 'studio.open':
      return d.move ? <div className="sl-poses"><PoseFigure pulses={d.move.pulses} label={d.move.name} /></div> : null
    case 'studio.snapshot':
      return (
        <div className="sl-poses">
          <Snapshot sessionId={sessionId} image={e.image} landmarks={d.landmarks} />
          {d.pulses && <><Arrow /><PoseFigure pulses={d.pulses} label="CORAL's copy" size={96} /></>}
        </div>
      )
    case 'convo.turn':
      return <Turn d={d} />
    case 'move.save':
      return (
        <div className="sl-poses">
          {d.before && <><PoseFigure pulses={d.before.pulses} label={`before: ${d.before.name}`} /><Arrow /></>}
          <PoseFigure pulses={d.move?.pulses} label={d.move?.name} tone="after" size={96} />
        </div>
      )
    case 'move.delete':
      return <div className="sl-poses"><PoseFigure pulses={d.move?.pulses} label={d.move?.name} /></div>
    case 'dance.edit':
      return (
        <>
          {change && <p className="sl-change">{change}</p>}
          <Program steps={d.program ?? []} moves={d.moves ?? {}} />
        </>
      )
    case 'dance.play':
    case 'program.export':
      return <Program steps={d.program ?? []} moves={d.moves ?? {}} />
    case 'moves.import':
      return (
        <div className="sl-poses wrap">
          {Object.values((d.moves ?? {}) as Record<string, LoggedPose>).map((m) => <PoseFigure key={m.id} pulses={m.pulses} label={m.name} size={56} />)}
        </div>
      )
    case 'program.import':
      return d.added_moves?.length ? <p className="sl-change">brought in moves: {d.added_moves.join(', ')}</p> : null
    case 'convo.mic_off':
      return <p className="sl-warn">{d.error}</p>
    default:
      return null
  }
}
