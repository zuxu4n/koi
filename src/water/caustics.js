// Real caustics from the actual water surface.
//
// A dense grid of "light rays" covers the pond domain. Each vertex is moved to where its ray lands
// on the pond floor after being refracted by the local surface slope; the fragment shader then
// measures how much the grid was squeezed (area before / area after) – squeezed light is brighter.
// Additive blending makes folded sheets pile up into the bright caustic filaments.
//
// The map is stored in "light space" (see shared.js): receivers look it up with pondCaustics(P).

import * as THREE from 'three';
import { CONFIG } from '../core/config.js';
import { U, dummyCamera } from '../core/shared.js';

const vert = /* glsl */ `
uniform sampler2D tSurface;
uniform vec4 uDomain;
uniform float uShift;   // world displacement on the floor per unit of surface slope
uniform float uSoft;    // soft limit on steep slopes (0 = none)
uniform vec2 uTexel;    // uv step between neighbouring rays
varying vec2 vOld;
varying float vThin;    // how thin the light is spread here, from the curvature of the surface

// The focusing is exaggerated (uShift) so that gentle breeze wavelets draw a clear net of light.
// A splash is fifty times steeper; un-limited it would throw its rays right across the pond and
// leave a pitch-dark hole under every landing. Steep slopes are therefore compressed.
vec2 slopeAt(vec2 p) {
  vec2 g = textureLod(tSurface, p, 0.0).gb;
  return g / (1.0 + uSoft * length(g));
}

void main() {
  vec2 k = uShift * uDomain.zw;
  vec2 moved = uv + slopeAt(uv) * k;
  // Jacobian of ray -> landing point (central differences): its determinant is how much the
  // sheet of light is stretched (> 1) or squeezed (< 1) around this ray.
  vec2 dx = (slopeAt(uv + vec2(uTexel.x, 0.0)) - slopeAt(uv - vec2(uTexel.x, 0.0))) * (0.5 / uTexel.x);
  vec2 dy = (slopeAt(uv + vec2(0.0, uTexel.y)) - slopeAt(uv - vec2(0.0, uTexel.y))) * (0.5 / uTexel.y);
  float det = (1.0 + k.x * dx.x) * (1.0 + k.y * dy.y) - (k.x * dy.x) * (k.y * dx.y);
  vThin = 1.0 / max(det, 1.0);
  vOld = uv / uDomain.zw;
  gl_Position = vec4(moved * 2.0 - 1.0, 0.0, 1.0);
}
`;

const frag = /* glsl */ `
uniform float uInvTexelArea;
varying vec2 vOld;
varying float vThin;
void main() {
  vec2 a = dFdx(vOld), b = dFdy(vOld);
  float area = abs(a.x * b.y - a.y * b.x);
  float I = min(area * uInvTexelArea, 20.0);
  // The area measure is exact but constant across each triangle of the grid. Where light is
  // squeezed into filaments that is invisible; where it is spread thin (under a dent, which is a
  // diverging lens) every stretched facet would show as a spoke. There the smooth, curvature-based
  // measure takes over.
  I = mix(vThin, I, smoothstep(0.5, 0.95, I));
  gl_FragColor = vec4(I, I, I, 1.0);
}
`;

/**
 * The sheet of rays: one vertex per simulation texel carrying nothing but its uv (the vertex
 * shader takes everything else from the water surface), two triangles per cell. Written straight
 * into typed arrays – a general-purpose plane of this size takes ten times as long to build and
 * twice the memory, and this is rebuilt whenever the window changes size.
 */
function rayGrid(nx, nz) {
  const uv = new Float32Array(nx * nz * 2);
  const sx = 1 / Math.max(nx - 1, 1);
  const sz = 1 / Math.max(nz - 1, 1);
  let k = 0;
  for (let j = 0; j < nz; j++) {
    for (let i = 0; i < nx; i++) {
      uv[k++] = i * sx;
      uv[k++] = j * sz; // grows with world +z, like every other domain texture
    }
  }
  const cells = Math.max(nx - 1, 0) * Math.max(nz - 1, 0);
  const index = nx * nz > 65535 ? new Uint32Array(cells * 6) : new Uint16Array(cells * 6);
  k = 0;
  for (let j = 0; j < nz - 1; j++) {
    for (let i = 0; i < nx - 1; i++) {
      const a = i + nx * j;
      const b = a + nx;
      index[k++] = a;
      index[k++] = b;
      index[k++] = a + 1;
      index[k++] = b;
      index[k++] = b + 1;
      index[k++] = a + 1;
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  geometry.setIndex(new THREE.BufferAttribute(index, 1));
  geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), Infinity); // (it has no positions to measure)
  return geometry;
}

export class Caustics {
  constructor(ctx) {
    this.ctx = ctx;
    this.scene = new THREE.Scene();
    this.mesh = null;
    this.target = null;
    this.material = new THREE.ShaderMaterial({
      uniforms: {
        tSurface: U.tSurface,
        uDomain: U.uDomain,
        uShift: { value: 1 },
        uSoft: { value: 2.5 },
        uTexel: { value: new THREE.Vector2(1, 1) },
        uInvTexelArea: { value: 1 },
      },
      vertexShader: vert,
      fragmentShader: frag,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneFactor,
      depthTest: false,
      depthWrite: false,
      side: THREE.DoubleSide,
      transparent: true,
    });
    this.setStrength(CONFIG.water.causticStrength);
  }

  setStrength(strength) {
    const eta = 1 - 1 / CONFIG.water.ior;
    this.material.uniforms.uShift.value = CONFIG.water.causticDepth * eta * strength;
  }

  resize(view) {
    const scale = this.ctx.quality.causticScale ?? CONFIG.water.causticScale;
    const w = Math.round(view.simW * scale);
    const h = Math.round(view.simH * scale);
    this.material.uniforms.uInvTexelArea.value = (w * h) / (view.domain.w * view.domain.h);
    this.material.uniforms.uTexel.value.set(1 / Math.max(view.simW - 1, 1), 1 / Math.max(view.simH - 1, 1));
    // Multisampled where the scene is: the edges of folded light (the bright rim of every caustic
    // cell, the ring a landing throws) are triangle edges, and without it they stair-step.
    // Four samples or none - measured, two cost this pass as much as four and smooth less. On
    // the high tier a scene stepped down to 2× gets a plain map: the map is fine-grained enough
    // there, and the step ought to save something. The coarser map of the lighter tiers keeps
    // its four samples for as long as the scene has any, or the rim of every ring crawls along
    // in stair-steps on a phone. (pond.js probes a sample count on a half-float target.)
    const q = this.ctx.quality;
    const msaa = q.msaa || 0;
    let samples = msaa >= 4 || (msaa >= 2 && q.tier !== 'high') ? 4 : 0;
    if (samples > msaa && this.ctx.msaaSupported && !this.ctx.msaaSupported(samples)) samples = msaa;
    // The map and the sheet of rays are rebuilt separately, each only when it has to be: a change
    // of multisampling alone (a step of the adaptive quality) leaves the sheet as it is.
    if (!this.target || this.target.width !== w || this.target.height !== h || this.target.samples !== samples) {
      if (this.target) this.target.dispose();
      this.target = new THREE.WebGLRenderTarget(w, h, {
        type: THREE.HalfFloatType,
        format: THREE.RGBAFormat,
        minFilter: THREE.LinearMipmapLinearFilter,
        magFilter: THREE.LinearFilter,
        wrapS: THREE.ClampToEdgeWrapping,
        wrapT: THREE.ClampToEdgeWrapping,
        generateMipmaps: true,
        depthBuffer: false,
        stencilBuffer: false,
        samples,
      });
      U.tCaustics.value = this.target.texture;
    }
    const grid = `${view.simW}x${view.simH}`;
    if (this.grid !== grid || !this.mesh) {
      this.grid = grid;
      if (this.mesh) {
        this.scene.remove(this.mesh);
        this.mesh.geometry.dispose();
      }
      this.mesh = new THREE.Mesh(rayGrid(view.simW, view.simH), this.material);
      this.mesh.frustumCulled = false;
      this.scene.add(this.mesh);
    }
  }

  render() {
    if (!this.target) return;
    const renderer = this.ctx.renderer;
    renderer.setRenderTarget(this.target);
    renderer.setClearColor(0x000000, 1);
    renderer.clear(true, false, false);
    renderer.render(this.scene, dummyCamera);
  }

  dispose() {
    if (this.target) this.target.dispose();
    if (this.mesh) this.mesh.geometry.dispose();
    this.material.dispose();
  }
}
