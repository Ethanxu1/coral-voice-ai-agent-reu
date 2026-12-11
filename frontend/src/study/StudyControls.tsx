// The facilitator's side of study logging: start a recorded session (or play
// without one), a small badge showing whether logs are being captured, the
// password to end a recording, and a guard that keeps a recording on the game.

import { useEffect, useState } from 'react'
import { Navigate, useLocation } from 'react-router-dom'
import { declineRecording, endRecording, offerRecording, refreshStudy, startRecording, useStudy } from './studyLog'
import './Study.css'

/** The only page a recorded session may be on (going anywhere else needs the password). */
export const STUDY_PATH = '/dance-game'

/** Ask the server once whether a session is recording; while one is, every other page sends you back to the game. */
export function StudyGuard() {
  const study = useStudy()
  const { pathname } = useLocation()
  useEffect(() => void refreshStudy(), [])
  if (study.kind === 'recording' && pathname !== STUDY_PATH) return <Navigate to={STUDY_PATH} replace />
  return null
}

/** Before the game: start recording this group's session, or just play. */
export function SessionStart() {
  const [group, setGroup] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const start = async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      await startRecording(group.trim())
    } catch {
      setError("Couldn't start recording. Is the server running?")
      setBusy(false)
    }
  }

  return (
    <div className="study-overlay">
      <form className="study-card" onSubmit={start}>
        <h2>New session</h2>
        <p>For the facilitator: record what this group does, for the study?</p>
        <label>
          Group (optional)
          <input value={group} onChange={(e) => setGroup(e.target.value)} maxLength={40} placeholder="e.g. Group 3" autoFocus />
        </label>
        {error && <p className="study-error">{error}</p>}
        <div className="study-btns">
          <button type="submit" className="study-btn rec" disabled={busy}>● Start recorded session</button>
          <button type="button" className="study-btn plain" onClick={declineRecording} disabled={busy}>Play without recording</button>
        </div>
        <small>A recording keeps going through page reloads. Ending it needs the facilitator password.</small>
      </form>
    </div>
  )
}

/** The facilitator password, to end a recording. `onEnded` once it has ended. */
export function EndSessionDialog({ onEnded, onCancel }: { onEnded: () => void; onCancel: () => void }) {
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      if (await endRecording(password)) return onEnded()
      setError('Wrong password')
    } catch {
      setError("Couldn't reach the server")
    }
    setBusy(false)
    setPassword('')
  }

  return (
    <div className="study-overlay" onClick={onCancel}>
      <form className="study-card" onSubmit={submit} onClick={(e) => e.stopPropagation()}>
        <h2>End session?</h2>
        <p>Enter the facilitator password to stop recording.</p>
        <input type="password" inputMode="numeric" autoComplete="off" value={password} onChange={(e) => setPassword(e.target.value)} autoFocus aria-label="Password" />
        {error && <p className="study-error">{error}</p>}
        <div className="study-btns">
          <button type="submit" className="study-btn rec" disabled={busy || !password}>End session</button>
          <button type="button" className="study-btn plain" onClick={onCancel}>Cancel</button>
        </div>
      </form>
    </div>
  )
}

const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })

/** Corner dot: recording or not; tap for details, to end the recording or to start one. */
export function StudyBadge() {
  const study = useStudy()
  const [open, setOpen] = useState(false)
  const [ending, setEnding] = useState(false)
  const recording = study.kind === 'recording'
  const label = recording ? `Recording${study.session.group ? ` · ${study.session.group}` : ''}` : study.kind === 'off' ? 'Not recording' : 'Logs: no server'

  return (
    <>
      <div className="study-badge-wrap">
        <button className={`study-badge ${recording ? 'on' : ''}`} onClick={() => setOpen((o) => !o)} aria-expanded={open}>
          <i />
          {label}
        </button>
        {open && (
          <div className="study-pop">
            {recording ? (
              <>
                <p>Logging this session since {clock(study.session.started_at)}.</p>
                <button className="study-btn rec small" onClick={() => { setOpen(false); setEnding(true) }}>End session…</button>
              </>
            ) : study.kind === 'off' ? (
              <>
                <p>Nothing is being logged.</p>
                <button className="study-btn rec small" onClick={() => { setOpen(false); offerRecording() }}>Start a recorded session…</button>
              </>
            ) : (
              <p>Can't reach the server, so nothing is being logged.</p>
            )}
          </div>
        )}
      </div>
      {ending && <EndSessionDialog onEnded={() => setEnding(false)} onCancel={() => setEnding(false)} />}
    </>
  )
}
