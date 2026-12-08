// Getting the child's pose onto the robot for the Pose Studio: a camera
// snapshot, then the arms put on a clean stand.

import { getJointPulses, move, setPose } from '../api/robot'
import { mapFeatures } from '../api/vision'
import { STAND_PULSES as STAND } from '../dance/poses'

/** The joints a designed pose sets: the arms (the legs stay in the stand, see pose_design.py). */
const ARM_JOINTS = Object.keys(STAND).filter((j) => /_(sho|el)_/.test(j))

/** Only the arm joints of `pulses`. */
export const armsOf = (pulses: Record<string, number>): Record<string, number> =>
  Object.fromEntries(ARM_JOINTS.filter((j) => j in pulses).map((j) => [j, pulses[j]]))

/**
 * The robot's arms as they are now (or as they were in `pulses`), on a clean
 * stand: the full-body pose to design from. The robot is moved there too (the
 * head and legs back to the stand).
 */
export async function poseFromRobot(pulses?: Record<string, number>): Promise<Record<string, number>> {
  const pose = { ...STAND, ...armsOf(pulses ?? (await getJointPulses())) }
  await setPose(pose, { durationMs: 500, waitUntilArrived: true })
  return pose
}

/**
 * Snap the camera and put the robot in the child's pose (behind the server's
 * collision and fall checks). Only the arms are used, so the hips needn't be in
 * frame. Returns what to tell the child if it didn't work.
 */
export async function copyPoseFromCamera(): Promise<string | null> {
  const seen = await mapFeatures({ hipless: true })
  if (!seen.poseDetected) return seen.detail ?? "I couldn't see you. Step back so I can see your arms and hips."
  const { safety } = await move(seen.commands)
  if (safety.fallBlocked) return 'That pose would tip me over! Try a different one.'
  return null
}

