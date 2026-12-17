// Global tunables. World units: 1 unit ≈ a third of a metre; the water surface is y = 0.

export const CONFIG = {
  seed: 88,

  view: {
    scale: 0.48114,    // size the pond is shown at: 1 fills the window, 0.5 is half its width and height…
    wide: 1.1,         // …but this many times as wide: 1.1 adds a tenth, more water to either side (koi unchanged)
    tall: 1.1,         // …and this many times as tall: 1.1 adds a tenth, more water above and below (koi unchanged)
    lift: 0,           // …and how far above the middle of the window it sits, in CSS pixels (0: in the middle)
    pxPerUnit: 95,     // CSS pixels per world unit along the short side of the screen (at scale 1)
    minShort: 7.5,     // …clamped so phones are not too zoomed out
    maxShort: 11.5,    // …and big monitors not too zoomed in
    margin: 3.0,       // water beyond the visible rectangle that light and shadow are worked out for (world units)
  },

  camera: {
    heightShort: 1.3,  // camera height ≥ heightShort × short side
    heightLong: 0.87,  // …and ≥ heightLong × the window's long side (keeps perspective gentle)
    parallax: 1.5,     // max sideways camera travel, world units
    airClearance: 9.0, // head-room above the water for airborne koi
  },

  pond: {
    depth: 2.8,        // nominal floor depth (the floor is at y ≈ -depth)
    swimTop: -0.34,    // shallowest cruising depth for a fish body centre
    swimBottom: -2.1,  // deepest cruising depth
  },

  sun: {
    dir: [-0.27, 1.0, -0.21],        // toward the sun (high, slightly to the upper-left of the screen)
    color: [2.5, 2.36, 2.08],        // linear RGB, includes intensity
    sky: [0.5, 0.72, 0.95],          // ambient sky light above water
    ambientWater: [0.2, 0.44, 0.47], // ambient light below water
  },

  water: {
    ior: 1.333,
    absorb: [0.26, 0.06, 0.05],        // per unit of path length (red dies first → turquoise)
    scatterColor: [0.03, 0.4, 0.44],
    scatter: 0.045,
    waveSpeed: 1.75,                   // ripple propagation speed, units / s
    damping: 0.9965,                   // per 1/120 s sub-step
    ambientAmp: 0.019,                 // height of the always-present breeze wavelets
    ambientFreq: [0.58, 1.22, 2.6],    // spatial frequency of the three wavelet octaves
    ambientWeight: [0.58, 0.42, 0.05], // …and their relative heights
    ambientGust: [0.8, 0.62, 0.16, 0.35], // patches of breeze over the two finer octaves: base, swing, frequency, floor
    refract: 0.25,                     // view refraction strength (1 - 1/ior ≈ 0.25 is physical)
    causticDepth: 2.8,                 // reference depth the caustic map is focused for
    causticStrength: 5.4,              // exaggeration of light focusing (1 = physical)
    causticScale: 1.5,                 // caustic map resolution relative to the simulation
  },

  // The waves that leave the frame and run on over the page (water/beyond.js).
  beyond: {
    on: false,         // draw them at all (false: a wave that reaches the edge of the pond leaves it and is gone)
    depth: 2.5,        // the page is lit like a floor this far below the water: what it is along the frame
    soak: 2.2,         // water past the edges of the window in which they are soaked up (world units)
    viscosity: 0.004,  // out there the finest ripples die first (world units² per second)
    film: 0.45,        // how much of the pond's turquoise a wave carries with it (0…1, less = paler waves)
    reach: 2.2,        // this far out a wave has lost two thirds of its strength (world units, less = it fades sooner)
  },

  fish: {
    start: 15,         // koi the pond starts with (?fish=N asks for another number)…
    rainCount: 5,      // …of these, so many fall in from above; the others are in the water already
    rainGap: 0.93,     // opening rain: seconds between two landings, on average (5 koi: about 5 s)…
    rainMax: 30,       // …and the longest the whole rain may take, however many koi there are
    hardMax: 96,       // instance buffer size; the UI can add koi up to this
  },
};

export const TIERS = {
  high: { maxPixelRatio: 2, maxPixels: 3.7e6, texel: 0.036, simMax: 896, causticScale: 1.5, shadowSize: 640, msaa: 4, bloom: true },
  medium: { maxPixelRatio: 2, maxPixels: 2.3e6, texel: 0.05, simMax: 640, causticScale: 1.25, shadowSize: 512, msaa: 2, bloom: true },
  low: { maxPixelRatio: 1.25, maxPixels: 1.25e6, texel: 0.07, simMax: 448, causticScale: 1.0, shadowSize: 384, msaa: 0, bloom: false },
};
