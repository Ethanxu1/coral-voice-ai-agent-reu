// One study session in the log viewer: a summary, then every event in order as
// a timeline of cards. The researcher can title the session, write notes, tag
// events with themes ("frustration", "pride", "help from a friend") and filter
// by them. Notes are saved to the server as they're typed.

import { useEffect, useMemo, useRef, useState } from 'react'
import { getStudySession, saveAnnotations, studyExportUrl, type Annotations, type EventNote, type StudyEvent, type StudySession } from '../../api/study'
import PortalUpload from './PortalUpload'
import { CATEGORY_LABEL, EventDetail, categoryOf, isMinor, programChange, summary, type Category } from './events'
import { Pose3D, Show3D } from './PoseFigure'

const SAVE_DELAY_MS = 800
/** Theme colours, picked by the tag's name so a theme keeps its colour. */
const THEME_COLOURS = ['--pal-coral', '--pal-teal', '--pal-gold', '--pal-navy-light', '--pal-pink', '--pal-coral-deep', '--pal-slate']

export function themeColour(tag: string): string {
  let h = 0
  for (const c of tag) h = (h * 31 + c.charCodeAt(0)) >>> 0
  return `var(${THEME_COLOURS[h % THEME_COLOURS.length]})`
}

const emptyNotes = (a: Partial<Annotations>): Annotations => ({ title: a.title ?? '', notes: a.notes ?? '', tags: a.tags ?? [], events: a.events ?? {} })

const elapsed = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

/** Headline numbers: what the group did, at a glance. */
function Stats({ events }: { events: StudyEvent[] }) {
  const count = (pred: (e: StudyEvent) => boolean) => events.filter(pred).length
  const turns = events.filter((e) => e.type === 'convo.turn')
  const stats: [string, number][] = [
    ['new moves saved', count((e) => e.type === 'move.save' && e.data.mode === 'new')],
    ['moves changed', count((e) => e.type === 'move.save' && e.data.mode === 'edit')],
    ['pictures taken', count((e) => e.type === 'studio.snapshot')],
    ['retakes', count((e) => e.type === 'studio.retake')],
    ['spoken to CORAL', turns.filter((e) => e.data.via === 'voice').length],
    ['typed / tapped', turns.filter((e) => e.data.via !== 'voice').length],
    ['changes accepted', turns.filter((e) => e.data.action === 'accept').length],
    ['changes refused', turns.filter((e) => e.data.action === 'reject').length],
    ['program edits', count((e) => e.type === 'dance.edit')],
    ['dances played', count((e) => e.type === 'dance.play')],
  ]
  return (
    <div className="sl-stats">
      {stats.map(([label, n]) => (
        <div key={label}><b>{n}</b>{label}</div>
      ))}
    </div>
  )
}

/** Tag an event with themes and write a note on it. */
function NoteEditor({ note, themes, onChange }: { note: EventNote; themes: string[]; onChange: (n: EventNote) => void }) {
  const [newTag, setNewTag] = useState('')
  const toggle = (t: string) => onChange({ ...note, tags: note.tags.includes(t) ? note.tags.filter((x) => x !== t) : [...note.tags, t] })
  const add = (e: React.FormEvent) => {
    e.preventDefault()
    const t = newTag.trim().slice(0, 40)
    if (t && !note.tags.includes(t)) onChange({ ...note, tags: [...note.tags, t] })
    setNewTag('')
  }
  return (
    <div className="sl-note-editor">
      <div className="sl-tags">
        {[...new Set([...themes, ...note.tags])].map((t) => (
          <button key={t} className={`sl-tag ${note.tags.includes(t) ? 'on' : ''}`} style={{ '--c': themeColour(t) } as React.CSSProperties} onClick={() => toggle(t)}>{t}</button>
        ))}
        <form onSubmit={add}>
          <input value={newTag} onChange={(e) => setNewTag(e.target.value)} placeholder="+ new theme" maxLength={40} />
        </form>
      </div>
      <textarea value={note.note} onChange={(e) => onChange({ ...note, note: e.target.value })} placeholder="Note on this moment…" maxLength={4000} rows={2} />
    </div>
  )
}

function EventCard({ e, sessionId, start, note, themes, change, onNote }: {
  e: StudyEvent
  sessionId: string
  start: number
  note: EventNote | undefined
  themes: string[]
  change?: string
  onNote: (n: EventNote) => void
}) {
  const [editing, setEditing] = useState(false)
  const { icon, text } = summary(e)
  const tags = note?.tags ?? []
  const minor = isMinor(e.type)
  return (
    <li className={`sl-event ${categoryOf(e.type)} ${minor ? 'minor' : ''}`} style={tags.length ? ({ '--c': themeColour(tags[0]) } as React.CSSProperties) : undefined}>
      <div className="sl-when">
        <b>{elapsed(e.t - start)}</b>
        <small>{new Date(e.t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' })}</small>
      </div>
      <div className="sl-body">
        <div className="sl-head">
          <span className="sl-icon">{icon}</span>
          <span className="sl-text">{text}</span>
          {tags.map((t) => <span key={t} className="sl-tag on" style={{ '--c': themeColour(t) } as React.CSSProperties}>{t}</span>)}
          {note?.note && !editing && <span className="sl-has-note" title={note.note}>📝</span>}
          <button className="sl-annotate" onClick={() => setEditing((v) => !v)} title="Tag or note this moment">{editing ? 'Done' : '🏷️'}</button>
        </div>
        {!minor && <EventDetail e={e} sessionId={sessionId} change={change} />}
        {note?.note && !editing && <p className="sl-note">{note.note}</p>}
        {editing && <NoteEditor note={note ?? { tags: [], note: '' }} themes={themes} onChange={onNote} />}
      </div>
    </li>
  )
}

export default function SessionView({ id, onBack }: { id: string; onBack: () => void }) {
  const [session, setSession] = useState<StudySession | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notes, setNotes] = useState<Annotations | null>(null)
  const [saved, setSaved] = useState<'saved' | 'saving' | 'failed'>('saved')
  const [hidden, setHidden] = useState<Set<Category>>(new Set())
  const [keyOnly, setKeyOnly] = useState(false)
  const [theme, setTheme] = useState<string | null>(null)
  const [shown3d, setShown3d] = useState<{ pulses: Record<string, number>; label: string } | null>(null)
  const saveTimer = useRef<ReturnType<typeof setTimeout>>()

  useEffect(() => {
    getStudySession(id)
      .then((s) => {
        setSession(s)
        setNotes(emptyNotes(s.annotations))
      })
      .catch((e) => setError(String(e)))
  }, [id])

  const update = (next: Annotations) => {
    setNotes(next)
    setSaved('saving')
    clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(() => {
      saveAnnotations(id, next).then(() => setSaved('saved')).catch(() => setSaved('failed'))
    }, SAVE_DELAY_MS)
  }

  /** Themes: the session's list plus any tag used on an event. */
  const themes = useMemo(() => {
    if (!notes) return []
    return [...new Set([...notes.tags, ...Object.values(notes.events).flatMap((n) => n.tags)])]
  }, [notes])

  /** For each program edit, what changed since the one before. */
  const changes = useMemo(() => {
    const out = new Map<number, string>()
    let prev: Record<string, any> | null = null
    for (const e of session?.events ?? []) {
      if (e.type !== 'dance.edit') continue
      out.set(e.seq, programChange(prev, e.data))
      prev = e.data
    }
    return out
  }, [session])

  if (error) return <div className="sl-page"><button className="sl-back" onClick={onBack}>← All sessions</button><p>Couldn't load this session: {error}</p></div>
  if (!session || !notes) return <div className="sl-page"><p>Loading…</p></div>

  const { meta, events } = session
  const start = events[0]?.t ?? Date.parse(meta.started_at)
  const end = events[events.length - 1]?.t ?? start
  const visible = events.filter((e) =>
    !hidden.has(categoryOf(e.type)) &&
    !(keyOnly && isMinor(e.type)) &&
    (!theme || (notes.events[String(e.seq)]?.tags ?? []).includes(theme)),
  )
  const setNote = (seq: number, n: EventNote) => {
    const eventsNotes = { ...notes.events }
    if (n.tags.length || n.note) eventsNotes[String(seq)] = n
    else delete eventsNotes[String(seq)]
    // A theme used on any event joins the session's themes (shown in the session list).
    update({ ...notes, tags: [...new Set([...notes.tags, ...n.tags])], events: eventsNotes })
  }

  return (
    <Show3D.Provider value={setShown3d}>
      <div className="sl-page">
        <div className="sl-bar">
          <button className="sl-back" onClick={onBack}>← All sessions</button>
          <span className={`sl-saved ${saved}`}>{saved === 'saving' ? 'Saving…' : saved === 'failed' ? 'Not saved: server unreachable' : 'Notes saved'}</span>
          {session.meta.ended_at && <PortalUpload id={id} />}
          <a className="sl-btn" href={studyExportUrl(id)} download>⬇ Export session</a>
        </div>

        <header className="sl-session-head">
          <input className="sl-title" value={notes.title} onChange={(e) => update({ ...notes, title: e.target.value })} placeholder={meta.group || 'Untitled session'} maxLength={120} />
          <p className="sl-meta">
            {meta.group && <b>{meta.group} · </b>}
            {new Date(meta.started_at).toLocaleString()} · {elapsed(end - start)} long · {events.length} events
            {meta.imported_from && ` · imported (was ${meta.imported_from})`}
            {!meta.ended_at && ' · still recording'}
          </p>
          <textarea className="sl-notes" value={notes.notes} onChange={(e) => update({ ...notes, notes: e.target.value })} placeholder="Notes on the whole session: what happened, how the group reacted…" maxLength={20000} rows={3} />
        </header>

        <Stats events={events} />

        <div className="sl-filters">
          {(Object.keys(CATEGORY_LABEL) as Category[]).map((c) => (
            <button key={c} className={`sl-chip ${hidden.has(c) ? '' : 'on'}`} onClick={() => setHidden((h) => { const n = new Set(h); n.has(c) ? n.delete(c) : n.add(c); return n })}>
              {CATEGORY_LABEL[c]}
            </button>
          ))}
          <label className="sl-check"><input type="checkbox" checked={keyOnly} onChange={(e) => setKeyOnly(e.target.checked)} /> Key moments only</label>
          {themes.length > 0 && <span className="sl-filter-label">Theme:</span>}
          {themes.map((t) => (
            <button key={t} className={`sl-tag ${theme === t ? 'on' : ''}`} style={{ '--c': themeColour(t) } as React.CSSProperties} onClick={() => setTheme((x) => (x === t ? null : t))}>
              {t} ({Object.values(notes.events).filter((n) => n.tags.includes(t)).length})
            </button>
          ))}
        </div>

        <ol className="sl-timeline">
          {visible.map((e) => (
            <EventCard
              key={e.seq}
              e={e}
              sessionId={id}
              start={start}
              note={notes.events[String(e.seq)]}
              themes={themes}
              change={changes.get(e.seq)}
              onNote={(n) => setNote(e.seq, n)}
            />
          ))}
          {visible.length === 0 && <p className="sl-empty">Nothing matches these filters.</p>}
        </ol>
      </div>
      {shown3d && <Pose3D pose={shown3d} onClose={() => setShown3d(null)} />}
    </Show3D.Provider>
  )
}
