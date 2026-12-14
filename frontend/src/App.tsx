import { lazy, Suspense } from 'react'
import { Routes, Route, Link, Navigate } from 'react-router-dom'
import RefinedDemo from './pages/RefinedDemo'
import Welcome from './pages/Welcome'
import Tutorial from './pages/tutorial/Tutorial'
import PoseTester from './pages/PoseTester'
import SubjectSelect from './pages/SubjectSelect'
import TestFunctionality from './pages/TestFunctionality'
import RockPaperScissorsLearn from './pages/RockPaperScissors'
import RpsPlay from './pages/RpsPlay'
import RpsCustom from './pages/RpsCustom'
import RockPaperScissorsMenu from './pages/RockPaperScissorsMenu'
import GestureStudio from './pages/GestureStudio'
import GestureRecord from './pages/GestureRecord'
import GestureLibrary from './pages/GestureLibrary'
import ConnectionStatus from './components/ConnectionStatus'
import { StudyGuard } from './study/StudyControls'
import './App.css'

// Loaded on demand so Blockly stays out of the bundle every other page downloads.
const DanceGame = lazy(() => import('./pages/DanceGame'))
const StudyLogs = lazy(() => import('./pages/StudyLogs'))

function App() {
  const mainView = (
    <div className="app launcher">
      <div className="launcher-card">
        <h1 className="launcher-logo">
          coral<span>.</span>
        </h1>
        <Link to="/welcome" className="start-demo-banner">
          ✨ Start Demo Here
        </Link>
        <div className="launcher-actions">
          <Link to="/rock-paper-scissors" className="launcher-btn wide">
            ✊✋✌️ Rock Paper Scissors
          </Link>
          <Link to="/gestures" className="launcher-btn wide">
            🧍 Gesture Studio
          </Link>
          <Link to="/dance-game" className="launcher-btn wide">
            💃 Dance Game
          </Link>
        </div>
        <ConnectionStatus />
        <nav className="launcher-footer" aria-label="Developer tools">
          <span className="launcher-footer-label">Developer tools</span>
          <Link to="/test" className="launcher-footer-link">
            Joint test
          </Link>
          <Link to="/pose-tester" className="launcher-footer-link">
            Pose tester
          </Link>
          <Link to="/subject-select" className="launcher-footer-link">
            Subject select
          </Link>
          <Link to="/study-logs" className="launcher-footer-link">
            Study logs
          </Link>
        </nav>
      </div>
    </div>
  )

  return (
    <>
      <StudyGuard />
      <Routes>
        <Route path="/" element={mainView} />
        <Route path="/welcome" element={<Welcome />} />
        <Route path="/home" element={<RefinedDemo />} />
        <Route path="/tutorial" element={<Tutorial />} />
        <Route path="/pose-tester" element={<PoseTester />} />
        <Route path="/subject-select" element={<SubjectSelect />} />
        <Route path="/test" element={<TestFunctionality />} />
        <Route path="/rock-paper-scissors" element={<RockPaperScissorsMenu />} />
        <Route path="/rock-paper-scissors/learn" element={<RockPaperScissorsLearn />} />
        <Route path="/rock-paper-scissors/play" element={<RpsPlay />} />
        <Route path="/rock-paper-scissors/custom" element={<RpsCustom />} />
        <Route path="/gestures" element={<GestureStudio />} />
        <Route path="/gestures/record" element={<GestureRecord />} />
        <Route path="/gestures/library" element={<GestureLibrary />} />
        <Route path="/dance-game" element={<Suspense><DanceGame /></Suspense>} />
        {/* Designing a pose now happens inside the Dance Game. */}
        <Route path="/pose-designer" element={<Navigate to="/dance-game" replace />} />
        <Route path="/study-logs" element={<Suspense><StudyLogs /></Suspense>} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </>
  )
}

export default App
