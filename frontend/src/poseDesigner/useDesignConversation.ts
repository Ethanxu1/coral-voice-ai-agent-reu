import { useCallback, useEffect, useRef, useState } from 'react'
import { designTurn, previewPose, type ChatTurn, type DesignChange } from '../api/poseDesign'
import { getJointPulses, setPose } from '../api/robot'
import { listenLive, type LiveEvent } from '../audio/liveListener'
import { playChime } from '../audio/speech'
import { sleep } from '../utils/sleep'
import { armsOf } from './capture'
import { logEvent } from '../study/studyLog'

/** How long a glide into an accepted change takes. */
const APPLY_MS = 800
/** Messages of conversation sent with each request (the server takes up to 12), for "that's too much" to make sense. */
const HISTORY_MESSAGES = 12
/** After the mic fails (no permission, unplugged), wait this long before trying again. */
const MIC_RETRY_MS = 3000
/** After "hey CORAL": go back to sleep if nobody starts talking within this. */
const AWAKE_MS = 8000
/** After a proposal: this long to answer it ("yes", "no", "a bit higher") without the wake word. */
const FOLLOW_UP_MS = 6000

/**
 * 'asleep': waiting for "hey CORAL" (anything else is ignored); 'listening':
 * awake and the mic is open, the next thing said is for CORAL; 'off': the mic
 * failed (no permission, unplugged), typing still works.
 */
export type MicState = 'asleep' | 'listening' | 'thinking' | 'off'

/** How long the current listening window lasts (`ms` from when it opened; `id` changes with each window). */
export interface ListenWindow {
  id: number
  ms: number
}

/** How a turn reached CORAL: spoken, typed, an idea button or the Yes/No buttons. */
export type TurnSource = 'voice' | 'typed' | 'idea' | 'button'

export interface Proposal {
  changes: DesignChange[]
  pulses: Record<string, number>
}

const isAbort = (e: unknown) => e instanceof DOMException && e.name === 'AbortError'

/**
 * The Pose Designer's conversation, while `active`: listen, ask the server
 * what the child wants, show a proposal as a ghost (`ghost`), and move the
 * robot only once the child accepts. CORAL answers in text only (`coral`,
 * starting with `intro`), so the mic listens the whole time, transcribed live
 * (audio/liveListener.ts). It starts asleep: speech counts only with "hey
 * CORAL", which wakes it with a chime as soon as it's heard, while the child is
 * still talking (alone, or followed by the request). Awake (AWAKE_MS after the wake word, FOLLOW_UP_MS
 * after a proposal) the next utterance needs no wake word. The window is a
 * deadline: noise that transcribes to nothing doesn't extend it, and any other
 * answer puts CORAL back to sleep. Typed text always counts. `poseRef` holds the pose
 * being designed; it changes as proposals are accepted. `onDone` fires when the
 * child says they're finished.
 */
export function useDesignConversation(
  active: boolean,
  intro: string,
  poseRef: React.MutableRefObject<Record<string, number>>,
  onDone: () => void,
) {
  const [coral, setCoral] = useState('')
  const [heard, setHeard] = useState('')
  const [mic, setMic] = useState<MicState>('asleep')
  const [level, setLevel] = useState(0)
  const [listenWindow, setListenWindow] = useState<ListenWindow | null>(null)
  const [speaking, setSpeaking] = useState(false)
  const [proposal, setProposalState] = useState<Proposal | null>(null)
  const [ghost, setGhost] = useState<Float32Array | null>(null)

  const proposalRef = useRef<Proposal | null>(null)
  const historyRef = useRef<ChatTurn[]>([])
  const listenAbortRef = useRef<AbortController | null>(null)
  const tokenRef = useRef(0)
  /** When the listening window ends (0: asleep). */
  const awakeUntilRef = useRef(0)
  const dozeRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  /** The utterance being said: was CORAL awake when it began, and has its wake word woken CORAL. */
  const utteranceRef = useRef<{ awake: boolean; woken: boolean } | null>(null)
  /** Busy with something said or typed: speech meanwhile isn't for CORAL (typed text waits its turn). */
  const busyRef = useRef(false)
  const turnsRef = useRef<Promise<void>>(Promise.resolve())
  /** The mic is open and streaming. */
  const openRef = useRef(false)
  const onDoneRef = useRef(onDone)
  onDoneRef.current = onDone

  const setProposal = (p: Proposal | null) => {
    proposalRef.current = p
    setProposalState(p)
    setGhost(null)
    if (p) previewPose(armsOf(p.pulses)).then((g) => proposalRef.current === p && setGhost(g)).catch(() => {})
  }

  const remember = (role: ChatTurn['role'], content: string) => {
    historyRef.current = [...historyRef.current, { role, content }].slice(-HISTORY_MESSAGES)
  }

  /** Move the robot into the waiting proposal; returns how it went and what to add if it didn't fully get there. */
  const applyProposal = async (): Promise<{ outcome: 'moved' | 'clamped' | 'blocked'; problem: string | null }> => {
    const p = proposalRef.current!
    setProposal(null)
    const result = await setPose(p.pulses, { durationMs: APPLY_MS, waitUntilArrived: true })
    if (result.status === 'blocked') return { outcome: 'blocked', problem: 'Whoa, that would tip me over, so I stayed put.' }
    poseRef.current = { ...poseRef.current, ...armsOf(await getJointPulses()) }
    return result.safety.collisionClamped
      ? { outcome: 'clamped', problem: 'I went as far as I could without bumping into myself.' }
      : { outcome: 'moved', problem: null }
  }

  /**
   * One thing the child said or typed, start to finish (`needsWakeWord`: said
   * while asleep; `woken`: its wake word already woke CORAL, chime played).
   * Returns how long to stay awake for a reply (0: back to sleep).
   */
  const handle = async (text: string, needsWakeWord: boolean, woken: boolean, via: TurnSource): Promise<number> => {
    // Asleep, most of what's heard is background: don't flash "Thinking…" for it.
    if (!needsWakeWord) setMic('thinking')
    const waiting = proposalRef.current
    const poseBefore = poseRef.current
    const pending = Object.fromEntries((waiting?.changes ?? []).map((c) => [c.control, c.degrees]))
    const turn = await designTurn(text, poseBefore, pending, historyRef.current, needsWakeWord).catch(() => null)
    /** For the study log: one event per turn that was for CORAL. */
    const record = (extra: Record<string, unknown>) =>
      logEvent('convo.turn', { via, text, waiting: waiting?.changes ?? null, pose_before: poseBefore, ...extra })
    if (!turn) {
      setHeard(text)
      setCoral("I can't reach my brain right now. Is the server running?")
      record({ action: 'error' })
      return 0
    }
    if (turn.action === 'ignore') return 0
    setHeard(text)
    if (turn.action === 'wake') {
      if (!woken) playChime()
      return AWAKE_MS
    }
    remember('user', text)
    remember('assistant', turn.reply)
    setCoral(turn.reply)
    const logged = { action: turn.action, reply: turn.reply }
    if (turn.action === 'propose' && turn.proposedPulses) {
      setProposal({ changes: turn.changes, pulses: turn.proposedPulses })
      record({ ...logged, changes: turn.changes, proposed_pulses: turn.proposedPulses })
      return FOLLOW_UP_MS
    }
    if (turn.action === 'accept' && proposalRef.current) {
      const { outcome, problem } = await applyProposal()
      if (problem) setCoral(problem)
      record({ ...logged, outcome, problem, pose_after: poseRef.current })
      return 0
    }
    if (turn.action === 'reject' && proposalRef.current) {
      setProposal(null)
    } else if (turn.action === 'done') {
      setProposal(null)
    }
    record(logged)
    if (turn.action === 'done') onDoneRef.current()
    return 0
  }

  const fallAsleep = () => {
    clearTimeout(dozeRef.current)
    awakeUntilRef.current = 0
    setListenWindow(null)
    if (openRef.current) setMic('asleep')
  }

  /**
   * Listen without the wake word until `until` (a deadline: what's left of it
   * is shown, and it never moves later by itself). Talking pauses the timeout.
   * 'listening' only while the mic is open.
   */
  const stayAwakeUntil = (until: number) => {
    clearTimeout(dozeRef.current)
    awakeUntilRef.current = until
    const ms = until - Date.now()
    if (ms <= 0) return fallAsleep()
    if (!openRef.current) return
    setMic('listening')
    setListenWindow({ id: Date.now(), ms })
    if (!utteranceRef.current) dozeRef.current = setTimeout(fallAsleep, ms)
  }

  /** Handle something said or typed, after whatever is being handled now. */
  const takeTurn = (text: string, needsWakeWord: boolean, woken: boolean, via: TurnSource) => {
    const token = tokenRef.current
    turnsRef.current = turnsRef.current.then(async () => {
      if (tokenRef.current !== token) return
      busyRef.current = true
      clearTimeout(dozeRef.current)
      try {
        const stayAwakeMs = await handle(text, needsWakeWord, woken, via)
        if (tokenRef.current !== token) return
        if (stayAwakeMs > 0) stayAwakeUntil(Date.now() + stayAwakeMs)
        else fallAsleep()
      } catch (e) {
        console.warn('pose design turn failed', e)
        fallAsleep()
      } finally {
        busyRef.current = false
      }
    })
  }

  /** What the live transcription heard. */
  const onLive = (e: LiveEvent) => {
    if (busyRef.current) return
    const awake = awakeUntilRef.current > Date.now()
    if (e.type === 'speech_start') {
      clearTimeout(dozeRef.current)
      utteranceRef.current = { awake, woken: false }
      setSpeaking(true)
      return
    }
    const said = utteranceRef.current ?? { awake, woken: false }
    if (e.type === 'partial') {
      utteranceRef.current = said
      // "hey CORAL" while it's still being said: wake now, don't wait for the end.
      if (!said.awake && !said.woken && e.wake) {
        said.woken = true
        playChime()
        stayAwakeUntil(Date.now() + AWAKE_MS)
      }
      return
    }
    utteranceRef.current = null
    setSpeaking(false)
    const text = e.text.trim()
    // Noise heard as nothing: the window (if any) runs on, it isn't extended.
    if (!text) return stayAwakeUntil(awakeUntilRef.current)
    // Asleep and no wake word: background talk, not for CORAL (and not shown).
    if (!said.awake && !said.woken && !e.wake) return
    takeTurn(text, !said.awake, said.woken, 'voice')
  }

  /** Keep the mic streaming while this run lasts; if it fails, say so and try again. */
  const listen = async (token: number) => {
    const alive = () => tokenRef.current === token
    setCoral(intro)
    while (alive()) {
      const abort = new AbortController()
      listenAbortRef.current = abort
      try {
        await listenLive({
          signal: abort.signal,
          onOpen: () => {
            openRef.current = true
            if (awakeUntilRef.current > Date.now()) stayAwakeUntil(awakeUntilRef.current)
            else fallAsleep()
          },
          onLevel: setLevel,
          onEvent: (e) => alive() && onLive(e),
        })
      } catch (e) {
        if (!isAbort(e)) {
          console.warn('listening failed', e)
          setMic('off')
          logEvent('convo.mic_off', { error: String(e).slice(0, 200) })
        }
      } finally {
        openRef.current = false
        utteranceRef.current = null
        setLevel(0)
        setSpeaking(false)
      }
      if (alive()) await sleep(MIC_RETRY_MS)
    }
  }

  useEffect(() => {
    if (!active) return
    const token = ++tokenRef.current
    listen(token)
    return () => {
      tokenRef.current++
      clearTimeout(dozeRef.current)
      listenAbortRef.current?.abort()
    }
  }, [active])

  /** Text typed instead of spoken, or a button's words (no wake word needed): handled right away, or after the current turn. */
  const sendTyped = useCallback((text: string, via: TurnSource = 'typed') => takeTurn(text, false, false, via), [])

  return { coral, heard, mic, level, listenWindow, speaking, proposal, ghost, sendTyped }
}
