// Koi shaders: the animated vertex stage shared by every pass, and the skin / fin / shadow
// fragment stages.
//
// ANIMATION (all in the vertex shader, driven by the fish state)
//   The spine is described by its *heading angle* along the body, not by a sideways offset:
//       angle(s) = travelling swim wave (amplitude grows toward the tail, the head counter-yaws)
//                + steering curve (bend) + delayed follow-through of the tail (bendLag)
//   and its position is the integral of that heading (5-point Gauss–Legendre). Cross-sections ride
//   on the spine and rotate with it, so the body bends without shearing and never changes length,
//   and normals simply rotate with the section. Fins add their own motion on top: paired fins fold,
//   scull and curl about their hinge, ribbon fins and the tail carry travelling ripples whose
//   phase lags toward the soft edges – everything is locked to the same swim phase.

import { GLSL } from '../core/shared.js';
import { koiGeometryGLSL } from './koi-geometry.js';

const GEO = koiGeometryGLSL();

// ---------------------------------------------------------------------------------------------
// Vertex stage
// ---------------------------------------------------------------------------------------------
export const koiVertexChunk = /* glsl */ `
attribute vec4 aUV;
attribute vec4 aInfo;   // part, flex, side, rays
attribute vec3 aRoot;
attribute vec4 iPos;    // x, y, z, size
attribute vec4 iRot;    // yaw, pitch, roll, bend
attribute vec4 iAnim;   // swimPhase, tailAmp, bendLag, stretch
attribute vec4 iLook;   // slot, finSpread, wet, seed
attribute vec4 iGene;   // fin length, girth, tail splay (signed), phase offset

${GEO}

const float KOI_PIVOT = 0.36;   // the point of the spine that is glued to the fish's position / heading

vec3 koiRot(vec3 v, vec3 k, float a) {
  float c = cos(a), s = sin(a);
  return v * c + cross(k, v) * s + k * (dot(k, v) * (1.0 - c));
}

// Heading of the spine at arc length s behind the nose (0 nose … ~1.5 tail tip), radians about +Y.
float koiSpineAngle(float s, float ph) {
  float s2 = s * s;
  float env = 0.05 + 0.5 * s2 / (1.0 + 0.32 * s2);
  float fin = max(s - 0.86, 0.0);                                   // soft tail fin: shorter wave, more lag
  float a = iAnim.y * env * sin(ph - 4.3 * s - 2.0 * fin);
  float d = s - KOI_PIVOT;
  float t1 = d > 0.0 ? 1.0 - exp(-2.2 * d) : 1.6 * (max(s, 0.24) - KOI_PIVOT);   // the skull does not bend
  float t2 = max(s - 0.5, 0.0);
  a -= iRot.w * t1 + iAnim.z * 0.55 * t2 * t2;                      // +bend curls toward the fish's right (-X)
  return a * inversesqrt(1.0 + 0.3 * a * a);                        // soft limit, so nothing ever folds over
}

// Spine point (x, z in model space) and heading at s.
vec3 koiSpine(float s, float ph) {
  float h = s - KOI_PIVOT;
  vec2 acc = vec2(0.0);
  float a;
  a = koiSpineAngle(KOI_PIVOT + h * 0.0469101, ph); acc += 0.1184634 * vec2(sin(a), cos(a));
  a = koiSpineAngle(KOI_PIVOT + h * 0.2307653, ph); acc += 0.2393143 * vec2(sin(a), cos(a));
  a = koiSpineAngle(KOI_PIVOT + h * 0.5, ph);       acc += 0.2844444 * vec2(sin(a), cos(a));
  a = koiSpineAngle(KOI_PIVOT + h * 0.7692347, ph); acc += 0.2393143 * vec2(sin(a), cos(a));
  a = koiSpineAngle(KOI_PIVOT + h * 0.9530899, ph); acc += 0.1184634 * vec2(sin(a), cos(a));
  return vec3(acc.x * h, (0.5 - KOI_PIVOT) - acc.y * h, koiSpineAngle(s, ph));
}

// Animated world-space vertex. Returns the position; fills the normal and the tail-ward body axis.
vec3 koiVertex(out vec3 wNormal, out vec3 wAxis) {
  float part = aInfo.x;
  float flex = aInfo.y;
  float side = aInfo.z;
  float finLen = iGene.x;
  float girth = iGene.y;
  float phase = iAnim.x;
  float amp = iAnim.y;
  float ampC = min(amp, 1.5);
  float bend = iRot.w;
  float st = clamp(iAnim.w, 0.6, 1.5);
  float spread = iLook.y;

  vec3 p = position;
  vec3 n = normal;
  float s;            // where along the spine this vertex rides
  float lag = 0.0;    // extra wave delay of soft tissue
  vec3 off;           // offset from the spine: x left, y up, z forward

  if (part < 2.5) {
    // ---- skin, eyes, barbels ----
    if (part > 1.5) {
      float f2 = flex * flex;                                       // whiskers trail and sway
      p.x += f2 * (0.022 * amp * sin(phase - 1.0 - 2.0 * flex) + 0.03 * bend);
      p.y += f2 * 0.008 * sin(phase * 0.5 + side * 1.3 + flex * 2.0);
      p.z -= f2 * 0.012 * ampC;
    }
    s = 0.5 - p.z;
    off = vec3(p.xy * girth, 0.0);
    n = vec3(n.xy, n.z * girth);
  } else if (part < 4.5) {
    // ---- paired fins: fold, scull and curl about the hinge (worked out for the left fin, mirrored) ----
    bool pect = part < 3.5;
    vec3 mir = vec3(side, 1.0, 1.0);
    vec3 q = (p - aRoot) * mir;
    vec3 nn = n * mir;
    vec3 AX = pect ? KOI_PECT_N : KOI_PELV_N;                       // fan axis: normal of the fin blade
    vec3 HX = pect ? KOI_PECT_B : KOI_PELV_B;                       // hinge: the root chord
    float a = aUV.x, r = aUV.y;
    float sp = clamp(spread - side * bend * 0.45, 0.0, 1.0);        // the inside fin flares in a turn
    float fold = 1.0 - sp;
    float ph = phase * 0.5 + side * 1.5708 + iGene.w + (pect ? 0.0 : 2.1);
    float beat = 0.4 + 0.6 * sp;
    float ang = pect ? fold * (0.98 - 0.80 * a) + 0.17 * sin(ph) * beat
                     : fold * (0.50 - 0.42 * a) + 0.10 * sin(ph) * beat;
    q = koiRot(q, AX, ang);
    nn = koiRot(nn, AX, ang);
    float fa = pect ? 0.24 : 0.13;
    float arg = ph - 0.9 - 1.7 * r;
    float fl = fa * (0.55 * sin(ph - 0.9) + r * sin(arg)) + fold * (pect ? 0.30 : 0.14);
    float flN = fl + fa * r * (sin(arg) - 1.7 * r * cos(arg));      // the blade curls: tips lag the root
    q = koiRot(q, HX, fl);
    nn = koiRot(nn, HX, flN);
    float rarg = phase - 5.0 * a - 3.0 * r + side;
    float rA = (pect ? 0.013 : 0.007) * r * r;
    q += nn * (rA * sin(rarg));                                     // a ripple running out through the membrane
    nn = normalize(nn + HX * (rA * 20.0 * cos(rarg)));
    q *= finLen;
    s = 0.5 - aRoot.z;
    off = vec3(aRoot.x * girth + q.x * side, aRoot.y * girth + q.y, q.z);
    n = nn * mir;
  } else if (part < 6.5) {
    // ---- dorsal / anal ribbons: lean, and ripples that travel backward ----
    bool dorsal = part < 5.5;
    float hs = dorsal ? pow(finLen, 0.6) * mix(0.62, 1.0, spread) : pow(finLen, 0.8);
    vec3 d = (p - aRoot) * vec3(1.0, hs, hs);
    s = 0.5 - (aRoot.z + d.z);
    float fx = pow(flex, 1.4);
    float k = dorsal ? 9.0 : 11.0;
    float arg = phase - k * s + (dorsal ? 0.6 : 2.0);
    float A = (dorsal ? 0.017 : 0.012) * (0.35 + 0.65 * ampC);
    float lean = (dorsal ? 0.03 : -0.012) * sign(iGene.z) - 0.035 * bend * (dorsal ? 1.0 : -0.6);
    float sarg = uTime * 1.9 + s * 13.0 + iGene.w;
    float w0 = lean + A * sin(arg) + 0.006 * sin(sarg);
    off = vec3(d.x + fx * w0, aRoot.y * girth + d.y, 0.0);
    float dwdy = 1.4 * pow(max(flex, 1e-3), 0.4) * w0 / (0.08 * hs);
    float dwds = fx * (-k * A * cos(arg) + 0.078 * cos(sarg));
    n = normalize(vec3(1.0, dorsal ? -dwdy : dwdy, dwds));
    lag = 0.25 * fx;
  } else {
    // ---- tail fin: a long forked veil. The two lobes twist to opposite sides (so the tail opens
    //      like a fan when seen from above), trail behind the stalk and ripple toward their tips ----
    float a = aUV.x, r = aUV.y;
    vec2 d = (p.yz - vec2(0.0, KOI_TAIL_Z)) * finLen;
    float y0 = d.x;
    s = 0.5 - (KOI_TAIL_Z + d.y);
    float lobe = 1.0 - 2.0 * a;                                     // +1 upper edge … -1 lower edge
    float r2 = r * r;
    float sg = sign(iGene.z);
    float twMax = iGene.z * (1.3 - 0.22 * ampC);
    float ex = exp(-3.0 * r);
    float tw = twMax * (1.0 - ex);                                  // the veil falls flat quickly, then stays open
    float dtw = twMax * 3.0 * ex;
    lag = r * (0.45 + 0.85 * lobe * sg);                            // one lobe leads, the other follows
    float arg1 = phase - 4.0 * r - 1.6 * lobe;
    float arg2 = phase * 2.0 - 8.0 * r + 5.0 * a + iGene.w;
    float arg3 = uTime * 1.4 + 6.0 * a + iGene.w;
    float A1 = 0.032 * (0.3 + 0.7 * ampC);
    float A2 = 0.012;
    float env = r * sqrt(r);
    float wv = A1 * sin(arg1) + A2 * r * sin(arg2);
    float w = env * wv + 0.009 * r2 * sin(arg3);
    float dwdr = 1.5 * sqrt(r) * wv + env * (-4.0 * A1 * cos(arg1) + A2 * (sin(arg2) - 8.0 * r * cos(arg2))) + 0.018 * r * sin(arg3);
    float dwda = env * (3.2 * A1 * cos(arg1) + 5.0 * A2 * r * cos(arg2)) + 0.054 * r2 * cos(arg3);
    float L = KOI_CAUDAL_LEN * finLen * 0.8;
    float halfH = (0.05 + 0.27 * r) * finLen;
    vec3 nl = vec3(1.0, dwda / (2.0 * halfH), dwdr / L);            // normal of the rippled sheet x = w(y, z)
    float ct = cos(tw), sn = sin(tw);
    float x0 = p.x + w;
    off = vec3(x0 * ct - y0 * sn, y0 * ct + x0 * sn, 0.0);
    n = normalize(vec3(nl.x * ct - nl.y * sn, nl.x * sn + nl.y * ct, nl.z - y0 * dtw / L));
  }

  vec3 sp3 = koiSpine(s, phase - lag);
  float ca = cos(sp3.z), sa = sin(sp3.z);
  float inv = inversesqrt(st);                                      // squash & stretch keeps the volume
  vec3 local = vec3(sp3.x * st + ca * off.x * inv - sa * off.z * st,
                    off.y * inv,
                    sp3.y * st + sa * off.x * inv + ca * off.z * st);
  vec3 ns = vec3(n.xy / inv, n.z / st);
  vec3 nl2 = vec3(ca * ns.x - sa * ns.z, ns.y, sa * ns.x + ca * ns.z);

  float cy = cos(iRot.x), sy = sin(iRot.x);
  float cp = cos(iRot.y), sp = sin(iRot.y);
  float cr = cos(iRot.z), sr = sin(iRot.z);
  vec3 fwd = vec3(cy * cp, sp, sy * cp);
  vec3 right0 = vec3(-sy, 0.0, cy);
  vec3 up0 = cross(right0, fwd);
  vec3 right = right0 * cr - up0 * sr;                              // +roll dips the right side
  vec3 up = up0 * cr + right0 * sr;
  mat3 basis = mat3(-right, up, fwd);                               // model +X = left, +Y = up, +Z = forward
  wNormal = basis * normalize(nl2);
  wAxis = basis * vec3(sa, 0.0, -ca);
  return iPos.xyz + basis * (local * iPos.w);
}
`;

export const koiMainVert = /* glsl */ `
${GLSL.pond}
${koiVertexChunk}
varying vec3 vWorld;
varying vec3 vNormal;
varying vec3 vAxis;
varying vec3 vLocal;
varying vec4 vBody;
varying vec4 vPart;
varying vec4 vInst;
varying float vKeep;
varying float vFade;
void main() {
  vec3 wn, wa;
  vWorld = koiVertex(wn, wa);
  // Water swallows red first; koi pigment is exactly that red. Hand part of it back (the ratio of the
  // green and red transmittance of the water column), so the fish stay koi-coloured at depth while
  // the turquoise veil of pondFog still tells how deep they are.
  float deep = max(-vWorld.y, 0.0);
  vec3 trans = pondFog(vec3(1.0), deep) - pondFog(vec3(0.0), deep);
  vKeep = pow(trans.g / max(trans.r, 1e-3), 0.45);
  vNormal = wn;
  vAxis = aInfo.x > 0.5 && aInfo.x < 1.5 ? normal : wa;             // eyes carry their rest-space direction instead
  vLocal = position;
  vBody = aUV;
  vPart = aInfo;
  // iLook.z is the wetness (0..1) plus, in whole twos on top, how much of a koi that has only
  // just been dropped in is still to appear (in fifteenths).
  float unseen = floor(iLook.z * 0.5);
  vFade = 1.0 - unseen / 15.0;
  vInst = vec4(iLook.x, iLook.z - 2.0 * unseen, iLook.w, iPos.w);
  gl_Position = projectionMatrix * viewMatrix * vec4(vWorld, 1.0);
}
`;

// ---------------------------------------------------------------------------------------------
// Fragment helpers shared by skin and fins
// ---------------------------------------------------------------------------------------------
const fragCommon = /* glsl */ `
${GLSL.pond}
${GLSL.noise}
${GEO}
uniform highp sampler2DArray tPattern;   // one layer per koi: r = hi field, g = sumi field, b = tone, a = net mask
uniform highp sampler2D tGenes;          // one row per koi: palette + skin parameters
uniform vec2 uTileRes;
varying vec3 vWorld;
varying vec3 vNormal;
varying vec3 vAxis;
varying vec3 vLocal;
varying vec4 vBody;
varying vec4 vPart;
varying vec4 vInst;
varying float vKeep;
varying float vFade;

// A koi that has just been dropped in arrives through a fine, flickering screen-door over its first
// instants instead of popping up at full size right under the camera.
bool koiUnseen() {
  if (vFade > 0.999) return false;
  vec2 p = gl_FragCoord.xy + 5.588238 * floor(mod(uTime * 60.0, 64.0));
  return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))) > vFade * vFade;
}

vec4 koiGene(int i) { return texelFetch(tGenes, ivec2(i, int(vInst.x + 0.5)), 0); }

// Bicubic (B-spline) lookup into this koi's pattern tile: smooth iso-lines from a small texture.
vec4 koiPattern(vec2 uv) {
  float layer = vInst.x;
  vec2 st = uv * uTileRes - 0.5;
  vec2 i = floor(st), f = st - i;
  vec2 f2 = f * f, f3 = f2 * f;
  vec2 w0 = (1.0 - 3.0 * f + 3.0 * f2 - f3) / 6.0;
  vec2 w1 = (4.0 - 6.0 * f2 + 3.0 * f3) / 6.0;
  vec2 w2 = (1.0 + 3.0 * f + 3.0 * f2 - 3.0 * f3) / 6.0;
  vec2 w3 = f3 / 6.0;
  vec2 g0 = w0 + w1, g1 = w2 + w3;
  vec2 h0 = (i - 0.5 + w1 / g0) / uTileRes;
  vec2 h1 = (i + 1.5 + w3 / g1) / uTileRes;
  return g0.y * (g0.x * texture(tPattern, vec3(h0.x, h0.y, layer)) + g1.x * texture(tPattern, vec3(h1.x, h0.y, layer))) +
         g1.y * (g0.x * texture(tPattern, vec3(h0.x, h1.y, layer)) + g1.x * texture(tPattern, vec3(h1.x, h1.y, layer)));
}

// Base coat → hi (red / gold) → sumi (ink), from the pattern fields. e = edge softness.
vec3 koiCoat(vec4 F, float e, vec3 base, out float hi, out float sumi) {
  vec4 gHi = koiGene(1), gSumi = koiGene(2);
  float tone = F.b * 2.0 - 1.0;
  hi = smoothstep(0.5 - e, 0.5 + e, F.r) * gHi.a;
  sumi = smoothstep(0.5 - e, 0.5 + e, F.g) * gSumi.a;
  vec3 col = base * (1.0 + 0.05 * tone);
  col = mix(col, gHi.rgb * (1.0 + 0.14 * tone), hi);
  col = mix(col, gSumi.rgb * (1.0 + 0.3 * tone), sumi);
  return col;
}
`;

// ---------------------------------------------------------------------------------------------
// Skin (body, eyes, barbels)
// ---------------------------------------------------------------------------------------------
export const koiBodyFrag = /* glsl */ `
${fragCommon}

vec2 koiScaleCentre(float k, float y) {
  float o = 0.5 * mod(k, 2.0);
  return vec2(k * 0.5, floor(y - o + 0.5) + o);
}

// Imbricated (roof-tile) scales. p.x grows toward the tail, p.y runs around the body.
// Returns x: 0 at the scale's centre → 1 at its free edge, y: 0..1 shadow cast by the scale in front.
vec2 koiScale(vec2 p, out vec2 centre) {
  const float R = 0.575;
  float k0 = floor(p.x * 2.0);
  vec2 c1 = koiScaleCentre(k0 - 1.0, p.y);
  vec2 c2 = koiScaleCentre(k0, p.y);
  vec2 c3 = koiScaleCentre(k0 + 1.0, p.y);
  float d1 = length(p - c1), d2 = length(p - c2), d3 = length(p - c3);
  float d, edge;
  if (d1 < R) { centre = c1; d = d1; edge = 1.0; }
  else if (d2 < R) { centre = c2; d = d2; edge = d1 - R; }
  else { centre = c3; d = d3; edge = min(d1, d2) - R; }
  return vec2(d / R, 1.0 - smoothstep(0.0, 0.2, edge));
}

void main() {
#ifdef KOI_AIR
  if (vWorld.y < 0.0 || koiUnseen()) discard;
#else
  if (vWorld.y > 0.0) discard;
#endif
  float part = vPart.x;
  float side = vPart.z;
  float wet = vInst.y;
  vec3 N = normalize(vNormal);
  if (!gl_FrontFacing) N = -N;
  vec3 V = normalize(cameraPosition - vWorld);

  vec4 gBase = koiGene(0);
  vec4 gSkin = koiGene(5);          // ginrin, relief, blush, doitsu
  vec3 albedo;
  float gloss = 1.0;                // highlight strength
  float metal = gBase.a;
  float sparkle = 0.0;              // gin-rin glitter
  vec3 eyeGlint = vec3(0.0);

  if (part < 0.5) {
    // ------------------------------------------------------------------ skin
    float u = vBody.x, v = vBody.y, q = vBody.z;
    float th = (v - 0.5) * 6.2831853;
    float ath = abs(th);
    vec4 gNet = koiGene(4);
    vec4 gBelly = koiGene(7);

    // scales start behind the gill cover; they fade out when they get too small on screen
    vec2 lp = vec2(q, v) * KOI_SCALE_N;
    float fw = max(fwidth(lp.x), fwidth(lp.y));
    float lod = 1.0 - smoothstep(0.4, 1.0, fw);
    float ue = koiGillEdge(ath);
    vec2 centre;
    vec2 sc = koiScale(lp, centre);
    vec2 cuv = vec2(centre.x, mod(centre.y, KOI_SCALE_N.y)) / KOI_SCALE_N;
    // whole scales emerge from under the gill cover (decided per scale, so none is cut in half)
    float uc = mix(u, cuv.x / KOI_Q_HEAD, lod);
    float zone = smoothstep(ue + 0.004, ue + 0.02, uc);
    float rows = 1.0 - smoothstep(0.34, 0.44, ath);
    zone *= mix(1.0, rows, gSkin.w);                                 // doitsu: only the big dorsal rows
    float sv = zone * lod;

    // every scale takes its pigment from the pattern at its own centre → patch edges follow the scales
    vec2 tuv = mix(vec2(q, v), cuv, sv);
    vec4 F = koiPattern(tuv);
    float e = clamp(max(fwidth(F.r), fwidth(F.g)) * 0.75, 0.02, 0.2);
    float belly = smoothstep(1.7, 2.7, ath);
    vec3 base = mix(gBase.rgb, gBelly.rgb, belly);
    float hi, sumi;
    albedo = koiCoat(F, e, base, hi, sumi);

    // per-scale life: slight tone differences, a darker crescent at the free edge and the soft
    // shadow each scale drops on the one behind it. (Pale skin sits on the shoulder of the tone
    // curve, so it needs a firmer hand than the reds to show the same amount of modelling.)
    float sid = hash21(cuv * 91.7 + 3.1);
    albedo *= 1.0 + (sid - 0.5) * 0.12 * sv;
    float rim = smoothstep(0.7, 0.98, sc.x);
    // reticulation (fukurin): net > 0 tints the scale centres, net < 0 tints the rims
    float netM = F.a * sv * abs(gNet.a);
    float netShape = gNet.a > 0.0 ? 1.0 - smoothstep(0.35, 0.95, sc.x) : smoothstep(0.5, 0.97, sc.x);
    albedo = mix(albedo, gNet.rgb * (0.88 + 0.24 * sid), netM * netShape * (1.0 - 0.75 * sumi));
    float pale = smoothstep(0.15, 0.7, dot(albedo, vec3(0.3, 0.5, 0.2)));
    float dark = sv * (0.26 * rim + 0.22 * sc.y) * mix(1.0, 1.55, pale);
    albedo *= mix(vec3(1.0), vec3(0.93, 0.97, 1.0), dark * pale) * (1.0 - dark);
    albedo *= 1.0 + sv * 0.06 * (1.0 - smoothstep(0.0, 0.7, sc.x));  // a slightly brighter heart
    albedo += sumi * sv * rim * vec3(0.012, 0.016, 0.024);           // ink scales: a blue-steel edge

    // relief: each scale is a tiny shingle – it rises toward its free edge and rounds off at the rim
    vec3 Tu = normalize(vAxis - N * dot(N, vAxis));
    vec3 Tv = cross(Tu, N);
    vec2 qv = (lp - centre) / 0.575;
    vec2 grad = vec2(0.1, 0.0) - (qv / max(sc.x, 1e-3)) * smoothstep(0.55, 1.0, sc.x) * 0.34;
    N = normalize(N - (Tu * grad.x + Tv * grad.y) * (gSkin.y * sv));
    sparkle = gSkin.x * sv * step(0.45, sid);

    // ---- head and skin details (rest-space, so they stay put while the body swims) ----
    vec3 lp3 = vec3(abs(vLocal.x), vLocal.yz);
    float headSkin = 1.0 - zone;
    // gill cover: a soft crease with a hint of warm gill colour
    float gmask = smoothstep(0.5, 0.95, ath) * (1.0 - smoothstep(2.65, 3.05, ath));
    float cz = (u - ue - 0.004) / 0.0075;                        // signed: never pow() a negative base
    float crease = exp(-cz * cz) * gmask;
    albedo *= 1.0 - 0.42 * crease;
    albedo = mix(albedo, albedo * vec3(1.0, 0.62, 0.6), 0.5 * crease);
    // eye socket
    float de = length(lp3 - KOI_EYE_C);
    albedo *= 0.55 + 0.45 * smoothstep(KOI_EYE_R * 1.02, KOI_EYE_R * 1.5, de);
    // nostrils: two little pits on top of the snout
    float dn = length((lp3 - KOI_NOSTRIL) * vec3(1.0, 0.6, 1.3));
    albedo *= 1.0 - 0.75 * (1.0 - smoothstep(0.0045, 0.0085, dn));
    albedo *= 1.0 + 0.18 * (1.0 - smoothstep(0.0085, 0.013, dn)) * smoothstep(0.0045, 0.0085, dn);
    // mouth: a dark slit under the upper lip, lips slightly rosy
    float mouth = (1.0 - smoothstep(0.003, 0.0065, abs(vLocal.y - KOI_MOUTH_Y - 0.35 * lp3.x * lp3.x / 0.045))) * smoothstep(0.468, 0.482, vLocal.z) * (1.0 - smoothstep(0.036, 0.05, lp3.x));
    float lipZone = smoothstep(0.455, 0.492, vLocal.z);
    float lightSkin = clamp(dot(albedo, vec3(0.4, 0.45, 0.15)) * 1.6, 0.0, 1.0);
    albedo = mix(albedo, albedo * vec3(1.05, 0.72, 0.68), 0.55 * lipZone * lightSkin);
    albedo *= 1.0 - 0.8 * mouth;
    // cheek blush (only shows on pale skin)
    float dc = length((vec2(u, ath) - vec2(0.21, 1.55)) * vec2(1.0, 0.16));
    albedo = mix(albedo, albedo * vec3(1.08, 0.6, 0.55), gSkin.z * lightSkin * (1.0 - smoothstep(0.02, 0.085, dc)));
    // fins meet the body in a little hollow
    float dp = length(lp3 - KOI_PECT_ROOT);
    albedo *= 0.72 + 0.28 * smoothstep(0.012, 0.06, dp);
    // a whisper of translucency: the skull shows through pale skin on top of the head
    albedo = mix(albedo, albedo * vec3(1.03, 0.93, 0.9), 0.35 * headSkin * lightSkin * (1.0 - smoothstep(0.3, 1.2, ath)));
    // the back is a touch deeper in tone than the flanks
    albedo *= 1.0 - 0.07 * exp(-ath * ath * 5.0) * zone;
    gloss = mix(1.25, 1.0, zone);
  } else if (part < 1.5) {
    // ------------------------------------------------------------------ eye
    vec3 e3 = normalize(vAxis);
    vec3 ax = KOI_EYE_PUPIL * vec3(side, 1.0, 1.0);
    float ang = acos(clamp(dot(e3, ax), -1.0, 1.0));
    vec3 t1 = normalize(cross(ax, vec3(0.0, 0.0, 1.0)));
    vec3 t2 = cross(ax, t1);
    float turn = atan(dot(e3, t2), dot(e3, t1));
    float aa = max(fwidth(ang), 1e-4);
    float pupil = 1.0 - smoothstep(0.70 - aa, 0.70 + aa, ang);
    float iris = 1.0 - smoothstep(0.98 - aa, 0.98 + aa, ang);
    float lid = smoothstep(1.12 - aa, 1.2 + aa, ang);
    float fib = 0.5 + 0.5 * sin(turn * 26.0 + 2.5 * sin(turn * 9.0 + vInst.z * 40.0));
    float ringT = clamp((ang - 0.70) / 0.28, 0.0, 1.0);
    vec3 irisCol = mix(vec3(0.85, 0.36, 0.03), vec3(1.0, 0.62, 0.1), fib * 0.8);   // amber and gold
    irisCol *= mix(1.1, 0.42, ringT * ringT);                         // bright inner ring, dark limbus
    vec3 skin = gBase.rgb * 0.42;
    albedo = mix(vec3(0.012, 0.012, 0.018), irisCol, iris);
    albedo = mix(albedo, vec3(0.004, 0.004, 0.008), pupil);
    albedo = mix(albedo, skin, lid);
    metal = 0.0;
    gloss = mix(4.0, 1.0, lid);
    // the chibi sparkle: two crisp catch-lights that always sit toward the sun
    vec3 Ls = normalize(vec3(uSunDir.x * 1.6, 1.0, uSunDir.z * 1.6));
    float c1 = dot(N, normalize(Ls + V));
    float c2 = dot(N, normalize(vec3(-Ls.x * 1.3, 1.0, -Ls.z * 1.3) + V));
    float g1 = smoothstep(0.945, 0.965, c1);
    float g2 = smoothstep(0.989, 0.995, c2) * 0.5;
    eyeGlint = vec3(1.0, 0.98, 0.94) * (g1 + g2) * (1.0 - lid);
  } else {
    // ------------------------------------------------------------------ barbel
    float lightSkin = clamp(dot(gBase.rgb, vec3(0.4, 0.45, 0.15)) * 1.6, 0.0, 1.0);
    albedo = mix(gBase.rgb, gBase.rgb * vec3(1.05, 0.7, 0.64), 0.6 * lightSkin) * mix(0.8, 1.0, vBody.x);
    metal *= 0.3;
  }

  // ------------------------------------------------------------------ light
  float ndv = clamp(dot(N, V), 0.0, 1.0);
  float fres = pow(1.0 - ndv, 3.0);
#ifdef KOI_AIR
  vec3 Lgt = pondLightAir(vWorld, N);
  float sunK = pondShadow(vWorld);
  vec3 H = normalize(uSunDir + V);
  float ndh = max(dot(N, H), 0.0);
  albedo *= mix(1.0, 0.86, wet);                                     // wet skin: deeper colour…
  float form = smoothstep(-0.35, 0.8, N.y);
  vec3 col = albedo * Lgt * mix(vec3(0.6, 0.68, 0.72), vec3(1.0), form);
  float ink = 1.0 - smoothstep(0.03, 0.3, dot(albedo, vec3(0.3, 0.5, 0.2)));
  float coat = pow(ndh, 700.0) * 9.0 + pow(ndh, 180.0) * 0.5 + pow(ndh, 22.0) * 0.06 * ink;   // …under a clear coat of water
  col += uSunColor * sunK * gloss * coat * (0.3 + 0.7 * wet);
  col += albedo * uSunColor * sunK * metal * (pow(ndh, 24.0) * 0.5 + pow(ndh, 90.0) * 0.6);
  col += uSkyColor * fres * (0.3 + 0.5 * wet);
  if (sparkle > 0.0) {
    vec3 Ng = normalize(N + (hash33(vec3(floor(vBody.zy * KOI_SCALE_N * 2.0), 1.0)) - 0.5) * 0.7);
    col += uSunColor * sunK * sparkle * pow(max(dot(Ng, H), 0.0), 120.0) * 4.0;
  }
  col += uSunColor * eyeGlint * (2.2 * sunK + 0.5);
#else
  vec3 Lgt = pondLight(vWorld, N);
  // how much direct sun (shadow × caustics) arrives here – so highlights flicker with the caustics
  float wrap = clamp(dot(N, uSunDirW) * 0.62 + 0.38, 0.06, 1.0);
  float sunK = clamp((Lgt.g - uAmbientW.g * 0.8) / (uSunColor.g * 0.92 * wrap), 0.0, 3.0);
  vec3 H = normalize(uSunDirW + V);
  float ndh = max(dot(N, H), 0.0);
  // the fish's own bulk: flanks and belly fall away from the light and pick up the water's colour
  float form = smoothstep(-0.35, 0.8, N.y);
  vec3 col = albedo * Lgt * mix(vec3(0.5, 0.62, 0.66), vec3(1.0), form);
  // (sun, camera and the fish's back all line up in this top-down view, so the lobes are kept
  //  tight: a broad one would wash a pale back out. Ink is the exception – it wants to be lacquer.)
  float ink = 1.0 - smoothstep(0.03, 0.3, dot(albedo, vec3(0.3, 0.5, 0.2)));
  float sheen = pow(ndh, 480.0) * 1.6 + pow(ndh, 120.0) * 0.12 + pow(ndh, 22.0) * 0.07 * ink;
  col += uSunColor * sunK * gloss * sheen;
  col += albedo * uSunColor * sunK * metal * (pow(ndh, 20.0) * 0.4 + pow(ndh, 80.0) * 0.5);
  col += uAmbientW * fres * (0.55 + 0.6 * metal);                    // the water's glow wraps around the rim
  if (sparkle > 0.0) {
    vec3 Ng = normalize(N + (hash33(vec3(floor(vBody.zy * KOI_SCALE_N * 2.0), 1.0)) - 0.5) * 0.7);
    col += uSunColor * sunK * sparkle * pow(max(dot(Ng, H), 0.0), 90.0) * 2.4;
  }
  col += uSunColor * eyeGlint * (1.3 * min(sunK, 1.5) + 0.35);
  col.r *= vKeep;
  col = pondFog(col, -vWorld.y);
#endif
  gl_FragColor = vec4(col, 1.0);
}
`;

// ---------------------------------------------------------------------------------------------
// Fins
// ---------------------------------------------------------------------------------------------
export const koiFinFrag = /* glsl */ `
${fragCommon}
void main() {
#ifdef KOI_AIR
  if (vWorld.y < 0.0 || koiUnseen()) discard;
#else
  if (vWorld.y > 0.0) discard;
#endif
  float part = vPart.x;
  float rays = vPart.w;
  float a = vBody.x, r = vBody.y;
  float wet = vInst.y;
  vec4 gBase = koiGene(0);
  vec4 gFin = koiGene(3);
  vec4 gFin2 = koiGene(6);          // bleed, motoguro, stripes, tip tint

  // ---- shape: the membrane ends in shallow scallops between the ray tips and thins out to nothing ----
  float x = a * rays;
  float cell = abs(fract(x + 0.5) - 0.5);                           // 0 on a main ray … 0.5 mid-membrane
  float notch = 0.5 - 0.5 * cos(cell * 6.2831853);
  float aw = max(fwidth(r), 1e-4);
  float edgeR = 0.985 - 0.03 * notch - 0.035 * vnoise(vec2(x * 0.8, vInst.z * 50.0));
  float shape = 1.0 - smoothstep(edgeR - 0.05 - aw, edgeR + aw * 0.5, r);
  if (shape < 0.02) discard;

  // ---- rays: stout at the root, each one forking twice on its way to the edge ----
  float x2 = x * 2.0;
  float cell2 = abs(fract(x2 + 0.5) - 0.5);
  float split = smoothstep(0.38, 0.72, r);
  float dray = abs(cell2 - 0.23 * split);
  float xw = max(fwidth(x2), 1e-4);
  float rw = mix(0.12, 0.06, r);
  float melt = smoothstep(0.45, 1.3, xw);                            // too fine to resolve: melt into the membrane
  float ray = mix(1.0 - smoothstep(rw, rw + max(xw, 0.08), dray), 0.38, melt);
  float lead = 1.0 - smoothstep(0.012, 0.045, a);                   // the first ray is a proper spine
  if (part > 6.5) lead = max(lead, 1.0 - smoothstep(0.012, 0.045, 1.0 - a));
  ray = max(ray, lead);

  // ---- colour: the body's own pattern bleeds in from the root, the membrane clears toward the edge ----
  vec4 F = texture(tPattern, vec3(vBody.zw, vInst.x));
  float hi, sumi;
  vec3 rootCol = koiCoat(F, 0.06, gBase.rgb, hi, sumi);
  float reach = gFin2.x;                                            // how far the body colour runs into the fin
  if (part < 4.5) reach *= 0.55;                                    // paired fins stay mostly clear
  float bn = 0.25 * (vnoise(vec2(x * 1.7, r * 5.0)) - 0.5);
  float bleed = 1.0 - smoothstep(0.08 + 0.25 * reach, 0.22 + 0.85 * reach, r + bn);
  if (part > 4.5 && part < 5.5) bleed = 1.0 - 0.3 * smoothstep(0.5, 1.0, r);   // the dorsal wears the colour of the back
  vec3 tint = gFin.rgb;
  vec3 col = mix(tint, rootCol, bleed);
  // motoguro: an ink blot at the base of the pectorals (Showa, Utsuri)
  vec4 gSumi = koiGene(2);
  float blot = gFin2.y * (1.0 - smoothstep(0.22, 0.62, r + 0.2 * (vnoise(vec2(x * 2.3, 7.0 + vInst.z * 30.0)) - 0.5))) * (part < 3.5 ? 1.0 : 0.55);
  // ink stripes along some rays (Sanke)
  float rid = floor(x + 0.5);
  float stripe = gFin2.z * step(0.62, hash21(vec2(rid, vInst.z * 77.0 + part))) * (1.0 - smoothstep(0.2, 0.34, cell)) * smoothstep(0.02, 0.2, r) * (1.0 - smoothstep(0.55, 0.9, r));
  float ink = max(blot, stripe);
  col = mix(col, gSumi.rgb, ink);
  // pale fins blush a little where the blood runs, near the root
  float pale = clamp(dot(col, vec3(0.4, 0.45, 0.15)) * 1.5, 0.0, 1.0);
  col = mix(col, col * vec3(1.03, 0.86, 0.8), 0.6 * pale * (1.0 - smoothstep(0.0, 0.45, r)));
  col *= mix(0.84, 1.12, ray);                                       // rays are denser and lighter than the membrane

  // ---- light: a thin wet membrane, glowing where the sun shines through ----
  vec3 V = normalize(cameraPosition - vWorld);
  vec3 N = normalize(vNormal);
  if (dot(N, V) < 0.0) N = -N;
  float thin = mix(0.35, 1.0, smoothstep(0.1, 0.9, r)) * (1.0 - 0.5 * ray);
#ifdef KOI_AIR
  vec3 Lgt = pondLightAir(vWorld, N) + uSunColor * 0.35 * thin * max(dot(-N, uSunDir), 0.0);
  float sunK = pondShadow(vWorld);
  vec3 H = normalize(uSunDir + V);
  float ndh = max(dot(N, H), 0.0);
  vec3 lit = col * Lgt;
  lit += uSunColor * sunK * (pow(ndh, 400.0) * 3.0 + pow(ndh, 120.0) * 0.15) * (0.3 + 0.7 * wet) * (0.4 + 0.6 * ray);
  lit += uSkyColor * pow(1.0 - clamp(dot(N, V), 0.0, 1.0), 3.0) * 0.3;
#else
  vec3 Lgt = pondLight(vWorld, N);
  float wrap = clamp(dot(N, uSunDirW) * 0.62 + 0.38, 0.06, 1.0);
  float sunK = clamp((Lgt.g - uAmbientW.g * 0.8) / (uSunColor.g * 0.92 * wrap), 0.0, 3.0);
  Lgt += uSunColor * sunK * 0.3 * thin * (1.0 - wrap);                // back-lit glow through the membrane
  vec3 H = normalize(uSunDirW + V);
  float ndh = max(dot(N, H), 0.0);
  vec3 lit = col * Lgt;
  lit += uSunColor * sunK * (pow(ndh, 300.0) * 0.6 + pow(ndh, 80.0) * 0.05) * (0.35 + 0.65 * ray) * (0.5 + gBase.a);
  lit += uAmbientW * pow(1.0 - clamp(dot(N, V), 0.0, 1.0), 3.0) * 0.3;
  lit.r *= vKeep;
  lit = pondFog(lit, -vWorld.y);
#endif

  // ---- translucency: fleshy at the root, a whisper at the edge; rays stay more solid ----
  float thinF = smoothstep(0.05, 0.92, r);
  float alpha = mix(mix(0.92, 0.36, thinF), mix(0.98, 0.72, thinF), ray) * gFin.a;
  alpha = clamp(alpha + ink * 0.3, 0.0, 1.0) * shape;
  if (alpha < 0.03) discard;
  gl_FragColor = vec4(lit, alpha);
}
`;

// ---------------------------------------------------------------------------------------------
// Shadow caster
// ---------------------------------------------------------------------------------------------
export const koiShadowVert = /* glsl */ `
${GLSL.pond}
${koiVertexChunk}
varying float vHeight;
varying float vAlpha;
void main() {
  vec3 wn, wa;
  vec3 worldPos = koiVertex(wn, wa);
  vAlpha = aInfo.x > 2.5 ? 0.5 * (1.0 - smoothstep(0.55, 1.0, aUV.y)) + 0.08 : 1.0;
  vAlpha *= 1.0 - floor(iLook.z * 0.5) / 15.0;   // a koi still appearing (see the main shader) casts a fainter shadow
  vHeight = pondHeightCode(worldPos.y);
  gl_Position = pondShadowClip(worldPos);
}
`;

export const koiShadowFrag = /* glsl */ `
varying float vHeight;
varying float vAlpha;
void main() {
  gl_FragColor = vec4(vAlpha, vAlpha * vHeight, 0.0, 1.0);
}
`;
