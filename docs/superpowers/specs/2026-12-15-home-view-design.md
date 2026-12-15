# Home view: all radio activity as one ambient picture

Date: 2026-12-15 · Status: concept and signal logic agreed with the operator; **the look is undecided** (#388) · Parent issue: #383

Nothing here is built yet. `CLAUDE.md` describes what runs today.

## Why

The kiosk now hangs on a large TV. Two things followed:

- It became the ambient art the operator had in mind. It is almost always muted: "the visual is king".
- AirPlay became arguably the more important use: "airplay takes over when I want it to".

Modes don't fit that. A mode ties what you see to what you hear, because the design assumed one speaker. With the speaker off, the picture shouldn't have to wait for it.

The map also wore thin. The operator: "as interesting as the kc map has been, it is also underwhelming in its regularity". The map draws where towers are, and towers don't move. The thing that fills the screen carries the least news.

## The idea

**Home** is the default: one picture of all radio activity, silent unless AirPlay is playing.

**Listening** is a place you go. Pick City, CB or Shortwave and you get that radio's sound and its existing wall: the Kansas City map, the Horizon or the Atlas. Muting or leaving returns you home.

| | Home | Listening |
|---|---|---|
| Shows | Everything, as one picture | One kind, in detail |
| Sound | Silent, or AirPlay | That radio |
| Radios | Sample as widely as possible | One commits to the choice |
| Ends | Never | When the operator mutes or leaves |

Nothing already built is thrown away. The map's regularity is useful when listening, because "which repeater is that?" is then the question.

## Decisions

**From the operator**
- Home covers any kind of radio activity. Focusing on one kind is a separate act.
- All radios go into one visualization. Taking turns between the existing walls was considered and is not it.
- The map can give way to "a more esoteric metaphor".
- A signal, once seen, stays on until the scanner next returns to that frequency. Still there: it stays. Gone: it closes.
- That logic holds "for whatever visual is actually decided".
- Scanner audio comes out of the Pi (#372).

**Proposed in the same discussion, and not objected to.** Confirm before relying on the details:
- One miss dims and two misses close, and the other latch rules below.
- AirPlay shrinks to a small credit (#391). The Sleeve was approved two weeks earlier, so show a mockup first.
- Position in the picture comes from behaviour, not from address.
- A new mode has to add something to see at home. One that only adds audio waits.

**Standing rules that still apply**
- Weather alerts and SAME break-in override everything.
- Never leave a listening view automatically. The operator rejected automatic hops for HF and CB: "what if i wasn't done shortwave listening?"

## Signal logic

### Short, even looks

Nobody is listening at home, so nothing holds the radio. Every group gets the same short look.

- A look needs about 0.6 s before a lane can open (retune settle, 500 ms warm-up, 100 ms to open). Below about 0.65 s it hears nothing.
- The default group dwell is 3 s. About 1 s is the starting point for home. Time for a full pass depends on the number of groups, so measure it on the real channel list (#385).
- Equal time matters. Today busy groups get longer looks, which would make busy things look busier than they are.

### The latch

1. **Heard:** latch on, or confirm.
2. **Seen to end while watching:** close at once.
3. **The radio hops away while it's on:** keep it.
4. **A full look doesn't hear it:** one miss dims, two misses close. A look can land in the pause between two people talking.
5. **Nobody has looked for too long:** fade. Don't show it as live. This happens to every other radio's signals while the operator is listening to one.

Shortwave windows come round far more slowly than city groups, so distant signals change more slowly than local ones. That is accepted, and wanted.

### What the visual gets

Any visual must be drawable from these alone.

| Fact | Meaning |
|---|---|
| State | Live, dimming or fading |
| How long | First seen to last confirmed. An estimate: the true ends fall between looks |
| Strength | dB at open |
| Rarity | How unusual this signal is for this hour, against its own history |
| Radio | City, CB or shortwave |
| Certainty | Looks confirmed against looks missed |

Service family, name and compass direction are available when known. A visual can't depend on them: CB has no location, and many shortwave and Close Call signals have no name.

Patterns over repeated looks suggest a type. These are guesses to check on real data, not facts:

| Pattern | Likely |
|---|---|
| On at every look, steady strength | Beacon, or a data or control channel |
| On for many looks, then gone | Long broadcast |
| On and off for minutes | Conversation |
| Seen once | Kerchunk or quick call |
| Never seen before | Surprise |

### What it can't know

- Short calls between looks are missed.
- The city radio hears about 2.4 MHz at a time. CB and shortwave share one Airspy and take turns.
- A repeater's strength doesn't change with who is talking, so strength alone can't tell a conversation from a beacon.

## The look

Undecided. #388 prototypes it on real recorded days, and the operator picks on the TV.

**What any candidate must do**
- Make an ordinary day and a strange day look different from across the room.
- Look good when little is happening. City traffic is too sparse for live-only visuals (`ROADMAP.md`, Idea 3), so the picture needs memory: live signals act on something that already holds the last several hours.
- Fit every radio, including signals with no location.
- Show uncertainty as uncertainty.
- Be true. It is data art, not a screensaver.

**On the table**

| Direction | The idea |
|---|---|
| **Disturbance** | No objects, only a medium. Each signal pushes on it, with strength as force. City, CB and shortwave push at different scales |
| **Rarity** | The picture knows what's normal. Routine fades into texture, and something new gets the whole room |
| **Accumulation** | Signals build a form all day that starts fresh at midnight. No two days match |
| **Relationships** | Signals that tend to speak close together drift toward each other |

The recommendation is **disturbance as the picture and rarity as the rule**. Its risk is becoming a lava lamp, which the two-day test exists to catch. It is a starting point, not a decision.

**Set aside, and why**

| Idea | Why not |
|---|---|
| Rotating between the three walls | The operator wants one integrated picture |
| One map of everything, on a logarithmic distance scale from home | It works geometrically, but it is still a map. Fixed stations stay in fixed places |
| The sky over Kansas City: city lights on the horizon, shortwave as stars | Same flaw: lights at fixed compass points are the map turned on its side |
| A pond, with signals as drops | No memory. A quiet hour is an empty pond |
| A loom: frequency across, time down | Accumulates well, but risks reading as a spectrum display |

Don't bring these back without an answer to the reason.

**Watch for false patterns.** The scanner's hopping has its own rhythm, and recorded durations for silent channels are cut to about one look. Lean on rarity and strength before length and timing.

## What lives where

| Machine | Job |
|---|---|
| Raspberry Pi 4, named `kiosk` | Dongles, engine, speaker, AirPlay, config, history, feeds, API, admin, the latch tracker |
| TV machine | A browser on the Pi's `/dashboard`. Wall recovery and timelapse |
| Airspy host | SpyServer for CB and shortwave |
| jeremyfuksa.com | Reads the API over the tailnet |

The move is tracked in #372 and comes first, with behaviour unchanged.

## Non-goals

- Streaming scanner audio to a browser. Remote listening was removed in PR #350 because it was never used.
- Decoding more kinds of voice.
- Splitting the backend into services, or the repo into several.
- Changing the three existing walls.
