# Participant page and take-over logging

Adds a participant-facing page to the Wizard-of-Oz server, and turns the wizard page (`/`) into one page
for the robot chat and the participant's window. The robot connection works as before.

## Run it

1. From the repo root, the first time: `npm install`
2. `node wizardOfOz/index.js`
3. Open two browser windows:
   - `http://localhost:8080` for the wizard (keep it out of the participant's sight). The old `/control` address opens it too.
   - `http://localhost:8080/participant` for the participant (press F11 for full screen)

   From another computer on the same network, use this computer's IP address instead of `localhost`.

## Wizard page

- The top line shows whether the server, the robot and the participant screen are connected.
- Participant ID and condition:
  - **none**: Take over button only
  - **basic**: robot state
  - **detailed**: state and a progress bar, and a small
    robot icon riding the bar's leading edge. To show a picture of your own robot instead, save it as
    `wizardOfOz/robot-icon.png` (or `.jpg`, `.jpeg`, `.webp`, `.svg`) and restart the server.
- Trial: Start thinking (`S`) for the first question, state buttons (`1` `2` `3`, and `4` for "I'm stuck"),
  progress slider (frozen while stuck), End trial (`E`). Shortcuts work when the cursor is not in a text box.
- What the robot says: the text box and Send. Below it, one timeline lists what was sent, what the robot heard,
  window changes (purple) and anything refused (red). The raw log is under "Log events".

## Typing what the robot says

- While a trial is running, the line you send is the robot's answer: the robot says it, the participant's window shows
  "Answered" with the bar at 100%, and the trial ends.
- `stuck` (any capitalisation) shows "I'm stuck" and freezes the progress bar until the trial ends. The robot does not say it.
- Between trials, lines are only spoken.

## The next question

The next trial starts by itself, so after the first Start thinking the Take over button is ready for every question:

- after an answer, once "Answered" has been on screen for 3 s (`NEXT_AFTER_ANSWER_MS` in `windowHub.js`);
- after a take-over, 1 s later (`NEXT_AFTER_TAKEOVER_MS`). The participant page shows "You've taken over" in between,
  and a double press cannot also take over the next question. The wizard page shows a red banner with the time.

The trial line counts down to the next trial. End trial during that countdown stops it (end of a block).
A trial that starts by itself is timed from that moment, so its times include reading the question. Pressing Start
thinking when the participant finishes asking restarts the clock there.

## What the participant page can see and do

It receives only the window: condition, state, progress and the trial's start.
It never receives typed robot lines, robot transcripts or the participant ID.
The only thing it can send is a take-over, and only one per trial.

## Log

Each server run writes `wizardOfOz/logs/events-<time>.csv`. That folder is in `.gitignore`, so participant data stays off GitHub.

| Column | Meaning |
|---|---|
| `server_time_iso`, `server_time_ms` | when the server recorded the event |
| `participant_id`, `condition`, `trial_id` | context (trial is blank between trials) |
| `event` | `participant`, `condition`, `trial_start`, `state`, `progress`, `answer`, `takeover`, `takeover_ignored`, `trial_end`, `next_trial_cancelled`, `participant_screen_connected`, `participant_screen_disconnected` |
| `value` | the new condition, state or progress; the answer's text; `THINKING (auto)` for a trial that started by itself; or why a trial ended (`answered`, `takeover`, `wizard`, `replaced`) |
| `client_elapsed_ms` | take-over time measured in the participant's browser, from the trial appearing to the press (no network delay) |
| `server_elapsed_ms` | time since the trial started on the server's clock (cross-check) |

## Test

`node wizardOfOz/test_participant.js` starts its own server on a spare port with a temporary log folder and runs 70 checks. No robot or browser needed.

## For the trial script (later)

Connect to `ws://<host>:8080/?role=control` and send JSON commands:

```json
{"cmd": "set_participant", "value": "P01"}
{"cmd": "set_condition", "value": "detailed"}
{"cmd": "start_trial", "value": "A3"}
{"cmd": "set_state", "value": "CONVERGING"}
{"cmd": "set_state", "value": "STUCK"}
{"cmd": "set_progress", "value": 62}
{"cmd": "end_trial"}
```

The trial label in `start_trial` is optional; without one, trials are numbered.
