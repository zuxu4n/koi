// Pond floor – swaying water plants, all GPU-instanced.
//
// Every plant part is one instance of a flat strip that the vertex shader bends along a circular
// arc (leaving the root at angle th0 from the vertical, curling over by kappa) and animates:
//   type 0  ribbon   – eel-grass blades, hair-grass tufts, lily stems (2 columns, opaque)
//   type 1  frond    – fern-like fronds; the leaflets are cut out per pixel (3 columns, V-folded)
//   type 2  pad      – a young lily leaf riding on the tip of its stem (the strip becomes a disc)
// Motion: a slow breathing of the curvature that neighbours share (so a whole bed leans together),
// a wave that travels up each blade, and pushes that spread out from splashes and touches.
// Cut-outs are alpha-to-coverage (alpha-test without MSAA), so everything writes depth and needs
// no sorting. Drawn into the underwater scene and into the sun's shadow mask.

import * as THREE from 'three';
import { GLSL, pondUniforms, shadowCasterParams } from '../core/shared.js';
import { PLANT } from './floor-layout.js';

const MAX_PUSH = 4;
const CAP = { ribbon: 900, tuft: 1400, leaf: 420 };

function stripGeometry(columns, segments) {
  const pos = [];
  const idx = [];
  for (let j = 0; j <= segments; j++) {
    for (let i = 0; i < columns; i++) pos.push(columns === 1 ? 0 : (i / (columns - 1)) * 2 - 1, j / segments, 0);
  }
  for (let j = 0; j < segments; j++) {
    for (let i = 0; i < columns - 1; i++) {
      const a = j * columns + i;
      const b = a + columns;
      idx.push(a, a + 1, b, a + 1, b + 1, b);
    }
  }
  const g = new THREE.InstancedBufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.instanceCount = 0;
  return g;
}

const plantVertex = /* glsl */ `
attribute vec4 iRoot;    // x, y, z, azimuth
attribute vec4 iShape;   // length, half width (pad: radius), th0, kappa
attribute vec4 iMisc;    // type, phase, hue, extra (ribbon: twist, frond: leaflet count, pad: tilt)
attribute float iTone;   // ribbon: 0 blade, 1 hair grass, 2 stem; pad: random phase
uniform vec4 uPush[${MAX_PUSH}];   // x, z, start time, strength
uniform vec3 uSway;      // breathing, flutter, speed

const vec3 UP = vec3(0.0, 1.0, 0.0);

// Centre line at t (0 root → 1 tip): position, tangent and the plant's horizontal axes.
void plantCurve(float t, out vec3 c, out vec3 T, out vec3 A, out vec3 B) {
  vec2 az = vec2(cos(iRoot.w), sin(iRoot.w));
  A = vec3(az.x, 0.0, az.y);
  B = vec3(-az.y, 0.0, az.x);
  float ph = iMisc.y;
  float time = uTime * uSway.z;
  float coh = iRoot.x * 0.33 + iRoot.z * 0.27;                    // neighbours lean together
  float breath = sin(time * 0.6 + coh + ph * 0.25) + 0.45 * sin(time * 0.37 - coh * 0.7 + ph);
  float fl = time * 1.25 - t * 2.7 + ph;
  float kap = iShape.w + uSway.x * breath * (0.5 + 0.5 * iShape.w);
  float th0 = iShape.z + uSway.x * 0.3 * breath;
  float th = th0 + kap * t;
  float run, rise;
  if (abs(kap) > 0.02) { run = (cos(th0) - cos(th)) / kap; rise = (sin(th) - sin(th0)) / kap; }
  else { run = sin(th0) * t; rise = cos(th0) * t; }
  float L = iShape.x;
  float sAmp = L * uSway.y;
  c = iRoot.xyz + L * (A * run + UP * rise) + B * (sAmp * t * t * sin(fl));
  vec3 dc = L * (A * sin(th) + UP * cos(th)) + B * (sAmp * (2.0 * t * sin(fl) - 2.7 * t * t * cos(fl)));

  // Pushes from splashes / touches: a ring that spreads out and rocks everything it passes.
  for (int i = 0; i < ${MAX_PUSH}; i++) {
    vec4 pu = uPush[i];
    float age = uTime - pu.z;
    if (pu.w > 0.0 && age > 0.0 && age < 5.0) {
      vec2 dv = iRoot.xz - pu.xy;
      float dist = length(dv) + 1e-3;
      float wave = age * 1.75 - dist;
      float env = pu.w * exp(-age * 0.9) * smoothstep(-0.9, 0.2, wave) * exp(-dist * 0.3);
      float amp = env * sin(wave * 3.4 - t * 1.6) * 0.17 * L * t * t;
      c.xz += (dv / dist) * amp;
    }
  }
  T = normalize(dc);
}

// World position + normal of this vertex; uvOut = (side -1..1, t 0..1).
void plantVertex(out vec3 P, out vec3 N, out vec2 uvOut) {
  float side = position.x, t = position.y;
  float type = iMisc.x;
  vec3 c, T, A, B;
  uvOut = vec2(side, t);
  plantCurve(type < 1.5 ? t : 1.0, c, T, A, B);   // a pad rides on the tip of its stem
  if (type < 1.5) {
    vec3 Bp = normalize(B - T * dot(B, T));
    vec3 Np = cross(Bp, T);
    float tw = 0.0;
    float w = iShape.y;
    if (type < 0.5) {
      tw = iMisc.w * t + 0.3 * t * sin(uTime * uSway.z * 0.9 + iMisc.y * 1.3 - t * 2.0);
      // blades end in a rounded point, hair grass in a sharp one, stems keep their width
      float tip = iTone < 0.5 ? sqrt(max(1.0 - pow(t, 5.0), 0.0)) : (iTone < 1.5 ? 1.0 - t * t : 1.0);
      w *= mix(0.6, 1.0, smoothstep(0.0, 0.25, t)) * tip;
    }
    vec3 W = Bp * cos(tw) + Np * sin(tw);
    vec3 Nn = cross(W, T);
    P = c + W * (side * w);
    if (type > 0.5) {
      // fronds are folded along the midrib (the upper side is a shallow V)
      float fold = 0.34;
      P -= Nn * ((1.0 - abs(side)) * w * fold);
      N = normalize(Nn - W * (side * fold));
    } else {
      N = Nn;
    }
  } else {
    // lily pad: a slightly cupped disc on the tip of the stem
    float time = uTime * uSway.z;
    float tilt = iMisc.w + 0.09 * sin(time * 0.8 + iMisc.y * 2.1);
    float roll = 0.12 * sin(iTone) + 0.07 * sin(time * 0.63 + iTone);
    vec3 U = normalize(A * cos(tilt) + UP * sin(tilt));
    vec3 V = normalize(B * cos(roll) + UP * sin(roll));
    vec3 Nl = normalize(cross(V, U));
    vec2 d = vec2(side, t * 2.0 - 1.0);
    float r2 = dot(d, d);
    float cup = 0.15;
    P = c + iShape.y * (U * d.y + V * d.x + Nl * (cup * r2 - 0.03));
    N = normalize(Nl - (U * d.y + V * d.x) * (2.0 * cup));
  }
}
`;

// Leaf silhouettes, evaluated per pixel: > 0 inside.
const plantShape = /* glsl */ `
float plantShape(float type, vec2 uv, float extra) {
  if (type < 0.5) return 1.0;
  if (type < 1.5) {
    float ax = abs(uv.x), t = uv.y;
    float tt = t - ax * 0.09;                                   // leaflets sweep toward the tip
    float lob = abs(sin(tt * 3.14159265 * extra));
    float env = smoothstep(0.05, 0.3, t) * pow(max(1.0 - pow(max(t, 0.0), 2.4), 0.0), 0.55);
    return 0.07 + 0.93 * env * pow(lob, 0.5) - ax;
  }
  vec2 d = vec2(uv.x, uv.y * 2.0 - 1.0);
  float disc = 1.0 - length(d);
  float notch = abs(d.x) + 0.21 * min(d.y, 0.0) + 4.0 * max(d.y, 0.0);   // wedge cut toward the stem side
  return min(disc, notch * 2.0);
}
`;

const mainVert = /* glsl */ `
${GLSL.pond}
${plantVertex}
varying vec3 vWorld;
varying vec3 vNormal;
varying vec2 vUv;
varying vec4 vLook;     // type, hue, tone, extra
void main() {
  vec3 P, N;
  plantVertex(P, N, vUv);
  vWorld = P;
  vNormal = N;
  vLook = vec4(iMisc.x, iMisc.z, iTone, iMisc.w);
  gl_Position = projectionMatrix * viewMatrix * vec4(P, 1.0);
}
`;

const mainFrag = /* glsl */ `
${GLSL.pond}
${plantShape}
uniform sampler2D tGrain;
uniform float uAlphaCut;
varying vec3 vWorld;
varying vec3 vNormal;
varying vec2 vUv;
varying vec4 vLook;

void main() {
  float type = vLook.x, hue = vLook.y, tone = vLook.z;
  float side = vUv.x, t = vUv.y;

  float s = plantShape(type, vUv, vLook.w);
  float fw = max(fwidth(s), 1e-4);
  vec4 g = texture2D(tGrain, vWorld.xz * 0.9 + vWorld.y * 0.7 + hue * 3.1);
  float alpha = type < 0.5 ? 1.0 : clamp(s / fw + 0.5, 0.0, 1.0);
  if (alpha < uAlphaCut) discard;

  vec3 albedo;
  float ao;
  if (type < 0.5) {
    // --- ribbon grass: deep green at the root, sunlit yellow-green toward the tip ---
    vec3 root = mix(vec3(0.05, 0.17, 0.045), vec3(0.04, 0.16, 0.08), hue);
    vec3 tipc = mix(vec3(0.3, 0.5, 0.1), vec3(0.17, 0.44, 0.17), hue);
    albedo = mix(root, tipc, smoothstep(0.0, 0.85, t));
    albedo *= 0.86 + 0.3 * (1.0 - smoothstep(0.0, 0.75, abs(side)));    // pale midrib
    if (tone > 1.5) albedo = mix(vec3(0.16, 0.2, 0.07), vec3(0.3, 0.2, 0.1), hue) * (0.8 + 0.4 * t);   // lily stem
    else if (tone > 0.5) albedo *= 1.12;                         // hair grass: a little fresher
    ao = mix(0.42, 1.0, smoothstep(0.0, 0.5, t));
  } else if (type < 1.5) {
    // --- frond ---
    vec3 root = mix(vec3(0.06, 0.22, 0.05), vec3(0.05, 0.2, 0.09), hue);
    vec3 tipc = mix(vec3(0.34, 0.55, 0.12), vec3(0.2, 0.5, 0.2), hue);
    float ax = abs(side);
    albedo = mix(root, tipc, smoothstep(0.0, 0.9, t) * 0.75 + 0.25 * ax);
    albedo = mix(albedo, albedo * 1.45 + 0.02, (1.0 - smoothstep(0.02, 0.1, ax)));     // midrib
    float lob = abs(sin((t - ax * 0.09) * 3.14159265 * vLook.w));
    albedo *= 0.8 + 0.26 * pow(lob, 0.7);                        // each leaflet: darker where it joins
    ao = mix(0.5, 1.0, smoothstep(0.0, 0.42, t));
  } else {
    // --- lily pad: fresh to olive green, some with a maroon blush toward the rim ---
    vec2 d = vec2(side, t * 2.0 - 1.0);
    float r = length(d);
    vec3 green = mix(vec3(0.12, 0.29, 0.06), vec3(0.2, 0.33, 0.07), fract(hue * 5.3));
    vec3 blush = vec3(0.26, 0.15, 0.09);
    albedo = mix(green, blush, smoothstep(0.55, 1.0, hue) * smoothstep(0.2, 1.0, r) * 0.7);
    float veins = abs(sin(atan(d.y, d.x) * 8.0 + 0.3 * sin(r * 5.0)));
    albedo *= 1.0 + 0.22 * (1.0 - smoothstep(0.0, 0.22, veins)) * smoothstep(0.08, 0.4, r);
    albedo *= mix(0.86, 1.08, smoothstep(0.1, 0.8, r));         // cupped: the hollow is a little darker
    albedo *= 1.0 - 0.34 * smoothstep(0.8, 1.0, r);              // darker rim
    albedo = mix(albedo, albedo * 1.4, (1.0 - smoothstep(0.0, 0.16, r)));   // pale hub
    ao = 1.0;
  }
  albedo *= 0.88 + 0.24 * g.g;

  vec3 N = normalize(vNormal);
  if (!gl_FrontFacing) N = -N;
  N = normalize(N + vec3(0.0, 0.7, 0.0));          // thin leaves: light wraps and shines through
  vec3 col = albedo * pondLight(vWorld, N) * ao;
  gl_FragColor = vec4(pondFog(col, -vWorld.y), alpha);
}
`;

const shadowVert = /* glsl */ `
${GLSL.pond}
${plantVertex}
varying float vHeight;
varying vec2 vUv;
varying vec2 vKind;
void main() {
  vec3 worldPos, N;
  plantVertex(worldPos, N, vUv);
  vKind = vec2(iMisc.x, iMisc.w);
  vHeight = pondHeightCode(worldPos.y);
  gl_Position = pondShadowClip(worldPos);
}
`;

const shadowFrag = /* glsl */ `
${plantShape}
varying float vHeight;
varying vec2 vUv;
varying vec2 vKind;
void main() {
  if (plantShape(vKind.x, vUv, vKind.y) < 0.0) discard;
  float alpha = vKind.x > 1.5 ? 0.8 : 0.55;        // foliage lets some light through
  gl_FragColor = vec4(alpha, alpha * vHeight, 0.0, 1.0);
}
`;

export function createPlants(ctx, grainTexture) {
  const push = [];
  for (let i = 0; i < MAX_PUSH; i++) push.push(new THREE.Vector4(0, 0, -100, 0));
  const shared = {
    uPush: { value: push },
    uSway: { value: new THREE.Vector3(0.085, 0.05, 1.0) },
  };

  const material = new THREE.ShaderMaterial({
    uniforms: pondUniforms({ ...shared, tGrain: { value: grainTexture }, uAlphaCut: { value: 0.5 } }),
    vertexShader: mainVert,
    fragmentShader: mainFrag,
    side: THREE.DoubleSide,
    alphaToCoverage: true,
  });
  const shadowMaterial = new THREE.ShaderMaterial({
    uniforms: pondUniforms(shared),
    vertexShader: shadowVert,
    fragmentShader: shadowFrag,
    ...shadowCasterParams(),
  });

  function batch(columns, segments, max, castShadow) {
    const geometry = stripGeometry(columns, segments);
    const attr = {
      iRoot: new THREE.InstancedBufferAttribute(new Float32Array(max * 4), 4),
      iShape: new THREE.InstancedBufferAttribute(new Float32Array(max * 4), 4),
      iMisc: new THREE.InstancedBufferAttribute(new Float32Array(max * 4), 4),
      iTone: new THREE.InstancedBufferAttribute(new Float32Array(max), 1),
    };
    for (const k in attr) geometry.setAttribute(k, attr[k]);
    const mesh = new THREE.Mesh(geometry, material);
    mesh.frustumCulled = false;
    mesh.renderOrder = -1; // opaque pass, before the floor
    ctx.scenes.underwater.add(mesh);
    let shadow = null;
    if (castShadow) {
      shadow = new THREE.Mesh(geometry, shadowMaterial);
      shadow.frustumCulled = false;
      ctx.scenes.shadow.add(shadow);
    }
    return { geometry, attr, mesh, shadow, max, n: 0, tris: geometry.index.count / 3 };
  }

  const batches = {
    ribbon: batch(2, 9, CAP.ribbon, true), // long blades and stems
    tuft: batch(2, 4, CAP.tuft, false), // short hair grass: too small to need a shadow
    leaf: batch(3, 8, CAP.leaf, true), // fronds and pads
  };

  const stats = { count: 0, triangles: 0 };

  function applyQuality() {
    // With MSAA the cut-outs are anti-aliased by alpha-to-coverage; without it, plain alpha test.
    material.uniforms.uAlphaCut.value = ctx.quality.msaa > 0 ? 0.06 : 0.5;
  }
  applyQuality();
  const offQuality = ctx.events.on('quality', applyQuality);

  // --- disturbances -----------------------------------------------------------------------
  let slot = 0;
  let lastTouch = -10;
  function addPush(x, z, strength) {
    push[slot].set(x, z, ctx.time, strength);
    slot = (slot + 1) % MAX_PUSH;
  }
  const offSplash = ctx.events.on('splash', (e) => {
    if (!e || (e.kind !== 'land' && e.kind !== 'exit')) return;
    addPush(e.x, e.z, Math.min(1.6, 0.5 + (e.power || 1) * 0.7));
  });
  const offTouch = ctx.events.on('touch', (e) => {
    if (!e) return;
    if (e.kind === 'hover') return;
    if (e.kind === 'drag' && ctx.time - lastTouch < 0.3) return;
    lastTouch = ctx.time;
    addPush(e.x, e.z, e.kind === 'down' ? 0.8 : 0.45);
  });

  return {
    stats,
    uniforms: shared,
    /** One mesh per program (for precompiling): the lit pass and the shadow pass. */
    probes: { underwater: batches.ribbon.mesh, shadow: batches.ribbon.shadow },
    applyQuality,
    set(plants) {
      for (const k in batches) batches[k].n = 0;
      for (const p of plants) {
        const b = p.type === PLANT.RIBBON ? (p.lo ? batches.tuft : batches.ribbon) : batches.leaf;
        const i = b.n;
        if (i >= b.max) continue;
        b.attr.iRoot.setXYZW(i, p.x, p.y, p.z, p.az);
        b.attr.iShape.setXYZW(i, p.len, p.hw, p.th0, p.kappa);
        b.attr.iMisc.setXYZW(i, p.type, p.phase, ((p.hue % 1) + 1) % 1, p.extra);
        b.attr.iTone.setX(i, p.tone);
        b.n = i + 1;
      }
      stats.count = 0;
      stats.triangles = 0;
      for (const k in batches) {
        const b = batches[k];
        b.geometry.instanceCount = b.n;
        b.mesh.visible = b.n > 0;
        if (b.shadow) b.shadow.visible = b.n > 0;
        for (const key in b.attr) b.attr[key].needsUpdate = true;
        stats.count += b.n;
        stats.triangles += b.n * b.tris;
      }
    },
    dispose() {
      offQuality();
      offSplash();
      offTouch();
      for (const k in batches) {
        const b = batches[k];
        ctx.scenes.underwater.remove(b.mesh);
        if (b.shadow) ctx.scenes.shadow.remove(b.shadow);
        b.geometry.dispose();
      }
      material.dispose();
      shadowMaterial.dispose();
    },
  };
}
