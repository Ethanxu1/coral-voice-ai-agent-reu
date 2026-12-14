import { useEffect, useRef, useState } from 'react'
import RobotViewer from '../components/RobotViewer'
import { isLiveMode, resetPose } from '../api/robot'
import { stopSubjectSelection } from '../api/vision'
import CornerMenu from '../rps/CornerMenu'
import DanceWorkspace, { type DanceWorkspaceHandle } from '../dance/DanceWorkspace'
import { hasMoves, type Step } from '../dance/blocks'
import { danceMove } from '../dance/poses'
import { loadCustomPoses, deleteCustomPose, type CustomPose } from '../poseDesigner/customPoses'
import PoseStudio from '../poseDesigner/PoseStudio'
import MyMoves from '../dance/MyMoves'
import { loadPoseIcons } from '../dance/skeleton'
import { playSequence } from '../dance/sequencePlayer'
import PosePreview, { type PoseHover } from '../dance/PosePreview'
import {
  exportMoves,
  exportProgram,
  importMovesFromFile,
  parseProgramFile,
  finalizeProgramImport,
  type ProgramImportData,
} from '../dance/importExport'
import { logEvent, movesById, useStudy } from '../study/studyLog'
import { programEvent } from '../study/danceEvents'
import { SessionStart, StudyBadge } from '../study/StudyControls'
import './DanceGame.css'

/** Block edits within this long are logged as one change (a drag fires many). */
const PROGRAM_LOG_MS = 1500

function MissingMovesDialog({ data, onConfirm, onCancel }: { data: ProgramImportData; onConfirm: () => void; onCancel: () => void }) {
  return (
    <div className="help" onClick={onCancel}>
      <div className="help-card manage-card" onClick={(e) => e.stopPropagation()}>
        <h2>Missing Moves</h2>
        <p className="help-note">This program uses moves you don't have yet:</p>
        <ul className="manage-list">
          {data.missing.map((m) => (
            <li key={m.originalId}>
              <span className="manage-name">{m.name}</span>
            </li>
          ))}
        </ul>
        <p className="help-note">Import them to load this program?</p>
        <div className="dialog-btns">
          <button className="big-btn small" onClick={onConfirm}>Import & Load</button>
          <button className="big-btn small cancel" onClick={onCancel}>Cancel</button>
        </div>
      </div>
    </div>
  )
}

function ToolMenu({ children, open, onToggle }: { children: React.ReactNode; open: boolean; onToggle: () => void }) {
  return (
    <div className="tool-menu">
      <button className="tool-toggle" onClick={onToggle} title="Tools">
        <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden>
          <rect y="2" width="20" height="2.5" rx="1" fill="currentColor" />
          <rect y="8.5" width="20" height="2.5" rx="1" fill="currentColor" />
          <rect y="15" width="20" height="2.5" rx="1" fill="currentColor" />
        </svg>
      </button>
      {open && <div className="tool-pop">{children}</div>}
    </div>
  )
}

/** For the grown-up: how the blocks work, from the corner menu. */
function HowToPlay({ live, onClose }: { live: boolean; onClose: () => void }) {
  return (
    <div className="help" onClick={onClose}>
      <div className="help-card" onClick={(e) => e.stopPropagation()}>
        <h2>How to play</h2>
        <ol className="help-steps">
          <li><span>＋</span><p>Press <b>New move</b>: CORAL takes your picture and copies your pose. Tell CORAL what to change, then give it a name.</p></li>
          <li><span>✏️</span><p>Under <b>My moves</b>, press ✏️ to change a move or 🗑️ to delete it.</p></li>
          <li><span>🧩</span><p>Drag moves from the shelf and snap them under <b>when ▶ Dance! is pressed</b>.</p></li>
          <li><span>🔁</span><p>Put moves inside <b>repeat</b> to do them again and again.</p></li>
          {live ? (
            <li><span>▶</span><p>Press <b>Simulate</b> to watch CORAL on screen, or <b>Execute</b> to make the real robot dance too.</p></li>
          ) : (
            <li><span>▶</span><p>Press <b>Dance!</b> and watch CORAL go.</p></li>
          )}
        </ol>
        <p className="help-note">Grey blocks aren't snapped on, so CORAL skips them. Drag a block back to the shelf to throw it away.</p>
        <button className="big-btn small" onClick={onClose}>OK</button>
      </div>
    </div>
  )
}

export default function DanceGame() {
  const [program, setProgram] = useState<Step[]>([])
  const [isPlaying, setIsPlaying] = useState(false)
  const [move, setMove] = useState<{ pose: string; n: number } | null>(null)
  const [help, setHelp] = useState(false)
  const [live, setLive] = useState(false)
  const [failed, setFailed] = useState(false)
  const [hover, setHover] = useState<PoseHover | null>(null)
  const [toolOpen, setToolOpen] = useState(false)
  const [poses, setPoses] = useState(loadCustomPoses)
  /** The move maker, when open: a new move (editing null) or changing one. */
  const [studio, setStudio] = useState<{ editing: CustomPose | null } | null>(null)
  const [pendingImport, setPendingImport] = useState<ProgramImportData | null>(null)
  const [toast, setToast] = useState<string | null>(null)
  const workspaceRef = useRef<DanceWorkspaceHandle>(null)
  const tokenRef = useRef(0)
  const study = useStudy()
  /** The program as last logged (JSON), so only real changes are logged. */
  const loggedProgramRef = useRef(JSON.stringify(programEvent([]).program))

  const showToast = (msg: string) => {
    setToast(msg)
    setTimeout(() => setToast(null), 3000)
  }

  useEffect(() => {
    logEvent('game.open', { moves: movesById() })
    stopSubjectSelection()
    resetPose().catch(() => {})
    isLiveMode().then(setLive).catch(() => {})
    return () => {
      tokenRef.current++
      resetPose().catch(() => {})
    }
  }, [])

  // Every change to the blocks snapped under the start block (a drag or a typed number settles first).
  useEffect(() => {
    const timer = setTimeout(() => {
      const event = programEvent(program)
      const key = JSON.stringify(event.program)
      if (key === loggedProgramRef.current) return
      loggedProgramRef.current = key
      logEvent('dance.edit', event)
    }, PROGRAM_LOG_MS)
    return () => clearTimeout(timer)
  }, [program])

  const finish = () => {
    setIsPlaying(false)
    setMove(null)
    workspaceRef.current?.highlight(null)
  }

  const handlePlay = async (toRobot: boolean) => {
    const token = ++tokenRef.current
    const alive = () => tokenRef.current === token
    setIsPlaying(true)
    setFailed(false)
    logEvent('dance.play', { mode: !live ? 'dance' : toRobot ? 'execute' : 'simulate', ...programEvent(program) })
    let result = 'finished'
    try {
      await playSequence(
        program,
        alive,
        (step) => {
          setMove((m) => ({ pose: step.pose, n: (m?.n ?? 0) + 1 }))
          workspaceRef.current?.highlight(step.blockId)
        },
        { toRobot },
      )
    } catch (e) {
      console.warn('dance sequence failed', e)
      result = 'failed'
      if (alive()) setFailed(true)
    } finally {
      if (alive()) {
        logEvent('dance.end', { result })
        finish()
      }
    }
  }

  const handleStop = () => {
    logEvent('dance.end', { result: 'stopped' })
    tokenRef.current++
    finish()
  }

  const handleAddMove = () => setStudio({ editing: null })

  const refreshAfterPoseChange = async () => {
    await loadPoseIcons()
    workspaceRef.current?.refreshMoves()
    setPoses(loadCustomPoses())
  }

  const closeStudio = (saved: boolean) => {
    setStudio(null)
    if (saved) refreshAfterPoseChange()
  }

  const handleDeleteMove = async (id: string) => {
    logEvent('move.delete', { move: movesById([id])[id] ?? { id } })
    deleteCustomPose(id)
    await refreshAfterPoseChange()
  }

  const handleExportMoves = () => {
    setToolOpen(false)
    try {
      exportMoves()
      logEvent('moves.export')
    } catch {
      showToast('No moves to export')
    }
  }

  const handleImportMoves = async () => {
    setToolOpen(false)
    try {
      const result = await importMovesFromFile()
      if (!result) return
      logEvent('moves.import', { imported: result.imported, skipped: result.skipped, moves: movesById() })
      await refreshAfterPoseChange()
      showToast(result.imported > 0 ? `Imported ${result.imported} move${result.imported > 1 ? 's' : ''}${result.skipped > 0 ? ` (${result.skipped} already existed)` : ''}` : 'All moves already exist')
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Import failed')
    }
  }

  const handleExportProgram = () => {
    setToolOpen(false)
    const state = workspaceRef.current?.serializeWorkspace()
    if (!state) return
    exportProgram(state)
    logEvent('program.export', programEvent(program))
  }

  const handleImportProgram = async () => {
    setToolOpen(false)
    try {
      const data = await parseProgramFile()
      if (!data) return
      if (data.missing.length > 0) {
        setPendingImport(data)
      } else {
        loadProgram(data)
      }
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Import failed')
    }
  }

  const loadProgram = async (data: ProgramImportData) => {
    const remapped = finalizeProgramImport(data)
    logEvent('program.import', { added_moves: data.missing.map((m) => m.name) })
    await refreshAfterPoseChange()
    workspaceRef.current?.loadWorkspace(remapped)
    showToast('Program loaded')
  }

  const confirmProgramImport = async () => {
    if (!pendingImport) return
    const data = pendingImport
    setPendingImport(null)
    await loadProgram(data)
  }

  const ready = hasMoves(program)
  const pose = move && danceMove(move.pose)
  const bubble = pose
    ? `${pose.emoji} ${pose.label}!`
    : failed
      ? "Oops! I couldn't finish that dance"
      : !ready
        ? poses.length === 0
          ? 'Press ＋ New move to make my first move'
          : 'Snap some moves on to make me dance'
        : live
          ? 'Press Simulate or Execute to watch me go'
          : 'Press Dance! to watch me go'

  return (
    <div className="dance">
      <header className="top">
        <h1>Make CORAL dance!</h1>
        <CornerMenu
          onHelp={() => {
            logEvent('game.help')
            setHelp(true)
          }}
          menuPath={null}
        />
      </header>

      <main className="dance-main">
        <div className="dance-left">
          <section className="code-card">
            <ToolMenu open={toolOpen} onToggle={() => setToolOpen((o) => !o)}>
              <button className="tool-item" onClick={handleImportMoves}>Import Moves</button>
              <button className="tool-item" onClick={handleExportMoves}>Export Moves</button>
              <hr className="tool-sep" />
              <button className="tool-item" onClick={handleImportProgram}>Import Program</button>
              <button className="tool-item" onClick={handleExportProgram}>Export Program</button>
            </ToolMenu>
            <DanceWorkspace ref={workspaceRef} locked={isPlaying} onChange={setProgram} onPoseHover={setHover} onAddMove={handleAddMove} />
          </section>
          <MyMoves
            poses={poses}
            disabled={isPlaying}
            onAdd={handleAddMove}
            onEdit={(pose) => setStudio({ editing: pose })}
            onDelete={handleDeleteMove}
            onHover={setHover}
          />
        </div>

        <section className="stage">
          <div key={move ? move.n : bubble} className={`bubble ${pose ? 'move' : ''}`}>
            {bubble}
          </div>
          <div className={`robot ${isPlaying ? 'dancing' : ''}`}>
            <div className="floor" />
            <RobotViewer embedded look="stage" />
          </div>
          {isPlaying ? (
            <button className="big-btn stop" onClick={handleStop}>
              ■ Stop
            </button>
          ) : live ? (
            <div className="btn-row">
              <button className="big-btn pair" onClick={() => handlePlay(false)} disabled={!ready}>
                ▶ Simulate
              </button>
              <button className="big-btn pair execute" onClick={() => handlePlay(true)} disabled={!ready}>
                🤖 Execute
              </button>
            </div>
          ) : (
            <button className="big-btn" onClick={() => handlePlay(false)} disabled={!ready}>
              ▶ Dance!
            </button>
          )}
        </section>
      </main>

      <PosePreview hover={hover} />
      {help && <HowToPlay live={live} onClose={() => setHelp(false)} />}
      {studio && <PoseStudio editing={studio.editing} onClose={closeStudio} />}
      {pendingImport && <MissingMovesDialog data={pendingImport} onConfirm={confirmProgramImport} onCancel={() => setPendingImport(null)} />}
      {toast && <div className="dance-toast">{toast}</div>}
      <StudyBadge />
      {study.kind === 'off' && !study.declined && <SessionStart />}
    </div>
  )
}
