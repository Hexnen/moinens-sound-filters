# Moinen's Sound Filters

[![Foundry VTT v14](https://img.shields.io/badge/Foundry_VTT-v14-f06a2f)](https://foundryvtt.com)
[![Latest release](https://img.shields.io/github/v/release/Hexnen/moinens-sound-filters?label=release)](https://github.com/Hexnen/moinens-sound-filters/releases/latest)

Live audio filters for Foundry's playlists: put the tavern music in the next room, send the dungeon ambience down a cave,
or play a message through a radio. The GM switches a filter on for one sound, a whole playlist or everything at once,
and every client hears it fade in over 3 seconds. Nothing is re-encoded; the filters run in each player's browser.

![The Filters flyout next to a playlist's context menu](docs/images/flyout.webp)
<sub>Right-click a playlist or a sound, hover **Filters**, tick what you want. The slider sets how strong the filters are.</sub>

## Features

| | |
|---|---|
| **Nine filters** | Cave, Cathedral, Other Room, Distant, Underwater, Radio, Old Record, Deafened, Slow Motion |
| **Three levels** | One sound, a whole playlist, or everything (the bar at the bottom of the Playlists tab) |
| **Intensity** | One slider per sound, playlist and the global bar, from 5 % to 100 % |
| **Smooth** | A filter fades in and out over 3 s; changing only the intensity glides in 0.6 s |
| **Stacking** | Several filters can be on together; they chain in a fixed order (medium, then space, then listener) |
| **Synced** | Stored in the world (flags and a world setting), so every player hears the same thing, also after a reload |
| **At a glance** | Small icons next to filtered playlists and sounds; inherited filters are shown ticked and greyed |

## The filters

| Filter | What it sounds like |
|---|---|
| **Cave** | Long dark reverb with slap-back echoes off far walls |
| **Cathedral** | Very long, airy reverb; the sound stays clear |
| **Other Room** | Through a wall: bass thump, highs gone, a little room ring |
| **Distant** | Far down the street: quiet, thin, mostly reflections |
| **Underwater** | Muffled, wobbling, dark and boomy |
| **Radio** | Mono, narrow mid band, overdriven speaker, hiss |
| **Old Record** | Gramophone: narrow band, slight wow, warm overdrive, crackle |
| **Deafened** | Muffled and quiet after a blast, with a high ringing in the ears |
| **Slow Motion** | Playback slows down and the world gets dreamy |

## Everything at once

![The global filter bar at the bottom of the Playlists tab, with badges on filtered playlists](docs/images/global-bar.webp)
<sub>The bar under the playlists switches a filter for every sound that plays. A filter that comes from the bar or from the playlist shows as inherited on the sound.</sub>

Use **Disable filters** (in the context menu, or the last button of the bar) to switch off every filter of that level.
Only GMs see the menu entries and the bar; players simply hear the result.

## Installation

In Foundry: **Add-on Modules → Install Module**, paste this manifest URL and click **Install**:

```
https://github.com/Hexnen/moinens-sound-filters/releases/latest/download/module.json
```

Then enable **Moinen's Sound Filters** in your world.

**Requirements**

- Foundry VTT **v14**.
- Nothing else. Works with any system and with every sound that Foundry's playlists play.

## Getting started

1. Open the **Playlists** tab and start a track.
2. Right-click its playlist (or the track itself) and hover **Filters**.
3. Tick **Other Room**. The music moves behind a wall over 3 seconds, for everyone.
4. Drag the slider to make it subtler, or switch the filter off again with one click.

## For module developers

`game.modules.get("moinens-sound-filters").api` exposes the filter list, `applyTo(playlistSound)`, the global state and
`attachGlobal(sound)`, which makes a stand-alone `Sound` (one not in a playlist) follow the global bar. Moinen's
SoundPad uses it for its one-shots and live mix. Interface languages: English and Polish.

## Credits

Made by Hexnen. The reverbs use impulse responses generated in code; no third-party audio or code is bundled.
Bugs and ideas: [issues](https://github.com/Hexnen/moinens-sound-filters/issues).
