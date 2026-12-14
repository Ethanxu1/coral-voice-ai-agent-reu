// The child's moves, always on show under the blocks: one card per move (its
// stick figure and name) with ✏️ to change it and 🗑️ to delete it, and a card
// to make a new one.

import { useState } from 'react'
import type { CustomPose } from '../poseDesigner/customPoses'
import type { PoseHover } from './PosePreview'
import { poseIcon } from './skeleton'

interface Props {
  poses: CustomPose[]
  /** While the dance plays, moves can't be changed. */
  disabled: boolean
  onAdd: () => void
  onEdit: (pose: CustomPose) => void
  onDelete: (id: string) => void
  /** Pointer on a move's stick figure (null when it leaves): shows CORAL in that pose. */
  onHover: (hover: PoseHover | null) => void
}

export default function MyMoves({ poses, disabled, onAdd, onEdit, onDelete, onHover }: Props) {
  /** The move whose 🗑️ was pressed, waiting for "yes, delete it". */
  const [deleting, setDeleting] = useState<string | null>(null)

  return (
    <section className={`my-moves ${disabled ? 'locked' : ''}`} aria-label="My moves">
      <h2>My moves</h2>
      <div className="my-moves-row">
        <button className="move-card add" onClick={onAdd} disabled={disabled}>
          <span className="move-plus">＋</span>
          <b>New move</b>
        </button>
        {poses.map((p) => (
          <div key={p.id} className="move-card">
            <img
              className="move-icon"
              src={poseIcon(p.id)}
              alt=""
              onPointerEnter={(e) => onHover({ pose: p.id, rect: e.currentTarget.getBoundingClientRect() })}
              onPointerLeave={() => onHover(null)}
            />
            <b title={p.name}>{p.name}</b>
            <div className="move-btns">
              <button onClick={() => onEdit(p)} disabled={disabled} aria-label={`Change ${p.name}`} title="Change it">✏️</button>
              <button className="del" onClick={() => setDeleting(p.id)} disabled={disabled} aria-label={`Delete ${p.name}`} title="Delete it">🗑️</button>
            </div>
            {deleting === p.id && (
              <div className="move-confirm">
                <p>Delete it?</p>
                <div>
                  <button className="yes" onClick={() => { setDeleting(null); onDelete(p.id) }}>Yes</button>
                  <button onClick={() => setDeleting(null)}>No</button>
                </div>
              </div>
            )}
          </div>
        ))}
      </div>
    </section>
  )
}
