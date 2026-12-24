# Showstopper

A Foundry VTT v14 module for combat animations, 2.5D token movement, smart animated doors, immersive lighting and vision, dynamic blood, global time dilation, custom cursors, player portraits, and roll statistics.

![Combat & Blood Demo](screenshots/combat-blood-demo.webp)

## What it does

### Combat Animations & Blood
Attacks get melee hit/miss/block animations, ranged recoil and projectiles, spell effects tinted by damage type, hitstop, crit bursts, letterbox bars, scene dimming, and optional camera panning. Damage, healing, and temporary HP pop up as arcing numbers colored by type.

When an attack narrowly misses, **Close-Dodge** triggers brief slow-motion evasion choreography.

![Close-Dodge Slow-Motion Demo](screenshots/close-dodge-demo.webp)

The blood system adds directional hit splatters, collateral splashes onto nearby tokens, death pools, footprints, creature-type blood colors, and bloodied token overlays (including motion tracking on animated video tokens). Stains dry over time or wash away in rain, and GMs get a canvas brush and eraser for manual trails.

![Dynamic Blood System Demo](screenshots/blood-demo.webp)

### Movement Animations & 2.5D Elevation

Tokens get grounded step bounce, jump arcs with dynamic ground shadows, crawling, swimming, climbing, burrowing effects, hovering flight animations, and landing impacts after a fall (each client can toggle animations individually).

![Token Movement Animations Demo](screenshots/movement-animations-demo.webp)

Elevated tokens scale with height, cast ground shadows, shift with 360° 2.5D parallax, optionally blur with depth of field, and can auto-zoom the camera out when selected.

![2.5D Elevation & Parallax Demo](screenshots/elevation-25d-demo.webp)

### Smart Doors, Lighting & Vision

![Smart Door Peeking & Real-Time Door Lighting](screenshots/doors-peek-demo.webp)

- **Door peeking & two-way doors**: smoothly crack animated doors open or shut with the mouse wheel over the door icon (hold `Alt` for fine steps), and swing doors open to either side (`Click` / `Shift+Click`). Door leaves dynamically block light, vision, sound, and movement in real time as they swing.
- **Immersive lighting & vision**: peripheral vision profiles tuned by creature type, outdoor light spill, and GM Token-Eye vision preview.

### Player Portraits & Request Queue

On-screen player avatars with voice activity glow, speaking animation, health overlays, mute/AFK badges, quick context actions, an optional ping/FPS readout, and a raised-hand player request queue with interactive chat cards (`Normal` and `Urgent`).

![Player Portrait Panel & Request Queue](screenshots/player-portraits.webp)

![Portrait Panel Settings](screenshots/player-portraits-settings.webp)

### Time Dilation, Cursors & Table Tools
- **Global time dilation (`showstopper.time`)**: real-time slow-mo, freeze, or speed-up across tokens, particles, blood, doors, and audio, with per-token time-stop immunity (`ignoreTokens`).
- **Custom cursors**: built-in cursor switcher with size scaling and per-state icon overrides for UI and canvas interactions.
- **Smooth camera, scroll & drag preview**: unified smooth camera pan and cursor-anchored zoom, smooth scrolling in Foundry windows, and grid-snapped actor drag previews (`Shift` to ignore the grid, `Alt` for a ghost preview).
- **Vignettes & inventory toasts**: screen-edge vignettes for low HP, conditions, and heal/damage flashes, plus item gain/loss toasts and rarity highlights on sheets and tooltips.

### Roll Statistics

![Game Statistics](screenshots/roll-stats.webp)

Tracks both session (with automatic 6-hour session rotation) and all-time stats: overview tables, per-character breakdowns for combat, survival, weapons, spells, and damage types, plus a searchable recent rolls feed with player filtering and chat export.

## Showstopper Plus

![Showstopper Plus Finisher Picker & Finisher](screenshots/plus-finisher-demo.webp)

[Showstopper Plus](https://www.patreon.com/c/SweetyHake) is an optional paid expansion pack built on top of the free Showstopper framework:

- **56 cinematic scenes**: 11 character introductions, 3 openings, 6 endings (including Roll Statistics awards), and **36 weapon and elemental finishers**.
- **Interactive finisher picker & auto-finishers**: on-screen finisher selector before lethal damage with live token previews, smart auto-finisher modes, and persistent battle damage.
- **Epic Rolls**: Baldur's Gate 3-inspired overlay for solo, group, and contested checks and saving throws.
- **Canvas physics & weather**: Dynamic Items on tokens with collisions, Tile Slicer and destructible combat props, interactive tiles, Snow weather with 3D drift sculpting, boss special effects, and additional cursor sets.

## Extensibility & API

If you want to hook into the module or register your own cut-ins (`introductions`, `openings`, `endings`, `finishers`), blood splatters, time dilation, cursors, cinematic bars, or vignettes, the public API is exposed on `globalThis.showstopper` and `game.modules.get('showstopper').api`.

Configuration details, macro examples, and SDK docs live on the [Showstopper Wiki](https://github.com/SweetyHake/Showstopper/wiki).

## Installation

Install from **Setup -> Add-on Modules -> Install Module** using the manifest URL:

```text
https://github.com/SweetyHake/Showstopper/releases/latest/download/module.json
```

Or grab `showstopper.zip` from the [latest release](https://github.com/SweetyHake/Showstopper/releases/latest) and extract it into `<FoundryData>/Data/modules/showstopper`.

## Compatibility

Requires **Foundry VTT v14** and **[lib-wrapper](https://github.com/ruipin/fvtt-lib-wrapper)** (`socketlib` is not required).

Combat animations, flight speed detection, and roll tracking integrate directly with **D&D 5e (`dnd5e`)** (inventory toasts also support **PF2e** and **SF2e**). Everything else (2.5D movement, smart doors, immersive lighting, custom cursors, portrait panel, smooth camera, vignettes, blood brush) works in any system. Optional integrations exist for **Automated Animations**, **Sequencer**, **JB2A**, **midi-qol**, and **3D Canvas**.

Available in English (`en`) and Russian (`ru`).

## License

Made by [SweetyHake](https://github.com/SweetyHake) · [Patreon](https://www.patreon.com/c/SweetyHake) · [Issues](https://github.com/SweetyHake/Showstopper/issues) · [Wiki](https://github.com/SweetyHake/Showstopper/wiki)

Proprietary personal-use license (All Rights Reserved). See [LICENSE](LICENSE).
