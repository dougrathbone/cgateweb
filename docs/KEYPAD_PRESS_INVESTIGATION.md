# Keypad Press Types (short, long, double) — Investigation Notes

Where cgateweb stands on telling a short, long or double press of a C-Bus keypad key apart, what
is still unknown, and how to capture the data needed to decide. Tracks
[issue #172](https://github.com/dougrathbone/cgateweb/issues/172).

> **Status legend:** ✅ verified against real hardware · ⚠️ expected from how C-Bus keys are
> programmed, not yet observed through C-Gate · ❓ unknown / not captured.

## Current state

A key press reaches Home Assistant as whatever the key is programmed to send. Nothing infers a
press type.

- **Trigger Control keys (app 202)** ✅: each action selector the bus reports fires the trigger
  group's `event` entity with `{"event_type":"trigger","level":N}`, and the sending unit is
  published to `cbus/read/{net}/202/{group}/source_unit`. Keypad `trigger min|max` lines are
  decoded as selectors 0 and 255.
- **Lighting keys (app 56)** ✅: the group's state and level change like any other lighting group.
  There is no event for the press itself.
- **Raw capture** ✅: set `cbus_raw_event_log_apps` to the keypad's applications and every line
  for them is logged with a millisecond timestamp and republished to
  `cbus/read/{net}/{app}/{group}/raw`. Since this investigation started, comment-prefixed lines
  (`# lighting on …`, `# trigger event …`) are captured too; before, they were dropped unseen.

## Why press type is not on the bus

C-Bus has no "long press" message. A key sends the commands its programming in C-Bus Toolkit gives
it, so a press type can only be inferred from which commands arrive and how far apart. What each
key mode is expected to send (⚠️ — none of this has been captured through C-Gate yet):

| Key mode | Expected traffic | Press type recoverable from |
|---|---|---|
| Bell press | `on` at press, `off` at release | Time between the two |
| Dimmer | Short press: `on`/`off`. Hold: `ramp`, then `terminateramp` at release | Which commands arrive |
| Toggle / on / off | One `on` or `off` per press | Nothing: a hold looks like a press |
| Trigger | One action selector per press | Nothing, unless the key sends a different selector on hold |

Double press is two short presses close together under any mode, so it can only be recognised by
waiting to see whether a second press follows. Waiting delays every single press by that window.

## What we do not know (❓)

1. **Whether press and release both appear on the event port**, and in which form (`lighting on`,
   `# lighting on`, `#e# …`), for bell press and dimmer keys.
2. **Whether `ramp` and `terminateramp` from a held dimmer key appear at all.** C-Gate may report
   only the resulting level change.
3. **Timing jitter through C-Gate.** Timestamps are taken when the bridge receives a line, not when
   the key was pressed. If C-Gate batches lines, short and long presses could blur together.
4. **Whether `#sourceunit` is on every line**, which is needed to tell two keypads driving the same
   group apart.
5. **What thresholds real presses fall into**: how long a deliberate hold is, and how close two
   presses of a double press land.

## Why not guess

A wrong press type fires the wrong automation, which is worse than firing none: the user presses
"scene off" and gets "scene on". The HVAC and audio work set the rule that a decoder ships only
once real captures confirm what it reads (see [AUDIO_INVESTIGATION.md](./AUDIO_INVESTIGATION.md)).

## Home Assistant mapping

The MQTT `event` platform supports this directly: a per-key `event` entity with `event_types` such
as `press`, `long_press` and `double_press`, which HA automations can trigger on. If it ships, it
would be opt-in per group and leave the existing light, switch and trigger entities unchanged, so
installs that never configure it see no difference.

## How to capture (for testers)

1. Set `cbus_raw_event_log_apps` to the applications your keys use, usually `[56, 202]`.
   App 56 captures all lighting traffic, so do this when the house is quiet.
2. Restart the bridge. For each key you want to test, note its unit address and key mode
   (bell press, dimmer, toggle, trigger) from C-Bus Toolkit, then:
   - press it once, briefly
   - press and hold it for about two seconds
   - press it twice quickly
   - wait a few seconds between each so the groups of lines are easy to tell apart
3. Write down what you did and when, next to the lines it produced.
4. Collect the `C-Gate raw capture [app N]` lines from the add-on log. Use the log rather than the
   MQTT topic: the log keeps the timestamp, which is the measurement.

## Plan

1. **Capture** (now): every line a keypad produces is capturable.
2. **Measure** from real captures which key modes carry a recoverable press type, and the timing
   thresholds that separate them.
3. **Decide** whether the result is reliable enough to ship, and for which key modes.
4. **Publish** an opt-in `event` entity per configured key, with fixtures taken verbatim from the
   captures.
