// Drifting flecks: sakura petals and tiny leaves. One instanced mesh; each fleck is a small polar
// fan shaped in the vertex shader (notched petal or pointed leaf, cupped like a little boat) plus
// a soft contact-shadow skirt, so it reads as something resting ON the water. Flecks ride the live
// surface (height, tilt, a little slide along the slope); petals can also be airborne, tumbling
// down from above (fC.w = height above the water).
//
// Instance layout
//   fA  x, z, rotation, length
//   fB  kind (0 petal · 1 leaf), seed, resting lift, tumble phase (rocks the fleck while it falls)
//   fC  colour rgb, height in the air (0 = floating)

import * as THREE from 'three';
import { GLSL, pondUniforms, shadowCasterParams } from '../core/shared.js';
import { FLORA_GLSL } from './flora-shared.js';

const SEG = 12;

function buildFleckGeometry() {
  const pos = [];
  const idx = [];
  // skirt quad first: it must be drawn under the body
  pos.push(-1, -1, 1, 1, -1, 1, 1, 1, 1, -1, 1, 1);
  idx.push(0, 2, 1, 0, 3, 2);
  const centre = pos.length / 3;
  pos.push(0, 0, 0);
  const ring = (rho) => {
    const base = pos.length / 3;
    for (let i = 0; i < SEG; i++) pos.push(rho, i / SEG, 0);
    return base;
  };
  const a = ring(0.62);
  const b = ring(1);
  for (let i = 0; i < SEG; i++) {
    const j = (i + 1) % SEG;
    idx.push(centre, a + j, a + i);
    idx.push(a + i, a + j, b + i, a + j, b + j, b + i);
  }
  const g = new THREE.InstancedBufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  return g;
}

const fleckVertexCommon = /* glsl */ `
attribute vec4 fA;
attribute vec4 fB;
attribute vec4 fC;

// Outline of a fleck (unit length along y), for angle phi round its centre.
vec2 fleckOutline(float phi, float kind) {
  float c = cos(phi), s = sin(phi);
  if (kind < 0.5) {
    // sakura petal: narrow claw, broad shoulders, the little notch at the tip
    float d = (phi - 1.5708) / 0.36;
    return vec2(0.39 * c * (0.74 + 0.26 * s), 0.5 * s - 0.11 * exp(-d * d));
  }
  // leaf: a pointed lens
  return vec2(0.23 * sign(c) * pow(abs(c), 1.3), 0.5 * s);
}

// World position of a body vertex (rho: 0 centre → 1 edge). l: local position in fleck lengths.
vec3 fleckWorld(float rho, float phi, out vec2 l, out vec3 n) {
  float kind = fB.x, size = fA.w, air = fC.w;
  l = fleckOutline(phi, kind) * rho;
  // cupped like a little boat (petal) or creased along the midrib (leaf)
  float h;
  vec2 dh;
  if (kind < 0.5) {
    h = 0.55 * (2.6 * l.x * l.x + l.y * l.y);
    dh = 0.55 * vec2(5.2 * l.x, 2.0 * l.y);
  } else {
    float ax = sqrt(l.x * l.x + 0.0009);
    h = 0.42 * ax + 0.34 * l.y * l.y;
    dh = vec2(0.42 * l.x / ax, 0.68 * l.y);
  }
  vec3 p = vec3(l.x, h, l.y);
  n = normalize(vec3(-dh.x, 1.0, -dh.y));
  // falling (only while airborne): it rocks from side to side like a falling leaf – a roll about
  // the long axis, a slower pitch about the short one – and settles flat as it nears the water
  float flying = smoothstep(0.0, 0.3, air);
  float roll = 1.2 * sin(fB.w) * flying;
  float pitch = 0.7 * sin(fB.w * 0.63 + fB.y * 6.0) * flying;
  float cr = cos(roll), sr = sin(roll);
  p = vec3(p.x * cr - p.y * sr, p.x * sr + p.y * cr, p.z);
  n = vec3(n.x * cr - n.y * sr, n.x * sr + n.y * cr, n.z);
  float cp = cos(pitch), sp = sin(pitch);
  p = vec3(p.x, p.y * cp - p.z * sp, p.y * sp + p.z * cp);
  n = vec3(n.x, n.y * cp - n.z * sp, n.y * sp + n.z * cp);
  // heading
  float ch = cos(fA.z), sh = sin(fA.z);
  p = vec3(ch * p.x - sh * p.z, p.y, sh * p.x + ch * p.z) * size;
  n = vec3(ch * n.x - sh * n.z, n.y, sh * n.x + ch * n.z);
  // float: ride the surface, tilt with it, slide a little along the slope
  vec4 s = pondSurface(fA.xy);
  float afloat = 1.0 - flying;
  vec2 c = fA.xy + s.yz * (FLORA_SLIDE * 1.2 * afloat);
  n = normalize(n + vec3(-s.y, 0.0, -s.z) * (1.5 * afloat));
  return vec3(c.x + p.x, s.x + fB.z + air + p.y + dot(s.yz, p.xz) * afloat, c.y + p.z);
}
`;

const fleckVert = /* glsl */ `
${GLSL.pond}
${FLORA_GLSL.float}
${fleckVertexCommon}
varying vec3 vWorld;
varying vec3 vNormal;
varying vec4 vL;       // local x, y (fleck lengths) · skirt flag · kind
varying vec4 vCol;     // rgb · seed
varying float vAir;
void main() {
  vec3 P;
  if (position.z > 0.5) {
    // contact-shadow skirt, flat on the water just under the fleck
    vec4 s = pondSurface(fA.xy);
    vec2 c = fA.xy + s.yz * (FLORA_SLIDE * 1.2);
    vec2 off = position.xy * fA.w * 0.82;
    P = vec3(c.x + off.x, s.x + fB.z - 0.004 + dot(s.yz, off), c.y + off.y);
    vL = vec4(position.xy, 1.0, fB.x);
    vNormal = vec3(0.0, 1.0, 0.0);
  } else {
    vec2 l; vec3 n;
    P = fleckWorld(position.x, position.y * TAU, l, n);
    vL = vec4(l, 0.0, fB.x);
    vNormal = n;
  }
  vWorld = P;
  vCol = vec4(fC.rgb, fB.y);
  vAir = fC.w;
  gl_Position = projectionMatrix * viewMatrix * vec4(P, 1.0);
}
`;

const fleckFrag = /* glsl */ `
${GLSL.pond}
${FLORA_GLSL.petalLight}
varying vec3 vWorld;
varying vec3 vNormal;
varying vec4 vL;
varying vec4 vCol;
varying float vAir;
void main() {
  if (vL.z > 0.5) {
    float r = length(vL.xy);
    float a = (1.0 - smoothstep(0.2, 1.0, r)) * 0.36 * (1.0 - smoothstep(0.0, 0.1, vAir));
    gl_FragColor = vec4(0.0, 0.03, 0.045, a);
    return;
  }
  vec3 V = normalize(cameraPosition - vWorld);
  vec3 N = normalize(vNormal);
  if (dot(N, V) < 0.0) N = -N;
  vec2 l = vL.xy;
  float t = l.y + 0.5;                                   // 0 claw / stalk → 1 tip
  vec3 albedo;
  vec3 glow;
  float gloss = 0.7;
  if (vL.w < 0.5) {
    // petal: blush deepening toward the claw, a faint vein, paler translucent margin
    albedo = vCol.rgb * mix(vec3(0.9, 0.6, 0.7), vec3(1.0), smoothstep(0.0, 0.6, t));
    albedo *= 1.0 - 0.12 * exp(-l.x * l.x * 300.0) * (1.0 - t * 0.7);
    albedo *= 0.94 + 0.06 * sin(l.x * 70.0 + vCol.a * 20.0);
    glow = vCol.rgb * vec3(1.0, 0.78, 0.84);
  } else {
    // leaf: pale midrib, herringbone side veins, darker margin
    float rib = exp(-l.x * l.x * 1100.0);
    float side = smoothstep(0.7, 0.95, 0.5 + 0.5 * sin((l.y - abs(l.x) * 1.7) * 44.0));
    albedo = vCol.rgb * (0.9 + 0.25 * t);
    albedo = mix(albedo, albedo * 1.45 + vec3(0.02, 0.03, 0.0), clamp(rib * 0.8 + side * 0.22, 0.0, 1.0));
    glow = vCol.rgb * vec3(0.95, 1.05, 0.35);
    gloss = 1.1;
  }
  gl_FragColor = vec4(floraPetalLight(albedo, glow, vWorld, N, V, 1.0, gloss), 1.0);
}
`;

const fleckShadowVert = /* glsl */ `
${GLSL.pond}
${FLORA_GLSL.float}
${fleckVertexCommon}
varying float vHeight;
varying float vAlpha;
void main() {
  if (position.z > 0.5) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    vHeight = 0.0;
    vAlpha = 0.0;
    return;
  }
  vec2 l; vec3 n;
  vec3 worldPos = fleckWorld(position.x, position.y * TAU, l, n);
  vAlpha = fB.x < 0.5 ? 0.5 : 0.78;      // petals let half the light through, leaves less
  vHeight = pondHeightCode(worldPos.y);
  gl_Position = pondShadowClip(worldPos);
}
`;

const fleckShadowFrag = /* glsl */ `
varying float vHeight;
varying float vAlpha;
void main() {
  gl_FragColor = vec4(vAlpha, vAlpha * vHeight, 0.0, 1.0);
}
`;

export function createFlecks(ctx, max) {
  const geometry = buildFleckGeometry();
  const attrs = {};
  for (const name of ['fA', 'fB', 'fC']) {
    const a = new THREE.InstancedBufferAttribute(new Float32Array(max * 4), 4);
    a.setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute(name, a);
    attrs[name] = a;
  }
  geometry.instanceCount = 0;

  const main = new THREE.Mesh(
    geometry,
    new THREE.ShaderMaterial({
      uniforms: pondUniforms(),
      vertexShader: fleckVert,
      fragmentShader: fleckFrag,
      side: THREE.DoubleSide,
      transparent: true,
      depthWrite: false,
    }),
  );
  main.renderOrder = 3; // over foam and ring decals, under koi fins and droplets
  const shadow = new THREE.Mesh(
    geometry,
    new THREE.ShaderMaterial({
      uniforms: pondUniforms(),
      vertexShader: fleckShadowVert,
      fragmentShader: fleckShadowFrag,
      ...shadowCasterParams(),
    }),
  );
  main.frustumCulled = shadow.frustumCulled = false;
  ctx.scenes.above.add(main);
  ctx.scenes.shadow.add(shadow);

  return {
    main,
    attrs,
    triangles: geometry.index.count / 3,
    setCount(n) {
      geometry.instanceCount = n;
      main.visible = shadow.visible = n > 0;
    },
    /** Upload the instance data (all three buffers change as flecks drift, rest and fall). */
    commit() {
      attrs.fA.needsUpdate = attrs.fB.needsUpdate = attrs.fC.needsUpdate = true;
    },
    dispose() {
      ctx.scenes.above.remove(main);
      ctx.scenes.shadow.remove(shadow);
      geometry.dispose();
      main.material.dispose();
      shadow.material.dispose();
    },
  };
}
