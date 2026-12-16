# Study logs

Records what each group does in the Dance Game (making moves in the Pose Studio,
talking to CORAL, building and playing dances) so it can be reviewed and coded
after a study session. Screen recordings cover the rest.

## Running a session

1. Open the Dance Game. A **New session** box asks the facilitator to start a
   recorded session (type a group label, e.g. "Group 3", optional) or to
   **Play without recording**.
2. While recording, a small **● Recording · Group 3** badge sits in the
   bottom-left corner. Reloading the page or restarting the backend does not
   stop the recording, and the children can't leave the game: every other page
   sends them back.
3. To finish, tap the badge → **End session…**, or Exit in the ⋯ menu, and type
   the facilitator password (default `8888`; change it with
   `CORAL_STUDY_PASSWORD` in `.env`). The box appears again for the next group.
   Moves the children made stay in the browser for the next session.

"Not recording" on the badge means nothing is logged; tap it to start.

## What is logged

Each event has a time and what happened:

| Area | Events |
|---|---|
| Making moves | opened the move maker (new / changing a move), each step, camera snapshot (the photo + the body points read from it + CORAL's copy), retake, keep old pose, saved (new, or changed: before and after), deleted, closed without saving |
| Talking to CORAL | every turn meant for CORAL: said / typed / tapped an idea / tapped Yes-No, the words, CORAL's reply, the suggested change with before/after poses, accepted (and whether the robot got there), refused; mic failures. Talk CORAL ignored (no "hey CORAL") is not logged. |
| Dancing | every change to the program (which moves, repeats, speeds), each Dance / Simulate / Execute and how it ended |
| Other | page loads (so reloads show), How to play, imports/exports |

Files: `logs/study/<session id>/` — `events.jsonl`, `images/*.jpg`,
`meta.json`, `annotations.json`. `logs/` is not committed to git.

## Uploading to the study portal

To have the teacher label photos with student IDs (and then erase the photos),
run the study portal (`../coral-study-portal`, see its README) and set in `.env`:

```sh
CORAL_STUDY_UPLOAD_URL=https://<portal host>/api/sessions
CORAL_STUDY_UPLOAD_TOKEN=<the portal's PORTAL_UPLOAD_TOKEN>
```

Each session uploads when it ends. If the portal can't be reached it tries
again when the next session ends and when the backend restarts (watch
`logs/stack.log` for `study upload:`). The local copy stays on the laptop.

A session's page in the log viewer asks the portal whether it has that
session (the portal, not the laptop's own "uploaded" mark, so a portal that
lost its data shows the truth). If it doesn't, an **⬆ Upload to portal**
button sends it; sending one the portal already has is harmless. An imported
session counts as there when its original is. Needs a portal new enough to
answer `GET /api/uploads/<id>`.

The upload (and **⬇ Export**) also carries `figures.json` (a stick figure of
every pose in the session) and `robot3d.json` (where each robot part is in
each pose, standing at the stand keyframe: the portal's click-to-3D view),
drawn by the simulator (`backend/app/services/study_figures.py`,
`AiNexSimulator.get_standing_geom_poses`), because the portal has no
simulator of its own. The portal keeps its own copy of the robot meshes. Researchers then see the whole timeline on the portal, as here,
with their notes shared there. Tests never upload: `tests/conftest.py` blanks
the upload URL even when `.env` sets it.

## Viewing and coding sessions

Home → Developer tools → **Study logs** (`/study-logs`; blocked while a session
is recording).

- The list shows every session (title, group, date, length, themes). Import a
  session exported from another laptop with **Import session (.zip)**; export
  one with ⬇.
- A session opens as a timeline. Stick figures can be clicked to see CORAL in
  3D. Snapshots show the photo with the body points CORAL used.
- Give the session a title and notes at the top. On any event, 🏷️ adds themes
  (e.g. "frustration", "pride", "help from a friend") and a note. Filter by
  area, by theme, or "Key moments only". Notes save automatically.
