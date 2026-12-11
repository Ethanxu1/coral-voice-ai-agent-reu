import { useEffect, useRef, useState } from 'react'
import { LiveStream } from '../components/LiveStream'
import RobotViewer from '../components/RobotViewer'
import { resetPose } from '../api/robot'
import { playShutter } from '../audio/speech'
import { STAND_PULSES } from '../dance/poses'
import { armsOf, copyPoseFromCamera, poseFromRobot } from './capture'
import { MAX_NAME_LENGTH, saveCustomPose, updateCustomPose, type CustomPose } from './customPoses'
import { useDesignConversation, type ListenWindow, type MicState } from './useDesignConversation'
import { sleep } from '../utils/sleep'
import { logEvent } from '../study/studyLog'
import type { Landmark } from '../api/vision'
import './PoseStudio.css'

type Step = 'snap' | 'fix' | 'name'

/** The three steps, shown at the top so the child always knows where they are. */
const STEPS: { id: Step; icon: string; label: string }[] = [
  { id: 'snap', icon: '📸', label: 'Take a picture' },
  { id: 'fix', icon: '🗣️', label: 'Fix it' },
  { id: 'name', icon: '⭐', label: 'Name it' },
]

/** Seconds from pressing the button to the snapshot: time to step back and pose. */
const COUNTDOWN_S = 5
const SAVED_MS = 1200

const MIC_TEXT: Record<MicState, string> = {
  asleep: 'Say “hey CORAL” to talk to me',
  listening: "I'm listening…",
  thinking: 'Thinking…',
  off: "I can't hear you. Check the microphone, or type below.",
}

/** While a proposal waits, listening means CORAL wants an answer to it. */
const FOLLOW_UP_TEXT = 'Say yes, no, or what to change'

const INTRO = "Here's your move! Want to change it? Say “hey CORAL”, then tell me, like “lift your right arm higher”."

/** Things to tap instead of saying (both arms, so CORAL's left and right don't matter). */
const IDEAS = [
  { label: '🙌 Arms up high', say: 'put both arms straight up high' },
  { label: '👐 Arms out wide', say: 'put both arms out to the sides' },
  { label: '💪 Bend elbows', say: 'bend both elbows' },
]

function Stepper({ step }: { step: Step }) {
  const at = STEPS.findIndex((s) => s.id === step)
  return (
    <ol className="studio-steps">
      {STEPS.map((s, i) => (
        <li key={s.id} className={i === at ? 'now' : i < at ? 'done' : ''}>
          <span>{i < at ? '✓' : i + 1}</span>
          {s.icon} {s.label}
        </li>
      ))}
    </ol>
  )
}

/**
 * Over CORAL while it's listening: a pulsing ring that follows the mic level
 * (so "hey CORAL" visibly registered), and a bar that runs down until CORAL
 * stops listening (hidden once the child starts talking).
 */
function ListeningBadge({ level, window, speaking, hint }: { level: number; window: ListenWindow | null; speaking: boolean; hint: string | null }) {
  return (
    <div className="studio-listening" style={{ '--level': Math.min(1, level / 40) } as React.CSSProperties}>
      <span className="ring" />
      <b>👂 I'm listening…</b>
      {hint && <small>{hint}</small>}
      {window && !speaking && <i key={window.id} className="bar" style={{ animationDuration: `${window.ms}ms` }} />}
    </div>
  )
}

function Robot({ ghost }: { ghost?: Float32Array | null }) {
  return (
    <div className="robot">
      <div className="floor" />
      <RobotViewer embedded look="stage" ghost={ghost ?? null} />
    </div>
  )
}

/** Landmarks to log: position and visibility, rounded (the photo they go with is logged too). */
const compactLandmarks = (landmarks: Landmark[]) =>
  landmarks.map(({ x, y, visibility }) => [+x.toFixed(3), +y.toFixed(3), +visibility.toFixed(2)])

/**
 * Step 1: CORAL copies the child's pose from a camera snapshot. With a pose
 * already made (retaking, or changing a saved move) the child can keep that one.
 */
function SnapStep({ onSnapped, onKeepOld }: { onSnapped: (pose: Record<string, number>) => void; onKeepOld: (() => void) | null }) {
  const [countdown, setCountdown] = useState<number | null>(null)
  const [note, setNote] = useState("Stand back so I can see your arms. Then press the button and strike a pose!")
  const tokenRef = useRef(0)
  useEffect(() => () => void tokenRef.current++, [])

  const snap = async () => {
    const token = ++tokenRef.current
    const alive = () => tokenRef.current === token
    for (let n = COUNTDOWN_S; n > 0; n--) {
      setCountdown(n)
      await sleep(1000)
      if (!alive()) return
    }
    setCountdown(0)
    playShutter()
    setNote('Copying you…')
    try {
      const { problem, imageB64, landmarks } = await copyPoseFromCamera()
      const pose = problem || !alive() ? null : await poseFromRobot()
      logEvent('studio.snapshot', { ok: !problem, problem, pulses: pose, landmarks: compactLandmarks(landmarks) }, imageB64)
      if (!alive()) return
      if (problem) {
        setNote(`${problem} Press the button to try again.`)
        return
      }
      onSnapped(pose!)
    } catch (e) {
      console.warn('snapshot failed', e)
      logEvent('studio.snapshot', { ok: false, problem: 'camera or server error' })
      if (alive()) setNote('Something went wrong. Is the camera on? Press the button to try again.')
    } finally {
      if (alive()) setCountdown(null)
    }
  }

  const busy = countdown !== null
  return (
    <main className="studio-main">
      <section className="studio-cam">
        <LiveStream badge={false} />
        {countdown !== null && countdown > 0 && <div key={countdown} className="studio-count">{countdown}</div>}
        {countdown === 0 && <div className="studio-flash" />}
      </section>
      <section className="stage">
        <div className="bubble">{busy && countdown! > 0 ? 'Get ready… strike a pose!' : note}</div>
        <Robot />
        <div className="studio-actions">
          {onKeepOld && (
            <button className="studio-link" onClick={onKeepOld} disabled={busy}>↩ Keep my old pose</button>
          )}
          <button className="big-btn" onClick={snap} disabled={busy}>📸 Take my picture</button>
        </div>
      </section>
    </main>
  )
}

/**
 * Step 2: change the pose by talking (or tapping an idea, or typing). Each
 * change shows as a see-through CORAL and happens only once the child says
 * yes. Mounted afresh each time the step opens, so a retake starts clean.
 */
function FixStep({ poseRef, onRetake, onNext }: { poseRef: React.MutableRefObject<Record<string, number>>; onRetake: () => void; onNext: () => void }) {
  const talk = useDesignConversation(true, INTRO, poseRef, onNext)
  const [typed, setTyped] = useState('')

  const sendTyped = (e: React.FormEvent) => {
    e.preventDefault()
    if (!typed.trim()) return
    talk.sendTyped(typed.trim())
    setTyped('')
  }

  return (
    <main className="studio-main fix">
      <section className="stage">
        <Robot ghost={talk.ghost} />
        {talk.mic === 'listening' && (
          <ListeningBadge level={talk.level} window={talk.listenWindow} speaking={talk.speaking} hint={talk.proposal ? FOLLOW_UP_TEXT : null} />
        )}
      </section>
      <section className="studio-talk">
        <div key={talk.coral} className="bubble">{talk.coral || '…'}</div>
        {talk.proposal ? (
          <div className="studio-proposal">
            <div className="studio-ghost-key"><i /> See-through CORAL shows the change. Keep it?</div>
            <ul>
              {talk.proposal.changes.map((c) => (
                <li key={c.control}>
                  {c.label} <b>{c.degrees > 0 ? '+' : ''}{c.degrees}°</b>
                </li>
              ))}
            </ul>
            <div className="studio-yesno">
              <button className="yes" onClick={() => talk.sendTyped('yes', 'button')}>👍 Yes</button>
              <button className="no" onClick={() => talk.sendTyped('no', 'button')}>👎 No</button>
            </div>
          </div>
        ) : (
          <div className="studio-ideas">
            <span>Try one:</span>
            {IDEAS.map((idea) => (
              <button key={idea.label} onClick={() => talk.sendTyped(idea.say, 'idea')}>{idea.label}</button>
            ))}
          </div>
        )}
        <div className={`studio-mic ${talk.mic}`}>
          <span className="dot" style={{ '--level': Math.min(1, talk.level / 40) } as React.CSSProperties} />
          {talk.mic === 'listening' && talk.proposal ? `${MIC_TEXT.listening} ${FOLLOW_UP_TEXT}` : MIC_TEXT[talk.mic]}
          {talk.heard && <span className="heard">You said: “{talk.heard}”</span>}
        </div>
        <form className="studio-type" onSubmit={sendTyped}>
          <input value={typed} onChange={(e) => setTyped(e.target.value)} placeholder="…or type to CORAL" maxLength={200} />
          <button type="submit" disabled={!typed.trim()}>Send</button>
        </form>
        <div className="studio-actions">
          <button className="big-btn small retake" onClick={onRetake}>📸 Retake</button>
          <button className="big-btn small" onClick={onNext}>I like it! ➜</button>
        </div>
      </section>
    </main>
  )
}

/** Step 3: type a name (a changed move keeps its old name unless it's edited). */
function NameStep({ initial, onBack, onSave }: { initial: string; onBack: () => void; onSave: (name: string) => Promise<void> }) {
  const [name, setName] = useState(initial)
  const [saved, setSaved] = useState(false)
  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!name.trim() || saved) return
    setSaved(true)
    await onSave(name)
  }
  return (
    <main className="studio-main fix">
      <section className="stage"><Robot /></section>
      <section className="studio-talk">
        {saved ? (
          <div className="bubble">⭐ Saved “{name.trim()}”!</div>
        ) : (
          <form className="studio-name" onSubmit={submit}>
            <label htmlFor="studio-name">What's your move called?</label>
            <input id="studio-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={MAX_NAME_LENGTH} placeholder="My super move" autoFocus />
            <div className="studio-actions">
              <button type="button" className="studio-link" onClick={onBack}>← Keep changing it</button>
              <button type="submit" className="big-btn small" disabled={!name.trim()}>Save ⭐</button>
            </div>
          </form>
        )}
      </section>
    </main>
  )
}

/**
 * The Dance Game's move maker, over the game: take a picture so CORAL copies
 * the child's pose, fix it by talking, name it. With `editing`, it starts on
 * that move (already on CORAL) at the fix step, and saving changes it in place.
 * `onClose(true)` once a move was saved, `onClose(false)` if closed without.
 */
export default function PoseStudio({ editing, onClose }: { editing: CustomPose | null; onClose: (saved: boolean) => void }) {
  const [step, setStep] = useState<Step>(editing ? 'fix' : 'snap')
  /** Bumped each time the fix step opens, so its conversation starts fresh. */
  const [fixRound, setFixRound] = useState(0)
  const poseRef = useRef<Record<string, number>>(editing ? { ...STAND_PULSES, ...armsOf(editing.pulses) } : {})
  const hasPose = Object.keys(poseRef.current).length > 0

  useEffect(() => {
    logEvent('studio.open', { mode: editing ? 'edit' : 'new', move: editing })
    if (editing) poseFromRobot(editing.pulses).catch((e) => console.warn("couldn't show the move", e))
    else resetPose().catch(() => {})
    return () => void resetPose().catch(() => {})
  }, [])

  useEffect(() => logEvent('studio.step', { step }), [step])

  const close = (saved: boolean) => {
    logEvent('studio.close', { saved, step })
    onClose(saved)
  }

  const toFix = () => {
    setFixRound((r) => r + 1)
    setStep('fix')
  }

  const save = async (name: string) => {
    const pulses = poseRef.current
    if (editing) updateCustomPose(editing.id, name, pulses)
    const move = editing ? { id: editing.id, name: name.trim(), pulses } : saveCustomPose(name, pulses)
    logEvent('move.save', { mode: editing ? 'edit' : 'new', move, before: editing })
    await sleep(SAVED_MS)
    close(true)
  }

  return (
    <div className="studio" role="dialog" aria-modal="true" aria-label="Make a move">
      <div className="studio-card">
        <header className="studio-top">
          <h2>{editing ? `✏️ Change “${editing.name}”` : '＋ New move'}</h2>
          <Stepper step={step} />
          <button className="studio-close" onClick={() => close(false)} aria-label="Close">✕</button>
        </header>

        {step === 'snap' && (
          <SnapStep
            onSnapped={(pose) => {
              poseRef.current = pose
              toFix()
            }}
            onKeepOld={
              hasPose
                ? () => {
                    logEvent('studio.keep_old', { pulses: poseRef.current })
                    poseFromRobot(poseRef.current).catch(() => {}).then(toFix)
                  }
                : null
            }
          />
        )}
        {step === 'fix' && <FixStep
            key={fixRound}
            poseRef={poseRef}
            onRetake={() => {
              logEvent('studio.retake', { pulses: poseRef.current })
              setStep('snap')
            }}
            onNext={() => setStep('name')}
          />}
        {step === 'name' && <NameStep initial={editing?.name ?? ''} onBack={toFix} onSave={save} />}
      </div>
    </div>
  )
}
