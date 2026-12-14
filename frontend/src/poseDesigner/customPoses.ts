// Poses a child made in the Pose Studio (Dance Game). Kept in this browser's localStorage
// (no accounts or server storage yet), so they survive a refresh and show up
// as moves in the Dance Game.

const STORAGE_KEY = 'coral.customPoses'
export const MAX_NAME_LENGTH = 24

export interface CustomPose {
  id: string
  name: string
  /** Full-body hardware servo pulses (0-1000), the same format as the Dance Game presets. */
  pulses: Record<string, number>
}

const isPulse = (v: unknown) => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 1000

/** Anything in storage that isn't a well-formed pose is skipped. */
function isCustomPose(v: unknown): v is CustomPose {
  if (!v || typeof v !== 'object') return false
  const p = v as Record<string, unknown>
  return (
    typeof p.id === 'string' &&
    typeof p.name === 'string' &&
    !!p.pulses &&
    typeof p.pulses === 'object' &&
    Object.values(p.pulses as object).every(isPulse)
  )
}

export function loadCustomPoses(): CustomPose[] {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]')
    return Array.isArray(raw) ? raw.filter(isCustomPose) : []
  } catch {
    return []
  }
}

/** Save a new pose and return it. */
export function saveCustomPose(name: string, pulses: Record<string, number>): CustomPose {
  const pose: CustomPose = {
    id: `custom-${Date.now().toString(36)}`,
    name: name.trim().slice(0, MAX_NAME_LENGTH),
    pulses,
  }
  localStorage.setItem(STORAGE_KEY, JSON.stringify([...loadCustomPoses(), pose]))
  return pose
}

/** Change a pose's name and pulses, keeping its id (so dance blocks using it play the new version). Returns false if it's gone. */
export function updateCustomPose(id: string, name: string, pulses: Record<string, number>): boolean {
  const poses = loadCustomPoses()
  const pose = poses.find((p) => p.id === id)
  if (!pose) return false
  pose.name = name.trim().slice(0, MAX_NAME_LENGTH)
  pose.pulses = pulses
  localStorage.setItem(STORAGE_KEY, JSON.stringify(poses))
  return true
}

/** Delete a pose by id. Returns true if it existed. */
export function deleteCustomPose(id: string): boolean {
  const poses = loadCustomPoses()
  const filtered = poses.filter((p) => p.id !== id)
  if (filtered.length === poses.length) return false
  localStorage.setItem(STORAGE_KEY, JSON.stringify(filtered))
  return true
}

/** Import poses, skipping any whose name (case-insensitive) already exists. Returns the count imported. */
export function importCustomPoses(incoming: { name: string; pulses: Record<string, number> }[]): number {
  const existing = loadCustomPoses()
  const existingNames = new Set(existing.map((p) => p.name.toLowerCase()))
  const toAdd: CustomPose[] = []
  for (const p of incoming) {
    const trimmed = p.name.trim().slice(0, MAX_NAME_LENGTH)
    if (!trimmed || existingNames.has(trimmed.toLowerCase())) continue
    if (!p.pulses || typeof p.pulses !== 'object' || !Object.values(p.pulses).every(isPulse)) continue
    toAdd.push({
      id: `custom-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      name: trimmed,
      pulses: p.pulses,
    })
    existingNames.add(trimmed.toLowerCase())
  }
  if (toAdd.length === 0) return 0
  localStorage.setItem(STORAGE_KEY, JSON.stringify([...existing, ...toAdd]))
  return toAdd.length
}
