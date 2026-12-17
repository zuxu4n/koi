# Koi Pond

An interactive, chibi-style koi pond on a white page. Top-down view of clear turquoise water with
sunlight, real caustics on the pond floor, refraction, depth fog and a school of detailed 3D koi.
Ten are already swimming around on their own when the page opens, five more drop in from above,
splash and dive, and you can keep adding (up to 96). A ring that reaches the edge of the picture
leaves it, without bouncing back, and the page around the pond stays white.

Three.js r187 + WebGL 2, plain ES modules. No build step and no dependencies to install: Three.js
is vendored in `vendor/three/`.

## Run it

```
npm start
```

Then open <http://localhost:5173>. (`npm start` runs `node server.js`, a tiny zero-dependency static
server; ES modules cannot be loaded from `file://`, which is the only reason it exists.)

- `node server.js --port 8080` uses another port.
- `npm run start:lan` also serves the pond to phones and tablets on the same Wi-Fi.
- Any static host works too: upload the folder as it is.

## Play

| Do this | And this happens |
| --- | --- |
| Touch or click the water | A drop: a dent in the surface and rings that spread out |
| Drag across the water | A wake follows your finger; nearby koi move out of the way |
| Add a koi, under the pond (hold for a rain of koi), or `Space` | A koi drops in somewhere |
| Pause / Play, under the pond | The pond stops where it is, or carries on |
| `M` | Sound on / off (synthesised, off by default) |
| `F` | Fullscreen |
| `H` | Hide / show the controls |

Every finger is tracked on its own, so several people can stir the water at once. The letter keys
also work on keyboards without Latin letters (the key in the same place). On a phone or tablet,
"Add to Home Screen" gives the pond its own icon and opens it full-screen.

## What is going on in there

- **Water.** A GPU height-field ripple simulation (ping-pong float textures, fixed time step) plus a
  layer of always-present breeze wavelets. Everything that touches the water writes into it: drops,
  drags, splashes and the tails of koi swimming near the surface. The waves carry over when the
  window is resized or the quality changes.
- **Caustics.** Not a scrolling texture: a grid of light rays is refracted through the simulated
  surface and accumulated on the floor, so ripples you make focus and scatter the sunlight
  themselves. Fish, rocks and lily pads cast soft shadows through the same light.
- **Beyond the frame.** The simulated water does not end at the picture's edge. It runs on under
  the whole page (and is soaked up just past the edges of the window, so nothing comes back), and
  one transparent canvas covers it all: in the middle the pond, around it nothing but the waves. The
  page is lit like a white continuation of the pond's floor, so a line of light meets itself at
  the frame; each wave carries a film of the pond's turquoise, as deep as the wave is strong, and
  fades as it leaves the pond behind. Where there is no wave, nothing is drawn and the page stays
  plain white. Drawing the waves on the page is switched off (`beyond.on`): the water still runs on
  under it, so a ring leaves the picture without coming back, but nothing of it is seen there.
- **Depth.** The underwater world is rendered first, then seen through the surface with
  depth-aware screen-space refraction, wavelength-dependent absorption (red fades first, which is
  what makes water turquoise), scattering fog, sky reflection and sun glints.
- **Koi.** Sculpted meshes with two levels of detail, GPU-instanced so the whole school is a
  handful of draw calls. The body wave, tail and fins are animated together in the vertex shader
  from each fish's own swim phase, speed and turn rate. Scales, eyes and the sixteen variety
  patterns (Kohaku, Sanke, Showa, Tancho, Asagi, Ogon and friends) are procedural, and no two
  fish are alike.
- **Behaviour.** Each koi wanders on its own, changes speed and depth, steers smoothly away from
  the edges and from other fish, darts away from a poke and occasionally leaps.
- **Landings.** A koi falling into the pond squashes on impact, punches a depression into the
  surface, throws up a crown, droplets, foam and bubbles, sends rings outward and dives.
- **Performance.** Adaptive quality: the pond measures its own frame pacing and, when a device
  struggles, gives up the least visible things first (multisampling, then render scale, then
  simulation resolution and bloom), raising them again when there is headroom. The level a
  device settles on is remembered in `localStorage`, so the next visit starts smooth. A page the
  browser is only drawing now and then (a covered window, a background pane) is not mistaken for
  a slow device, and a computer without a usable graphics card starts on the lightest tier.

## Layout

```
index.html, css/style.css   page shell, loading veil, error screen, HUD styles
favicon.ico, icons/,        icons and home-screen metadata
manifest.webmanifest
server.js                   static dev server
vendor/three/               Three.js r187 (MIT)
src/main.js                 boot
src/core/                   frame loop and render pipeline (pond.js), shared uniforms and GLSL,
                            config, event bus, adaptive quality
src/water/                  ripple simulation, caustics, shadows, the water surface, wakes, the waves
                            beyond the frame
src/koi/                    behaviour (school.js, steer.js) and rendering (renderer.js, koi-*.js)
src/pond/                   floor, rocks, plants, lily pads, lotus, petals
src/fx/                     splash effects, bloom, tone mapping and colour grade
src/ui/                     input, HUD, sound
```

Tunables live in `src/core/config.js` - among them the size the pond is shown at (`view.scale`:
0.48114 is 48.114 % of the window's width and height, 1 fills the window), how much wider and taller
than that it is (`view.wide` and `view.tall`: 1.1 makes it a tenth wider or taller, with more water to
either side or above and below, and the koi as large as before) and how far above the middle of the
window it sits (`view.lift`, in pixels; 0 is right in the middle), whether the waves that leave
the pond are drawn on the page at all (`beyond.on`, off), how strong they look there (`beyond.film`)
and how far out they run before they fade (`beyond.reach`),
how many koi it starts with (`fish.start`), how many of those fall in from above (`fish.rainCount`)
and how unhurried that opening rain is (`fish.rainGap`, the average time between two landings).

## URL parameters

Handy for tinkering, e.g. `http://localhost:5173/?fish=48&intro=0`.

| Parameter | Meaning |
| --- | --- |
| `fish=N` | Starting population, 0 to 96 (default 15); the last five fall in, the others are there already |
| `seed=N` | Another pond: different layout, plants and koi |
| `intro=0` | Skip the opening: the loading screen clears as soon as the pond is ready, and all koi are in the water already |
| `quality=low\|medium\|high` | Fix the quality tier (default: chosen for the device) |
| `auto=0` | Switch adaptive quality off (and ignore the remembered level) |
| `hud=0` | No controls at all |
| `parallax=0` | Keep the camera still |
| `specimen=1`, `zoom=K` | Line the koi up for a close look |
| `debug=caustics\|shadow\|under\|depth\|ripple` | Look at one layer of the pipeline |

## Browser support

Current Chrome, Edge, Firefox and Safari (desktop and mobile) with WebGL 2 and float render
targets. If either is missing, the page says so instead of staying blank. If the browser takes the
graphics context away for a moment (a driver reset, a phone reclaiming memory), the pond says so
too and carries on where it was, with every koi, once the context is back.
