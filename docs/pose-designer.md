# Pose Designer: Handover

A child makes their own robot pose inside the [Dance Game](dance-game.md) (the **Pose Studio** panel): CORAL copies them from a camera snapshot, then they refine the pose by talking ("hey CORAL" … "lift your right arm higher", "that's a bit too much", "yes"), and type a name. CORAL never speaks on this page: its replies are on-screen text. Saved poses show up as moves in the [Dance Game](dance-game.md).

For setup and running the stack, see the [README](../README.md).

---

## 1. What it does

Since 2026-12-08 there is no separate page: the Dance Game opens the studio as a full-screen panel over the game (the program underneath is kept). **＋ New move** (on the "My moves" strip or the block shelf) opens it for a new move; a move card's **✏️** opens it on that move. `/pose-designer` redirects to `/dance-game`. The panel's header shows the three numbered steps (current one highlighted, done ones ticked) and a **✕** close button (closes without saving).

1. **📸 Take a picture**: camera on the left, CORAL on the right. **📸 Take my picture** starts a 5-second countdown (time to step back and pose), a white flash, then the snapshot. The robot ends up in the child's arm pose with the legs and head in the normal stand. The snapshot only needs the shoulders and arms in frame, not the hips. If it fails, the bubble says why and the button retries. When a pose already exists (retake, or changing a saved move) **↩ Keep my old pose** goes back without retaking.
2. **🗣️ Fix it**: CORAL on the left; on the right only CORAL's **last message** (text, not spoken), what it heard last, and the mic state (no chat log). The mic listens the whole time. CORAL starts **asleep** ("Say “hey CORAL” to talk to me"): speech is ignored (not shown, no LLM call) unless it contains **"hey CORAL"** / "hi CORAL" (also "hello"/"okay", and Whisper's "Carol"/"Corral"...). "Hey CORAL" alone **wakes** it: a soft chime, "I'm listening…", and the next thing said is the request. "Hey CORAL, lift your arm" in one go works too. After each answer it stays awake for a follow-up ("yes", "a bit less"); after 8 s with nobody talking it falls asleep again. Typed text and the Yes/No buttons always count. When CORAL proposes a change, a see-through teal **ghost** of the changed arm appears over the robot, with chips like "Right arm forward/up +10°" and 👍 Yes / 👎 No buttons. The robot only moves when the child says yes (or taps Yes). A small text box lets a grown-up type instead of speaking. With no change waiting, "Try one:" idea buttons (🙌 Arms up high, 👐 Arms out wide, 💪 Bend elbows; both arms, so CORAL's left/right doesn't matter) send that request as if typed. **📸 Retake** goes back to step 1; **I like it! ➜** (or saying "I'm done") goes to naming. Each visit to this step starts a fresh conversation.
3. **⭐ Name it**: the child types a name (max 24 characters; prefilled when changing a move) and presses **Save ⭐**. A changed move keeps its id, so blocks already using it play the new version.

Example:

| Child | CORAL | Screen |
|---|---|---|
| "Look, mom!" (asleep, no wake word) | nothing | nothing |
| "Hey CORAL." | (chime) | "I'm listening…" |
| "Can you lift your right arm up some more?" | "I'll lift my right arm up by 20 degrees. How's that?" | ghost arm 20° higher |
| "That's a bit too much." | "I'll lift my right arm up by 10 degrees instead." | ghost moves to 10° |
| "Yes." | "Here I go!" | robot glides there, ghost gone |
| (8 s quiet) | | back to "Say “hey CORAL”…" |

---

## 2. How it works

```
dance/DanceGame.tsx -> poseDesigner/PoseStudio.tsx (panel: SnapStep, FixStep, NameStep)
  ├─ poseDesigner/capture.ts        snapshot: /map-features?hipless=true -> /move, then arms onto a clean stand
  ├─ poseDesigner/useDesignConversation.ts
  │     mic (audio/liveListener.ts, streamed) -> /ws/listen (VAD + Whisper: partial text while talking, final after 0.6 s quiet, `wake` flag)
  │       partial with "hey CORAL" -> wake at once (chime) ; final -> POST /pose-design/turn (needs_wake_word while asleep) -> text reply
  │     proposal -> POST /pose-design/preview -> RobotViewer ghost
  │     yes -> POST /set-pose (glide, collision + fall check, wait until arrived)
  └─ poseDesigner/customPoses.ts    localStorage "coral.customPoses" -> Dance Game shelf
```

### One LLM turn per utterance (`backend/app/services/pose_design.py`)

No regex classifier in refine: each thing the child says is one LLM call (`LLM_MODEL`, strict JSON schema) that returns

- `action`: `propose` (change the pose), `accept` (yes to the waiting proposal), `reject` (no), `done` (finished), or `chat` (anything else, including things CORAL can't do);
- `reply`: what CORAL says, shown as text;

Wake word, without streaming speech-to-text: every utterance is transcribed by Whisper as usual, and the route strips the wake word (`strip_wake_word`). The wake word alone → `action: "wake"`; no wake word on a turn sent `needs_wake_word: true` (the page sends that while asleep) → `action: "ignore"`. Neither calls the LLM. The page keeps the asleep/awake state (`useDesignConversation`, `AWAKE_MS`). Saying "hey CORAL" to the screen showing "I'm listening…" takes ~1-2 s (silence tail + transcription);
- `changes`: for `propose`, the **whole** proposal measured from the current pose. Because it replaces the waiting proposal rather than adding to it, "that's too much" simply re-proposes a smaller number.

The model sees the current pose, the waiting proposal and the last 12 messages. Prompt: `backend/app/llm/prompts/pose_design.md`.

### Controls

The LLM never sees servo pulses. It works in eight "controls", degrees from the standing rest, where positive means the same on both arms:

| Control | Joint | Positive means |
|---|---|---|
| `left/right_arm_forward` | `*_sho_pitch` | swing the arm forward and up (≈90 straight ahead, ≈160 up) |
| `left/right_arm_out` | `*_sho_roll` | lift the arm out to the side (≈75 is a T) |
| `left/right_elbow_bend` | `*_el_yaw` | bend the elbow more |
| `left/right_forearm_out` | `*_el_pitch` | swing the bent forearm away from the body |

Arms only: the physical robot has no head servos, and leg changes can tip it over. The server clamps every proposal to the joint safe ranges (`robot_params.JOINT_SAFE_RANGES`) and reports only the part that can really happen; if nothing can, CORAL says it can't move that way any further. `backend/tests/test_pose_design.py` checks in the simulator that each control moves the hand the way its description says.

### The ghost

`POST /pose-design/preview` poses the proposed arm joints on a scratch copy of the live simulation (`AiNexSimulator.get_geom_poses(preview=...)`) and returns every link's position in the same layout `/ws/sim` streams. `RobotViewer`'s `ghost` prop draws translucent teal copies of only the links that would move.

---

## 3. File map

| File | Purpose |
|---|---|
| `frontend/src/poseDesigner/PoseStudio.tsx`, `.css` | The panel over the Dance Game (reuses the Dance Game's look from `DanceGame.css`) |
| `frontend/src/poseDesigner/useDesignConversation.ts` | Live events → wake/turn → show reply, proposal, ghost, applying a yes |
| `frontend/src/audio/liveListener.ts` | Streams the mic to `/ws/listen` (16 kHz PCM) |
| `backend/app/services/live_transcription.py`, `backend/app/api/routes/listen.py` | Live transcription: VAD, partial/final text, wake flag |
| `frontend/src/poseDesigner/capture.ts` | Snapshot capture, reading the robot's pose after capture |
| `frontend/src/poseDesigner/customPoses.ts` | Saved poses in localStorage (save, update, delete, import) |
| `frontend/src/api/poseDesign.ts` | `designTurn`, `previewPose` |
| `frontend/src/components/RobotViewer.tsx` | `ghost` prop |
| `backend/app/services/pose_design.py` | Controls, clamping, the LLM turn |
| `backend/app/api/routes/pose_design.py` | `/pose-design/turn`, `/pose-design/preview`, `/pose-design/skeletons`; `/pose-design/save-command` is unused since Follow me was removed (2026-12-08) |
| `backend/app/llm/prompts/pose_design.md` | The prompt |

---

## 4. Known issues and open items

1. **The LLM sometimes over-applies "both arms".** With one arm raised and one hanging, "lower both arms" occasionally also swings the hanging arm back a little. The ghost shows it and the child can say no; a bigger model (`LLM_MODEL`) or a code-side rule would fix it.
2. **Follow me was removed** (2026-12-08, user request). Its backend endpoint `/pose-design/save-command` (`is_save_command`) still exists, unused.
3. **Poses are stored per browser** (localStorage). They can be changed (✏️) and deleted (🗑️) from the Dance Game's My moves strip, but they don't reach the backend's pose library.
4. **Sim only.** Accepted changes and Dance Game playback don't use `to_robot`.
5. **The right elbow can't bend past the standing pose** (damaged servo, range 450-850), so "bend your right elbow" gets "I can't move that way".
6. **Snapshot: the right elbow stops at a 90° bend.** `r_el_yaw` is capped at the stand pulse (damaged servo, safe range 450-850), so a child's right elbow bent past 90° isn't copied.
7. **"Lift your arm higher" with no side**: if both arms are equally plausible, CORAL asks which arm (prompt rule) instead of moving.
8. **No frontend tests** (no runner). The backend side is covered by `backend/tests/test_pose_design.py`.
