// GLSL for the post chain (see post.js for the pipeline, post-bloom.js for the blur pyramid).
// Every pass is a full-screen triangle with GLSL.fullscreenVert (vUv, 0..1).

// ---------------------------------------------------------------------------------------------
// Bloom pyramid
// ---------------------------------------------------------------------------------------------

// Scene (full res, linear HDR) → level 0 (half res): exposure, soft-knee threshold, 4×4 box.
// The threshold is applied per tap (each bilinear tap is already a 2×2 average), so a one-pixel
// sun glint keeps its energy instead of being averaged below the knee first.
export const prefilterFrag = /* glsl */ `
uniform sampler2D tScene;
uniform vec2 uTexel;        // 1 / scene size
uniform float uExposure;
uniform vec4 uKnee;         // x: threshold, y: threshold - knee, z: 2 knee, w: 0.25 / knee
uniform vec2 uLimit;        // x: brightest value one tap may contribute, y: whiteness of the brightness measure
varying vec2 vUv;

vec3 bright(vec2 uv) {
  vec3 c = texture2D(tScene, uv).rgb * uExposure;
  // A NaN / Inf texel must not poison the whole pyramid (comparisons with NaN are false).
  c = (c.r + c.g + c.b < 1.0e5) ? clamp(c, vec3(0.0), vec3(uLimit.x)) : vec3(0.0);
  // Brightness = luminance pulled toward the weakest channel. Under water red is the scarce
  // channel, so this singles out *white* light (glints, wet highlights, pale koi near the
  // surface, foam) and lets the saturated turquoise caustic net pass almost unbloomed: the glow
  // reads as sunlight instead of a teal veil over the whole pond.
  float br = mix(dot(c, vec3(0.2126, 0.7152, 0.0722)), min(c.r, min(c.g, c.b)), uLimit.y);
  float soft = clamp(br - uKnee.y, 0.0, uKnee.z);
  soft = soft * soft * uKnee.w;
  return c * (max(soft, br - uKnee.x) / max(br, 1.0e-4));
}

void main() {
  vec3 c = bright(vUv + uTexel * vec2(-1.0, -1.0))
         + bright(vUv + uTexel * vec2( 1.0, -1.0))
         + bright(vUv + uTexel * vec2(-1.0,  1.0))
         + bright(vUv + uTexel * vec2( 1.0,  1.0));
  gl_FragColor = vec4(c * 0.25, 1.0);
}
`;

// Dual-filter downsample (Bjørge, "Bandwidth-efficient rendering"): five bilinear taps = a 4×4
// tent. Stable under motion, no pulsing when a small highlight crosses texel boundaries.
export const downFrag = /* glsl */ `
uniform sampler2D tSrc;
uniform vec2 uTexel;        // 1 / source size
varying vec2 vUv;
void main() {
  vec3 c = texture2D(tSrc, vUv).rgb * 4.0;
  c += texture2D(tSrc, vUv + uTexel * vec2(-1.0, -1.0)).rgb;
  c += texture2D(tSrc, vUv + uTexel * vec2( 1.0, -1.0)).rgb;
  c += texture2D(tSrc, vUv + uTexel * vec2(-1.0,  1.0)).rgb;
  c += texture2D(tSrc, vUv + uTexel * vec2( 1.0,  1.0)).rgb;
  gl_FragColor = vec4(c * 0.125, 1.0);
}
`;

// Progressive upsample: out = this level × weight + smooth upsample of everything below it.
//   TENT9: 3×3 tent, the widest / smoothest (used on the small levels, where it costs nothing)
//   default: four bilinear taps = a quadratic B-spline, C1-smooth at less than half the price
export const upFrag = /* glsl */ `
uniform sampler2D tLow;     // accumulated coarser levels
uniform sampler2D tHigh;    // the downsample of this level
uniform vec2 uTexel;        // 1 / size of tLow
uniform vec2 uMix;          // x: weight of tHigh, y: weight of tLow
varying vec2 vUv;
void main() {
#ifdef TENT9
  vec4 d = uTexel.xyxy * vec4(1.0, 1.0, -1.0, 0.0);
  vec3 low = texture2D(tLow, vUv).rgb * 4.0;
  low += (texture2D(tLow, vUv - d.xw).rgb + texture2D(tLow, vUv + d.xw).rgb +
          texture2D(tLow, vUv - d.wy).rgb + texture2D(tLow, vUv + d.wy).rgb) * 2.0;
  low += texture2D(tLow, vUv - d.xy).rgb + texture2D(tLow, vUv + d.xy).rgb +
         texture2D(tLow, vUv - d.zy).rgb + texture2D(tLow, vUv + d.zy).rgb;
  low *= 0.0625;
#else
  vec4 d = uTexel.xyxy * vec4(0.5, 0.5, -0.5, 0.5);
  vec3 low = (texture2D(tLow, vUv - d.xy).rgb + texture2D(tLow, vUv + d.xy).rgb +
              texture2D(tLow, vUv - d.zw).rgb + texture2D(tLow, vUv + d.zw).rgb) * 0.25;
#endif
  gl_FragColor = vec4(texture2D(tHigh, vUv).rgb * uMix.x + low * uMix.y, 1.0);
}
`;

// ---------------------------------------------------------------------------------------------
// Tone mapping operators (all take exposed linear colour, return display-linear 0..1)
// ---------------------------------------------------------------------------------------------

const tmAces = /* glsl */ `
// ACES fit by Narkowicz, per channel. Punchy, but bright saturated colours bleach toward white.
vec3 tmAces(vec3 x) { return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0); }
`;

const tmAgx = /* glsl */ `
// AgX (Sobotka; minimal fit by B. Wrensch, constants as in three.js / Filament), punchy look.
vec3 tmAgxContrast(vec3 x) {
  vec3 x2 = x * x, x4 = x2 * x2;
  return 15.5 * x4 * x2 - 40.14 * x4 * x + 31.96 * x4 - 6.868 * x2 * x + 0.4298 * x2 + 0.1191 * x - 0.00232;
}
vec3 tmAgx(vec3 color) {
  const mat3 toRec2020 = mat3(vec3(0.6274, 0.0691, 0.0164), vec3(0.3293, 0.9195, 0.0880), vec3(0.0433, 0.0113, 0.8956));
  const mat3 fromRec2020 = mat3(vec3(1.6605, -0.1246, -0.0182), vec3(-0.5876, 1.1329, -0.1006), vec3(-0.0728, -0.0083, 1.1187));
  const mat3 inset = mat3(vec3(0.856627153315983, 0.137318972929847, 0.11189821299995),
                          vec3(0.0951212405381588, 0.761241990602591, 0.0767994186031903),
                          vec3(0.0482516061458583, 0.101439036467562, 0.811302368396859));
  const mat3 outset = mat3(vec3(1.1271005818144368, -0.1413297634984383, -0.14132976349843826),
                           vec3(-0.11060664309660323, 1.157823702216272, -0.11060664309660294),
                           vec3(-0.016493938717834573, -0.016493938717834257, 1.2519364065950405));
  const float minEv = -12.47393, maxEv = 4.026069;
  color = inset * (toRec2020 * color);
  color = clamp((log2(max(color, 1.0e-10)) - minEv) / (maxEv - minEv), 0.0, 1.0);
  color = tmAgxContrast(color);
  // punchy look: power 1.35, saturation 1.4
  color = pow(max(color, 0.0), vec3(1.35));
  float l = dot(color, vec3(0.2126, 0.7152, 0.0722));
  color = l + 1.4 * (color - l);
  color = outset * color;
  color = pow(max(color, 0.0), vec3(2.2));
  return clamp(fromRec2020 * color, 0.0, 1.0);
}
`;

const tmNeutral = /* glsl */ `
// Khronos PBR Neutral: colour-faithful up to 0.76, then compresses and desaturates the peak.
vec3 tmNeutral(vec3 color) {
  const float start = 0.8 - 0.04, desat = 0.15;
  float x = min(color.r, min(color.g, color.b));
  color -= x < 0.08 ? x - 6.25 * x * x : 0.04;
  float peak = max(color.r, max(color.g, color.b));
  if (peak < start) return color;
  float d = 1.0 - start;
  float newPeak = 1.0 - d * d / (peak + d - start);
  color *= newPeak / peak;
  float g = 1.0 - 1.0 / (desat * (peak - newPeak) + 1.0);
  return clamp(mix(color, vec3(newPeak), g), 0.0, 1.0);
}
`;

const tmKoi = /* glsl */ `
// The curve made for this pond. Three pieces, all rational (no pow):
//   toe       x (x + a) / (x + b)   deepens the darks (which is what makes the turquoise rich)
//                                   but keeps a finite slope at black, so shadows are never crushed
//   mid       linear                colours between the toe and the shoulder pass untouched:
//                                   no mid-tone lift, hence no washed-out orange or pale water
//   shoulder  W - d^2 / (x + d - s)  compact roll-off to white (C1 at the joint s)
// The shoulder acts on the brightest channel only and the other two follow in proportion, so hue
// and saturation survive the compression: a sunlit vermilion back stays vermilion instead of
// sliding to yellow the way per-channel curves make it. What cannot be shown any more, the
// overshoot beyond the shoulder, bleaches the colour toward white along its own hue line
// (over^2 / (over^2 + b^2)): barely at all for sunlit colours, almost completely for caustic
// filaments and glints, which therefore burn out to clean white instead of turning neon.
uniform vec4 uTm;           // x: gain, y: toe a, z: toe b, w: b^2 (b: overshoot at which half is bleached)
uniform vec4 uTm2;          // x: shoulder start s, y: d = W - s, z: W, w: unused
vec3 tmKoi(vec3 c) {
  c *= uTm.x;
  c = c * (c + uTm.y) / (c + uTm.z);
  float peak = max(c.r, max(c.g, c.b));
  float shown = min(peak, uTm2.z - uTm2.y * uTm2.y / (max(peak, uTm2.x) + uTm2.y - uTm2.x));
  float over = peak - shown;
  over *= over;
  vec3 kept = c * (shown / max(peak, 1.0e-6));
  return clamp(mix(kept, vec3(shown), over / (over + uTm.w)), 0.0, 1.0);
}
`;

export const TONEMAPS = ['aces', 'agx', 'neutral', 'koi'];

const fxaa = /* glsl */ `
// FXAA (the console variant by Lottes) folded into the final pass for the tiers without MSAA. It runs
// on the HDR scene through a reversible tone map, so even a glint next to deep water is blended
// in roughly display space; flat areas leave after five taps.
vec3 aaEncode(vec3 c) { c = clamp(c, 0.0, 1.0e4) * uExposure; return c / (1.0 + max(c.r, max(c.g, c.b))); }
vec3 aaDecode(vec3 c) { return c / max(1.0 - max(c.r, max(c.g, c.b)), 1.0e-3); }
float aaLuma(vec3 c) { return dot(c, vec3(0.299, 0.587, 0.114)); }
vec3 sceneColor(vec2 uv) {
  vec3 cM = aaEncode(textureLod(tScene, uv, 0.0).rgb);
  vec3 cNW = aaEncode(textureLod(tScene, uv + uTexel * vec2(-1.0, -1.0), 0.0).rgb);
  vec3 cNE = aaEncode(textureLod(tScene, uv + uTexel * vec2( 1.0, -1.0), 0.0).rgb);
  vec3 cSW = aaEncode(textureLod(tScene, uv + uTexel * vec2(-1.0,  1.0), 0.0).rgb);
  vec3 cSE = aaEncode(textureLod(tScene, uv + uTexel * vec2( 1.0,  1.0), 0.0).rgb);
  float lM = aaLuma(cM), lNW = aaLuma(cNW), lNE = aaLuma(cNE), lSW = aaLuma(cSW), lSE = aaLuma(cSE);
  float lMin = min(lM, min(min(lNW, lNE), min(lSW, lSE)));
  float lMax = max(lM, max(max(lNW, lNE), max(lSW, lSE)));
  if (lMax - lMin < max(0.02, lMax * 0.1)) return aaDecode(cM);
  vec2 dir = vec2(-((lNW + lNE) - (lSW + lSE)), (lNW + lSW) - (lNE + lSE));
  float dirReduce = max((lNW + lNE + lSW + lSE) * 0.03125, 0.0078125);
  dir = clamp(dir / (min(abs(dir.x), abs(dir.y)) + dirReduce), vec2(-8.0), vec2(8.0)) * uTexel;
  vec3 cA = 0.5 * (aaEncode(textureLod(tScene, uv + dir * (1.0 / 3.0 - 0.5), 0.0).rgb) +
                   aaEncode(textureLod(tScene, uv + dir * (2.0 / 3.0 - 0.5), 0.0).rgb));
  vec3 cB = cA * 0.5 + 0.25 * (aaEncode(textureLod(tScene, uv - dir * 0.5, 0.0).rgb) +
                               aaEncode(textureLod(tScene, uv + dir * 0.5, 0.0).rgb));
  float lB = aaLuma(cB);
  return aaDecode((lB < lMin || lB > lMax) ? cA : cB);
}
`;

const plainScene = /* glsl */ `
vec3 sceneColor(vec2 uv) { return clamp(textureLod(tScene, uv, 0.0).rgb, 0.0, 1.0e4) * uExposure; }
`;

// ---------------------------------------------------------------------------------------------
// Final pass: [FXAA] → + bloom → vignette → tone map → grade → [average] → sRGB → dither → the
//             pond's part of the canvas
//
// Defines:  BLOOM, FXAA, TONEMAP (index into TONEMAPS), VIEW (dev: 1 = bloom only, 2 = scene
//           without bloom / grade), SPLIT (dev: 2 x 2 contact sheet, the same picture through
//           ACES | AgX / Neutral | Koi), SHRINK (the pond has fewer pixels on the canvas than the
//           scene: each of them is the average of uShrink x uShrink finished ones)
// (The textures have no mip levels; they are read with textureLod because a loop of variable
// length is no place for the screen-space derivatives an ordinary lookup takes.)
// ---------------------------------------------------------------------------------------------
export const finalFrag = /* glsl */ `
uniform sampler2D tScene;
uniform sampler2D tBloom;
uniform sampler2D tNoise;
uniform vec2 uTexel;        // 1 / scene size
uniform ivec2 uNoiseShift;  // per-frame offset into the blue-noise tile
uniform float uExposure;
uniform float uBloom;
uniform vec3 uVignette;     // x: start, y: end (in r^2, corners = 1), z: unused
uniform vec3 uVignetteTint; // colour multiplier reached in the corners
uniform vec3 uShadowTint;   // added in the shadows (cool)
uniform vec3 uHighTint;     // multiplied into the highlights (warm)
uniform vec2 uColor;        // x: vibrance, y: saturation
uniform vec4 uFade;         // rgb: page colour (sRGB), a: 0..1 fade-in
uniform float uDither;      // dither amplitude in 8-bit steps (1 = +-1 LSB triangular)
uniform vec2 uPixel;        // 1 / size of the pond on the canvas
uniform int uShrink;        // samples averaged into each pixel of the canvas, each way
varying vec2 vUv;

#ifdef FXAA
${fxaa}
#else
${plainScene}
#endif

#if defined(SPLIT) || TONEMAP == 0
${tmAces}
#endif
#if defined(SPLIT) || TONEMAP == 1
${tmAgx}
#endif
#if defined(SPLIT) || TONEMAP == 2
${tmNeutral}
#endif
${tmKoi}

vec3 tonemap(vec3 c) {
#ifdef SPLIT
  // Contact sheet: ACES | AgX on top, Neutral | Koi below.
  vec2 cell = floor(vUv * 2.0);
  vec3 upper = mix(tmAces(c), tmAgx(c), cell.x);
  vec3 lower = mix(tmNeutral(c), tmKoi(c), cell.x);
  return mix(lower, upper, cell.y);
#elif TONEMAP == 0
  return tmAces(c);
#elif TONEMAP == 1
  return tmAgx(c);
#elif TONEMAP == 2
  return tmNeutral(c);
#else
  return tmKoi(c);
#endif
}

// Display-linear colour grade: vibrance (lifts muted colours more than vivid ones, so nothing
// already saturated is pushed over the edge), then split toning: a breath of teal in the
// shadows, a little warmth in the sunlit highlights.
vec3 grade(vec3 c) {
  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  float mx = max(c.r, max(c.g, c.b));
  float mn = min(c.r, min(c.g, c.b));
  float sat = (mx - mn) / max(mx, 1.0e-4);
  c = max(mix(vec3(l), c, uColor.y + uColor.x * (1.0 - sat)), 0.0);
  float sh = 1.0 - l;
  c += uShadowTint * (sh * sh * sh);
  c *= mix(vec3(1.0), uHighTint, smoothstep(0.35, 1.0, l));
  return clamp(c, 0.0, 1.0);
}

vec3 toSRGB(vec3 c) { return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c)); }

// The finished picture at uv, display-linear.
vec3 picture(vec2 uv) {
  vec3 col = sceneColor(uv);
#ifdef BLOOM
  vec3 glow = textureLod(tBloom, uv, 0.0).rgb * uBloom;
  #if VIEW == 1
  col = glow;
  #elif VIEW != 2
  col += glow;
  #endif
#endif

  // Vignette as an exposure fall-off (before the curve, so it never greys the highlights).
  vec2 q = uv * 2.0 - 1.0;
  col *= mix(vec3(1.0), uVignetteTint, smoothstep(uVignette.x, uVignette.y, dot(q, q) * 0.5));

  col = tonemap(col);
#if VIEW != 2
  col = grade(col);
#endif
  return col;
}

void main() {
#if defined(SPLIT)
  vec3 col = picture(fract(vUv * 2.0)); // the same picture four times, one tone-mapping operator each
#elif defined(SHRINK)
  // Shown smaller than it is drawn: scaling the finished picture down is averaging it, as light.
  vec3 col = vec3(0.0);
  float n = float(uShrink);
  for (int j = 0; j < uShrink; j++) {
    for (int i = 0; i < uShrink; i++) {
      col += picture(vUv + ((vec2(float(i), float(j)) + 0.5) / n - 0.5) * uPixel);
    }
  }
  col /= n * n;
#else
  vec3 col = picture(vUv);
#endif
  col = toSRGB(col);
  col = mix(uFade.rgb, col, uFade.a);

  // Triangular blue-noise dither, +-1 LSB (sigma ~ 0.4 LSB): removes banding from the smooth water
  // gradients without noise modulation.
  vec3 nz = texelFetch(tNoise, (ivec2(gl_FragCoord.xy) + uNoiseShift) & 63, 0).rgb * (255.0 / 256.0) + (0.5 / 256.0);
  nz = nz * 2.0 - 1.0;
  col += sign(nz) * (1.0 - sqrt(1.0 - abs(nz))) * (uDither / 255.0);

#ifdef SPLIT
  vec2 seam = abs(vUv - 0.5);
  if (min(seam.x, seam.y) < 0.0015) col = vec3(0.0);
#endif
  gl_FragColor = vec4(col, 1.0);
}
`;

// ---------------------------------------------------------------------------------------------
// Dev aid: a deliberately expensive pass (dependent texture reads all over the scene). See
// post.js `burn` – it stands in for a slow GPU when testing the adaptive quality manager.
// ---------------------------------------------------------------------------------------------
export const burnFrag = /* glsl */ `
uniform sampler2D tSrc;
varying vec2 vUv;
void main() {
  vec3 acc = vec3(0.0);
  vec2 p = vUv;
  for (int i = 0; i < 96; i++) {
    vec3 c = texture2D(tSrc, p).rgb;
    acc += c;
    p = fract(p + c.rg * 0.01 + vec2(0.0131, 0.0073));
  }
  gl_FragColor = vec4(acc / 96.0, 1.0);
}
`;
