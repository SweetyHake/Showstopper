# Changelog

## 14.9.3
- Major performance optimizations across canvas, blood, snow, UI, cursors, portraits, smooth scroll, door lighting, token movement, and finisher audio (eliminate render-blocking Google Fonts, cut startup PSFX/JB2A preload storm, fix VRAM leaks and texture filtering in `bloodied` and `renderer`, throttle door perception refreshes, add sleep-on-idle/quadtree/LRU caches, compress media assets)
- Remove legacy `empyrea-api` coupling from finisher engine and door modules

## 14.9.2
- Remove soft photometric lighting overrides from Lighting & Vision settings and focus the panel on animated doors, vision profiles, and outdoor light spill
- Optimize and refine the dynamic blood system (`bloodied`, `brush`, `corpse`, `particles`, `rain-wash`, `renderer`, `stains`, `textures`, `video-motion`, `vitals`) and token movement animations
- Update custom cursors, damage numbers, door lighting, finisher corpse holes, and roll stat-tracker persistence

## 14.9.1
- Upgrade Door Peek mouse-wheel opening to an analytical critically damped 2nd-order spring and defer server commits while actively scrolling
- Fix Foundry v14 real-time animated door lighting by invalidating cached effect source polygons before perception refreshes
- Fix finisher canvas layer elevation sorting so tokens stay above 1-3 ft furniture tiles on Empyrea Maps scenes
- Fix token position snap-backs during finishers (`mesh-animator` scoped cancellation, `_refreshPosition` offset preservation, attack reset guard for active finisher tokens)
- Simplify settings: remove `timeDilationPercent`, `finisherHideUi`, and `statsSessionIdleHours` (fixed 6-hour automatic session rotation) and move Drag-to-Attack to SUtils

## 14.9.0
- Add custom interface cursor system (`scripts/cursors/`) with picker dialog, size control, and per-slot icon customization
- Add Noir introduction cut-in localization and assets support
- Harden socket authorization and apply audit fixes across attacks, token movement, blood, and finishers with expanded smoke tests

## 14.8.3
- Exclude non-merchant storage tokens (`gridventory` / `item-piles`) and visually invisible overlay tokens (`alpha <= 0.05`) from hover, flight, fall, swim, and stationary perspective animations
- Optimize canvas pan and hover ticker performance with a flat-scene fast path and off-screen culling for steady-state hovering tokens
- Filter `updateActor` updates in bloodied overlays, cache item rarity lookups and skip redundant DOM queries in inventory rarity highlighting, reduce per-frame allocations in smooth scroll, and replace `backdrop-filter` blur on portrait overlays with `contain: layout style`

## 14.8.2
- Optimize token movement FPS across drag-attack, immersive vision, door lighting, blood events/overlays, corpse holes, token movement animation, and Boundless UX character pins by removing per-frame allocations, throttling non-critical scans, and fixing deprecated `TokenDocument.document` accesses under MidiQOL

## 14.8.1
- Add Two-Way Doors (`two-way-doors`) supporting normal/reverse direction and Shift+click override, plus Door Peek mouse-wheel opening in both directions with center snap and instant-close bugfix when clicking a swinging opposite door
- Refine token movement animations, time dilation, cut-ins, damage numbers, and immersive vision modules

## 14.8.0

- Add Drag-to-Attack (`drag-attack`): dragging a token onto an enemy triggers an attack with equipped weapons or an unarmed strike, with wheel and `A`/`D` weapon cycling and a combat-only option
- Switch Time Dilation to a 1-100% slowdown percentage scale (`timeDilationPercent`) and add per-token time-stop immunity (`ignoreToken` / `setIgnoredTokens`)
- Upgrade Player Requests with interactive chat status cards, request cut-ins, and distinct GM sound cues for normal and urgent requests
- Add smart Auto-Finisher modes (`off`, `smart`, `always`) and background finisher asset pre-warming (`finisher-warmup`)
- Migrate all core canvas, lighting, camera, and token animation patches to centralized `libWrapper` hooks and declare `lib-wrapper` as a required dependency
- Refine 2.5D token movement transform guards, animated door lighting, door peek, blood system, smooth camera, and smooth UI scroll

## 14.7.0

- Add global real-time Time Dilation (`showstopper.time`) with slow-motion, freeze, speed-up, live video playback sync, Sequencer lifecycle scaling, and audio warp
- Add Close-Dodge slow-motion cinematic reactions on near-miss attacks (1-2 below AC without a shield) with optional Sequencer/JB2A VFX and Automated Animations sync
- Add Door Peek (`door-peek`) for smooth mouse-wheel door peeking with spring physics, creak audio, and live door lighting/vision updates
- Add persistent through-body Corpse Holes GLSL filter for `corpse` finisher aftermath
- Add 4x4 Pyramidal Lucas-Kanade video motion-warp tracker so blood overlays follow animated video tokens
- Add Player Requests (raised-hand queue with normal and urgent tiers) to the Player Portrait panel
- Expand Roll Statistics (v3) with ally synergy tracking, dice karma, drama/nemesis/vendetta analytics, personal records, and hottest combat round highlights
- Add unified PSFX audio resolution layer and align canvas animations with the Time Dilation contract
- Remove Soft Fog and Token Status Shaders from the module
- Refine combat animations, Automated Animations ranged sync, blood system, door lighting, immersive vision, 3D Canvas integration, and settings dialogs

## 14.6.0

- Add native 3D Canvas (`levels-3d-preview`) integration: 3D camera sweeps and shakes, 3D token animations and hit-flashes, 3D projected blood decals and ballistic spray particles, 3D floating damage numbers, and `libWrapper` registration for shared hooks (`createScrollingText`, `moveMany`, `_prepareKeyboardMovementUpdates`, `cycleTokens`)
- Add Immersive Lighting & Vision: soft light edges, photometric falloff curve, peripheral vision post-filter with creature vision profiles, outdoor light spill, Token-Eye preview, and unified Lighting & Fog configuration window
- Add Smooth UI Scroll for Foundry VTT interfaces with dedicated configuration dialog
- Add Boundless UX integration (character pins, cinematic camera flight, fog brush, and points of interest)
- Add Automated Animations ranged projectile sync for attack animations and collateral blood splashes on nearby tokens
- Redesign the Roll Statistics window in Showstopper's unified dark and light UI design system
- Refine blood system, door lighting, soft fog, token movement, damage numbers, and inventory notifications

## 14.5.0

- Add Soft Fog of War visibility filter with live preview and merged Fog & Lighting settings dialog
- Add Enhanced Animated Door Lighting that updates vision and lighting smoothly while doors animate and keeps open door leaves blocking light, sight, and movement
- Add gradual rain washout for ground blood stains and token bloodied overlays respecting roofs, overhead tiles, and shelter regions
- Add Wild Canvas water integration for washing blood off tokens and triggering jump splash effects
- Add 15 new procedural 60fps VP9-alpha combat VFX assets (firearms, parry, whirlwind, blood sprays, dust, beam)
- Add PF2e and SF2e support to Inventory+ notifications and rarity highlights (including unidentified item protection and `unique` rarity)
- Rewrite Smooth Camera on a unified controller supporting simultaneous pan and cursor-anchored zoom
- Bundle runtime scripts and styles into minified `dist/showstopper.{mjs,css}`
- Fix Foundry v14 lazy `ActorDelta` recursion and optimize elevation perspective and supporting-surface checks

## 14.4.3

- Add Automated Animations sync setting (`aaSync`) to align melee lunges, ranged shots, and target reactions with AA workflows
- Defer attack animations until damage roll when Automated Animations "Play on Damage" is enabled
- Avoid duplicate VFX, sound effects, screen shake, and token motion when handled by Automated Animations

## 14.4.2

- Add noticeable 360° 3D camera parallax for airborne tokens starting from low elevations
- Keep low-altitude tokens crisp (no Depth-of-Field blur up to 20 ft) and soften high-altitude blur

## 14.4.1

- Fix duplicate fall plunge animation when lowering elevation to 0
- Include CSS underscore partials (`styles/app/_variables.css`) in release archive

## 14.4.0

- Initial public release for Foundry VTT v14
- Dynamic blood splatters, arterial bursts, trails, bloodied token overlay, and canvas trail brush
- 2.5D token movement, jump arcs, aerial flight physics, and granular elevation perspective settings
- Combat choreography with melee lunges, ranged recoils, hitstop, and optional Sequencer/JB2A VFX
- Real-time GLSL token status shaders (`frozen`, `petrified`, `burning`, `corrupted`, `gilded`, `bloodrage`, `glitch`)
- Player portrait panel with voice indicators, live token drag preview, screen vignette, smooth camera, floating damage numbers, and inventory notifications
- Session and campaign roll statistics tracker
- Extensible cut-in and finisher developer SDK (`globalThis.showstopper`)
