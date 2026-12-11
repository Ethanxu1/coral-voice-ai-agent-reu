// Poses in the log viewer: a stick figure per pose (fetched in batches from
// /pose-design/skeletons, the Dance Game's icon drawing), and a 3D CORAL in
// that pose when one is clicked.

import { createContext, useContext, useEffect, useState } from 'react'
import RobotViewer from '../../components/RobotViewer'
import { poseSkeletons, previewPose } from '../../api/poseDesign'
import { skeletonSvg } from '../../dance/skeleton'

type Pulses = Record<string, number>

/** The server takes this many poses per call. */
const BATCH_MAX = 100
const BATCH_WAIT_MS = 30

const figures = new Map<string, Promise<string | null>>()
let waiting: { key: string; pulses: Pulses; done: (uri: string | null) => void }[] = []
let timer: ReturnType<typeof setTimeout> | undefined

const colour = (name: string, fallback: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback

/** Ask for every figure requested in the last few ms in one call (per 100). */
async function fetchWaiting() {
  timer = undefined
  const batch = waiting
  waiting = []
  for (let i = 0; i < batch.length; i += BATCH_MAX) {
    const chunk = batch.slice(i, i + BATCH_MAX)
    try {
      const skeletons = await poseSkeletons(Object.fromEntries(chunk.map((w, j) => [String(j), w.pulses])))
      const ink = colour('--pal-navy', '#0F4C75')
      chunk.forEach((w, j) => {
        const s = skeletons[String(j)]
        w.done(s ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(skeletonSvg(s, ink))}` : null)
      })
    } catch {
      chunk.forEach((w) => {
        figures.delete(w.key)
        w.done(null)
      })
    }
  }
}

function figure(pulses: Pulses): Promise<string | null> {
  const key = JSON.stringify(pulses)
  let p = figures.get(key)
  if (!p) {
    p = new Promise((done) => waiting.push({ key, pulses, done }))
    figures.set(key, p)
    timer ??= setTimeout(fetchWaiting, BATCH_WAIT_MS)
  }
  return p
}

/** Opens the 3D view of a pose (provided by the page). */
export const Show3D = createContext<(pose: { pulses: Pulses; label: string }) => void>(() => {})

/** A pose as a small stick figure; click for CORAL in 3D. */
export function PoseFigure({ pulses, label, size = 72, tone }: { pulses: Pulses | null | undefined; label?: string; size?: number; tone?: 'proposed' | 'after' }) {
  const [uri, setUri] = useState<string | null>(null)
  const show3d = useContext(Show3D)
  const key = pulses ? JSON.stringify(pulses) : ''
  useEffect(() => {
    if (!pulses) return
    let current = true
    figure(pulses).then((u) => current && setUri(u))
    return () => {
      current = false
    }
  }, [key])
  if (!pulses) return null
  return (
    <button className={`sl-figure ${tone ?? ''}`} style={{ width: size }} onClick={() => show3d({ pulses, label: label ?? '' })} title="Show CORAL in 3D">
      <span className="sl-figure-img" style={{ height: size }}>{uri ? <img src={uri} alt="" /> : '🤖'}</span>
      {label && <span className="sl-figure-label">{label}</span>}
    </button>
  )
}

/** The 3D view, over the page. */
export function Pose3D({ pose, onClose }: { pose: { pulses: Pulses; label: string }; onClose: () => void }) {
  const [links, setLinks] = useState<Float32Array | null>(null)
  useEffect(() => {
    let current = true
    previewPose(pose.pulses).then((l) => current && setLinks(l)).catch(() => {})
    return () => {
      current = false
    }
  }, [pose])
  return (
    <div className="sl-modal" onClick={onClose}>
      <div className="sl-3d" onClick={(e) => e.stopPropagation()}>
        <div className="sl-3d-robot">
          <RobotViewer embedded look="stage" fov={46} pose={links} />
        </div>
        <p>{pose.label}</p>
        <button onClick={onClose}>Close</button>
      </div>
    </div>
  )
}
