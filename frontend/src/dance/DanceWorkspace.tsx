// The block-coding area: a Blockly workspace with the dance blocks on a shelf
// down its left side and the start block already placed.

import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react'
import * as Blockly from 'blockly/core'
import * as En from 'blockly/msg/en'
import { ADD_MOVE_CALLBACK, START_BLOCK, blockPose, danceTheme, defineDanceBlocks, readProgram, toolbox, type Step } from './blocks'
import type { PoseHover } from './PosePreview'
import { loadPoseIcons } from './skeleton'
import { applyStepDragging } from './dragging'
import { loadCustomPoses } from '../poseDesigner/customPoses'

Blockly.setLocale(En as unknown as Record<string, string>)

export interface DanceWorkspaceHandle {
  /** Light up the block that is playing now (null clears it). */
  highlight: (blockId: string | null) => void
  /** Serialize the workspace for export. */
  serializeWorkspace: () => object | null
  /** Replace the workspace with a serialized state (import). */
  loadWorkspace: (state: object) => void
  /**
   * After moves change (new, changed, deleted, imported): update the shelf,
   * remove blocks of deleted moves, and redraw the rest with each move's
   * current picture and name.
   */
  refreshMoves: () => void
}

interface Props {
  /** While locked (the dance is playing) blocks can't be moved or edited. */
  locked: boolean
  /** Called with the program whenever the blocks change. */
  onChange: (steps: Step[]) => void
  /** Called when the pointer goes onto a move block's stick figure (null when it leaves). */
  onPoseHover: (hover: PoseHover | null) => void
  /** Called when the shelf's "+ New move" button is pressed. */
  onAddMove: () => void
}

/**
 * The move whose stick figure `target` is part of, on the workspace or the
 * shelf. Its rect spans from the icon to the block's right edge, so the popup
 * sits beside the block instead of over its label.
 */
function hoveredPose(workspace: Blockly.WorkspaceSvg, target: EventTarget | null): PoseHover | null {
  const icon = target instanceof Element ? target.closest('.blocklyImageField') : null
  const group = icon?.closest('[data-id]')
  const id = group?.getAttribute('data-id')
  if (!icon || !group || !id) return null
  const block = workspace.getBlockById(id) ?? workspace.getFlyout()?.getWorkspace().getBlockById(id)
  const pose = block && blockPose(block)
  if (!pose) return null
  const at = icon.getBoundingClientRect()
  // The block's own outline (its group also holds the blocks stacked under it).
  const right = (group.querySelector(':scope > .blocklyPath') ?? icon).getBoundingClientRect().right
  return { pose, rect: new DOMRect(at.x, at.y, right - at.x, at.height) }
}

type Region = Blockly.MetricsManager.ContainerRegion

/** Room left under the last block to drop more, as a share of the view's height. */
const ROOM_BELOW = 0.5

/**
 * Scrolls up and down, not sideways: the scroll area starts at the workspace's
 * top-left (the start block stays put at the top) and is only wider than the
 * view if blocks stick out past its right edge. Blockly's default lets the
 * blocks be pushed far off in every direction.
 */
class VerticalMetricsManager extends Blockly.MetricsManager {
  override getScrollMetrics(inWorkspaceUnits?: boolean, view?: Region, content?: Region): Region {
    const v = view ?? this.getViewMetrics(inWorkspaceUnits)
    const c = content ?? this.getContentMetrics(inWorkspaceUnits)
    const left = Math.min(0, c.left)
    const top = Math.min(0, c.top)
    const right = Math.max(left + v.width, c.left + c.width)
    const bottom = Math.max(top + v.height, c.top + c.height + v.height * ROOM_BELOW)
    return { left, top, width: right - left, height: bottom - top }
  }
}

/** Gap (px) between the scrollbars and the card's edges, clear of its rounded corners. */
const SCROLLBAR_MARGIN = 14

/** Show a scrollbar only when there's somewhere to scroll that way (CSS classes on the host). */
function showNeededScrollbars(workspace: Blockly.WorkspaceSvg, host: HTMLElement): void {
  const metrics = workspace.getMetricsManager()
  const scroll = metrics.getScrollMetrics()
  const view = metrics.getViewMetrics()
  host.classList.toggle('side-scroll', scroll.width > view.width + 1)
  host.classList.toggle('up-down-scroll', scroll.height > view.height + 1)
}

const DanceWorkspace = forwardRef<DanceWorkspaceHandle, Props>(function DanceWorkspace({ locked, onChange, onPoseHover, onAddMove }, ref) {
  const hostRef = useRef<HTMLDivElement>(null)
  const workspaceRef = useRef<Blockly.WorkspaceSvg | null>(null)
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const onPoseHoverRef = useRef(onPoseHover)
  onPoseHoverRef.current = onPoseHover
  const onAddMoveRef = useRef(onAddMove)
  onAddMoveRef.current = onAddMove

  useEffect(() => {
    let disposed = false
    let cleanup = () => {}
    // The block icons are drawn by the server, so they're fetched before any block is made.
    loadPoseIcons().then(() => {
      if (!disposed) cleanup = createWorkspace(hostRef.current!)
    })
    return () => {
      disposed = true
      cleanup()
    }
  }, [])

  function createWorkspace(host: HTMLDivElement): () => void {
    defineDanceBlocks()
    const workspace = Blockly.inject(host, {
      toolbox: toolbox(),
      theme: danceTheme(),
      renderer: 'zelos',
      trashcan: true,
      sounds: false,
      zoom: { controls: true, startScale: 0.9 },
      move: { scrollbars: true, drag: true, wheel: true },
      plugins: { metricsManager: VerticalMetricsManager },
    })
    workspaceRef.current = workspace
    // Blockly's scrollbars hug the edges; these sit inside the rounded corners.
    workspace.scrollbar?.dispose()
    workspace.scrollbar = new Blockly.ScrollbarPair(workspace, true, true, undefined, SCROLLBAR_MARGIN)
    workspace.scrollbar.resize()
    applyStepDragging(workspace)
    workspace.registerButtonCallback(ADD_MOVE_CALLBACK, () => onAddMoveRef.current())
    Blockly.serialization.blocks.append({ type: START_BLOCK, x: 30, y: 30, deletable: false }, workspace)
    workspace.addChangeListener(Blockly.Events.disableOrphans)
    workspace.addChangeListener(() => showNeededScrollbars(workspace, host))
    workspace.addChangeListener((e) => {
      if (!e.isUiEvent) onChangeRef.current(readProgram(workspace))
    })

    const resize = new ResizeObserver(() => Blockly.svgResize(workspace))
    resize.observe(host)

    const hover = (e: PointerEvent) => onPoseHoverRef.current(hoveredPose(workspace, e.target))
    const unhover = () => onPoseHoverRef.current(null)
    host.addEventListener('pointerover', hover)
    host.addEventListener('pointerleave', unhover)
    host.addEventListener('pointerdown', unhover)
    return () => {
      host.removeEventListener('pointerover', hover)
      host.removeEventListener('pointerleave', unhover)
      host.removeEventListener('pointerdown', unhover)
      resize.disconnect()
      workspace.dispose()
      workspaceRef.current = null
      unhover()
    }
  }

  useEffect(() => {
    workspaceRef.current?.setIsReadOnly(locked)
  }, [locked])

  useImperativeHandle(ref, () => ({
    highlight: (blockId) => workspaceRef.current?.highlightBlock(blockId),
    serializeWorkspace: () => {
      const ws = workspaceRef.current
      return ws ? Blockly.serialization.workspaces.save(ws) : null
    },
    loadWorkspace: (state: object) => {
      const ws = workspaceRef.current
      if (!ws) return
      ws.clear()
      Blockly.serialization.workspaces.load(state as any, ws)
    },
    refreshMoves: () => {
      const ws = workspaceRef.current
      if (!ws) return
      ws.updateToolbox(toolbox())
      const ids = new Set(loadCustomPoses().map((p) => p.id))
      for (const block of ws.getAllBlocks(false)) {
        const pose = blockPose(block)
        if (pose && !ids.has(pose) && !block.isDisposed()) block.dispose(true)
      }
      // A block reads its icon and name when it's made, so make them again.
      Blockly.serialization.workspaces.load(Blockly.serialization.workspaces.save(ws), ws)
      ws.clearUndo()
    },
  }), [])

  return <div className={`dance-workspace ${locked ? 'locked' : ''}`} ref={hostRef} />
})

export default DanceWorkspace
