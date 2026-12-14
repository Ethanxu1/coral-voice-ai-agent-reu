// Study log viewer (/study-logs): every recorded session, and one session's
// timeline (study/viewer/SessionView). Sessions can be exported as a zip and
// imported from another laptop.

import { useEffect, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { importStudySession, listStudySessions, studyExportUrl, type StudySessionSummary } from '../api/study'
import SessionView, { themeColour } from '../study/viewer/SessionView'
import './StudyLogs.css'

const duration = (s: StudySessionSummary) => {
  if (!s.ended_at) return 'recording now'
  const min = Math.round((Date.parse(s.ended_at) - Date.parse(s.started_at)) / 60000)
  return `${min} min`
}

function SessionList({ onOpen }: { onOpen: (id: string) => void }) {
  const [sessions, setSessions] = useState<StudySessionSummary[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  const load = () => listStudySessions().then(setSessions).catch(() => setError("Can't reach the server. Is it running?"))
  useEffect(() => void load(), [])

  const importFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    try {
      const meta = await importStudySession(file)
      setMessage(`Imported ${meta.group || meta.id}`)
      load()
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Import failed')
    }
  }

  return (
    <div className="sl-page">
      <div className="sl-bar">
        <Link className="sl-back" to="/">← Home</Link>
        <button className="sl-btn" onClick={() => fileRef.current?.click()}>⬆ Import session (.zip)</button>
        <input ref={fileRef} type="file" accept=".zip,application/zip" hidden onChange={importFile} />
      </div>
      <h1>Study logs</h1>
      <p className="sl-meta">Each recorded Dance Game session. Start one from the Dance Game; open one to see what the group did, step by step.</p>
      {message && <p className="sl-change">{message}</p>}
      {error && <p className="sl-warn">{error}</p>}
      {sessions?.length === 0 && <p className="sl-empty">No sessions yet.</p>}
      <ul className="sl-sessions">
        {sessions?.map((s) => (
          <li key={s.id}>
            <button className="sl-session" onClick={() => onOpen(s.id)}>
              <b>{s.title || s.group || 'Untitled session'}</b>
              <span>{s.title && s.group ? `${s.group} · ` : ''}{new Date(s.started_at).toLocaleString()} · {duration(s)} · {s.events} events</span>
              {s.tags.length > 0 && (
                <span className="sl-tags">
                  {s.tags.map((t) => <span key={t} className="sl-tag on" style={{ '--c': themeColour(t) } as React.CSSProperties}>{t}</span>)}
                </span>
              )}
            </button>
            <a className="sl-btn small" href={studyExportUrl(s.id)} download title="Export as .zip">⬇</a>
          </li>
        ))}
      </ul>
    </div>
  )
}

export default function StudyLogs() {
  const [params, setParams] = useSearchParams()
  const id = params.get('session')
  return (
    <div className="study-logs">
      {id ? <SessionView key={id} id={id} onBack={() => setParams({})} /> : <SessionList onOpen={(s) => setParams({ session: s })} />}
    </div>
  )
}
