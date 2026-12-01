# Big Wave POV

**Play: https://neogio73.github.io/big-wave-pov/**

Surf the world's big waves from your own eyes. You sit in the lineup, watch the set come in over
your shoulder, paddle, feel the drop, and look down the line from the face of the wave or from
inside the barrel. It runs in a web browser (three.js), with keyboard, touch, or a PS5 controller
that rumbles with the ride.

It grew out of [Mavericks Big Wave](https://neogio73.github.io/CHM2210/mavericks/) (in the CHM2210
repository): the same reefs from real seabed surveys, the same waves from a wave model run on real
swells, and the same board physics, now seen through the surfer's eyes. The follow camera and all
the old views are still there.

## Spots

| Spot | Days | The wave |
|---|---|---|
| Mavericks, California | 11 December 2015, 21 January 2017, 25 October 2021, 5 January 2023 | A big right on a rocky reef, a long wall to a deep channel |
| Teahupo'o, Tahiti | 27 August 2011, "Code Red" | A heavy left over a shallow ledge, thicker than it is tall |

Choose the spot and the day in the panel at the top left.

## Controls

| | Keyboard | PS5 controller | Touch |
|---|---|---|---|
| Paddle | ↑ or W (or Space) | R2 (harder pull, harder stroke) or Cross | Paddle |
| Turn and carve | ← → or A D | Left stick | ◀ ▶ |
| Look round | Q and E, or drag on the picture | Right stick | Drag |
| Your eyes / follow camera | C | Triangle | Views menu |
| Back to the lineup | R | Circle | Back out |
| Replay the last ride | V | Square | Replay button |
| Field of view | [ and ] | L1 and R1 | Field of view button |
| Level horizon on or off | H | Touchpad press | Horizon button |
| Pause | | Options | Pause |
| Next set | | D-pad up | Next set |
| Assist on or off | | Create | Assist |

With the assist on and no steering, the board holds the middle of the face and runs along the wall.
¼ speed helps at first.

### The PS5 controller

- **Full rumble and R2 resistance (Chrome or Edge):** plug the controller in by USB (or pair it by
  Bluetooth), then click **Connect PS5 controller** at the bottom of the screen and choose it. The
  browser remembers it next time.
- **Any other browser:** press a button on the controller and the game reads it as an ordinary
  gamepad. Rumble there is coarse, or none, depending on the browser.

What you feel:

| Moment | Rumble |
|---|---|
| A swell or a wave lifting you | A slow heavy surge |
| Each paddle stroke | A light tap as the hand catches the water |
| Lying on the board (WebHID only) | R2 goes stiff, like pulling water |
| The takeoff | One hard hit as you pop up |
| Riding | A light chatter that grows with your speed; a heavier hum when the rail bites in a turn |
| The drop and the bottom turn | A big surge as the board falls and then loads up |
| In the barrel | A deep pulsing roar |
| The lip landing near you | A thump |
| Wiping out | A long tumble that dies away |
| Riding it out to the channel | Two quick taps |

**Rumble on/off** at the bottom of the screen turns it all off.

### Feeling sick?

The eyes camera is steadied on purpose: it looks where you are going and only rolls a little with
the board. If it still bothers you, press **H** for a level horizon, widen the **field of view**,
or switch to the **follow camera** (C or Triangle). The small shake at speed is off if your system
asks for reduced motion.

## The WebGPU test version

**Try it: https://neogio73.github.io/big-wave-pov/webgpu/**

The same game drawn with three.js r187's WebGPU renderer, to compare with the version above before
anything replaces it. It uses WebGPU where the browser has it (Chrome and Edge on recent Windows and
Mac; Safari 26) and WebGL 2 elsewhere. The water is rewritten in TSL, three.js's shading language
(`webgpu/water.js`); the physics, waves, surfer, sound and controller are the same files.

- **Graphics tier.** As in Daughter, it measures your computer for a couple of seconds once the
  scene is up and picks Ultra, High, Medium or Low, then steps down later if frames run slow. The
  menu at the top left overrides it; `?tier=high` in the address skips the measuring.
- **High and Ultra** add screen-space reflections: the wave's face, the lip, the cliffs and the
  rider are mirrored in the water where they are on screen, in place of the sky the water otherwise
  reflects. Bloom softens the sun's glint.
- **The sea's chop** is an FFT ocean (`webgpu/ocean-fft.js`, `webgpu/ocean-spectrum.js`): thousands of
  wind waves from a JONSWAP spectrum, summed each frame on the graphics card in three tiles from
  500 m down to 17 m, with whitecaps where the crests steepen and foam trails behind them. The
  swell the board rides is the same as before; the chop rides on it, and the board feels it too.
  The wind behind it is chosen, not measured: 6 m/s from the north-west at Mavericks, the trade
  wind from the east-south-east at Teahupo'o. `?wind=8,300` sets another (m/s, from degrees);
  `?fft=0` turns the FFT sea off. Under WebGL 2 the sea keeps the old ripples.
- **Water colour and glare.** In shallow water the seabed shows through, red light fading first
  (Beer-Lambert), so a pale reef bottom turns the water turquoise. Where the chop's ripples are
  too small for a pixel, the sky's reflection blurs and the sun's glint spreads into a wider,
  dimmer glitter path, by the roughness Cox and Munk measured at sea for that wind. The seabed's
  colour and how clear the water is are chosen per spot, not measured.
- **The lip** glows aqua where it is thin, with sky light as well as the sun behind it; the foam
  lace on the face is finer, and the falling lip's streaks no longer line up as bars.
- **Under water** (a wipeout holds you under): the surface is drawn from below, with Snell's
  window overhead (the whole sky squeezed into a circle, the rest of the surface a mirror), the
  water fading everything into its colour with distance, red first, a slight wobble, and the
  sun's caustics playing over the reef. The dark overlay of the original is lighter, so this shows
  through.
- `?webgl` forces the WebGL 2 path, for comparison.

## How it works

- `main.js`: the scene, the sets of waves, the surfer, the cameras (`updateEyesCam` is the POV),
  the controls, the replay.
- `breaker.js`: one breaking wave as a strip of cross-sections that pitch a lip and land.
- `rider.js`: the board's physics. `figure.js` and `surfer.js`: the surfer and his poses; in the
  eyes view the head is hidden and a copy of the body without it is drawn, so you see your own
  arms, legs and board.
- `haptics.js`: what the controller feels. `shared/dualsense.js`: the controller driver from
  [Non-Visual Chemistry](https://github.com/NeoGio73/nonvisual-chemistry) (MIT), WebHID with the
  Gamepad API as a fallback.
- `water.js`, `swell.js`, `reflect.js`, `sound.js`, `landmarks.js`: the water, the background
  swell, reflections, sound (all made in the browser), and Mavericks' rocks and Pillar Point.
- `data/`: each spot's seabed and land (`terrain.bin`, 32-bit floats, `terrain.json` describes the
  grid) and its days (`days/*.json`). A new spot is a new folder here (`?spot=name`).

## Sources

- **Mavericks:** NOAA's CUDEM 1/9 arc-second topobathy model (public domain); swell, tide and sun
  for each day from NOAA buoy 46012, NOAA's Pillar Point tide predictions and a wave model run on the
  seabed. Sail Rock is placed from the Coast Guard's rule for the contest (33 CFR 100.1106); the
  other rocks and Pillar Point Air Force Station were placed from public satellite pictures and
  shaped by hand.
- **Teahupo'o:** SHOM's coastal topo-bathymetric model of Tahiti (20 m, 2023) and its 100 m model
  (Licence Ouverte 2.0); the swell from IFREMER's WAVEWATCH III hindcast (there is no wave buoy
  near Tahiti); the reef's ledge as published (Shand 2024).
- Some things are chosen rather than measured: the peel speed, the length of the wall, the shape of
  the lip, the height of the rocks, and how the eyes camera steadies itself.

## License

The code is MIT licensed (`LICENSE`). The surfer and board in `models/` are bought 3D models,
packed for this game; they are **not** covered by the MIT license and may not be reused. The
seabed data keeps its own terms (NOAA: public domain; SHOM: Licence Ouverte 2.0).
