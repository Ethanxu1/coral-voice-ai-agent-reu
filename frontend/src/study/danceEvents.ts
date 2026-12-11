// The dance program as the study log stores it: blocks without their Blockly
// ids, plus the moves it uses (name and pulses), so the log viewer can draw it
// even after the moves are changed or deleted.

import type { Step } from '../dance/blocks'
import type { DanceSpeed } from '../dance/poses'
import { movesById, type LoggedPose } from './studyLog'

export type LoggedStep =
  | { kind: 'pose'; pose: string; speed: DanceSpeed }
  | { kind: 'repeat'; times: number; body: LoggedStep[] }

export const programForLog = (steps: Step[]): LoggedStep[] =>
  steps.map((s) => (s.kind === 'pose' ? { kind: 'pose', pose: s.pose, speed: s.speed } : { kind: 'repeat', times: s.times, body: programForLog(s.body) }))

function poseIds(steps: LoggedStep[], into = new Set<string>()): Set<string> {
  for (const s of steps) {
    if (s.kind === 'pose') into.add(s.pose)
    else poseIds(s.body, into)
  }
  return into
}

/** The program and the moves in it, for `dance.edit` / `dance.play` events. */
export function programEvent(steps: Step[]): { program: LoggedStep[]; moves: Record<string, LoggedPose> } {
  const program = programForLog(steps)
  return { program, moves: movesById(poseIds(program)) }
}
