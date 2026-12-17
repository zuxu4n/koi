// The waves beyond the frame.
//
// The pond is a picture with an edge, but its water has none: the simulation (ripples.js) runs on
// under the page to past the edges of the window, and a ring that reaches the frame simply travels
// on. This module draws what is out there. Only the waves: where the water lies still the canvas
// stays clear and the page is the page.
//
// What makes a ripple visible in the pond is above all its light on the floor: the surface is a
// moving lens that gathers the sun into bright lines and leaves soft shade beside them
// (caustics.js). So the page is treated as the same floor going on, in white: at the depth the
// floor has along the frame, under the same sun, seen by the same camera. A line of light that
// runs into the frame on one side comes out on the other, at the same spot and at the same moment.
//
// Nothing can be brighter than a white page, though. So a wave carries some of the pond's water
// out with it: a film of turquoise, the deeper the stronger the wave, and the light the wave
// gathers is where that film stays clear.
//
//   simulation ──► shape     slope and curvature of the ripples alone (no breeze), one texel per cell
//              ──► strength  how much there is of them, one texel per block of cells
//              ──► waves     the same in the round: how strong and how short the waves around a spot are
//              ──► page      the film, laid over the page around the pond's part of the canvas, in
//                            tiles: where there is no wave nothing is drawn at all
//
// Contract: new Beyond(ctx) → { resize(view), render(), dispose() }. With a pond that fills the
// window (CONFIG.view.scale 1) there is nothing beyond the frame, and with CONFIG.beyond.on false
// nothing is drawn there: either way it does nothing, and the page around the pond stays white.

import * as THREE from 'three';
import { CONFIG } from '../core/config.js';
import { GLSL, FullscreenPass, dummyCamera, U } from '../core/shared.js';

const BLOCK = 0.144; // the strength of the waves is measured in blocks of this size (world units)
const TILES = [48, 32]; // the canvas is laid with this many tiles, across and down

/**
 * The stretch of water that can throw its light on the page: the page spans `open` (world units,
 * at the height of the surface), the light falls on a floor below that.
 */
export function watersAbove(open, camH) {
  const k = CONFIG.beyond.depth / camH;
  const s = U.uSunSlopeW.value;
  const lean = CONFIG.camera.parallax * k + 0.2; // (the camera travels a little, and steep waves throw their light aside)
  const x0 = open.x0 * (1 + k) + s.x * CONFIG.beyond.depth - lean;
  const z0 = open.z0 * (1 + k) + s.y * CONFIG.beyond.depth - lean;
  return { x0, z0, w: open.w * (1 + k) + 2 * lean, h: open.h * (1 + k) + 2 * lean };
}

const shapeFrag = /* glsl */ `
uniform sampler2D tSim;
uniform ivec2 uLast;     // last cell of the grid
uniform vec2 uInvCell;   // 1 / size of a cell, world units
uniform float uBack;     // share of a simulation step to go back in time
// Height of the water. The simulation runs in fixed steps, the screen at a pace of its own: taken as
// they come, the steps would make a thin line on a white page hop. So it is drawn between two steps.
float at(ivec2 p) {
  vec2 s = texelFetch(tSim, clamp(p, ivec2(0), uLast), 0).rg;   // height, its change in the last step
  return s.r - s.g * uBack;
}
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  float c = at(p);
  float l = at(p - ivec2(1, 0)), r = at(p + ivec2(1, 0));
  float u = at(p - ivec2(0, 1)), d = at(p + ivec2(0, 1));
  float curve = (l + r - 2.0 * c) * uInvCell.x * uInvCell.x + (u + d - 2.0 * c) * uInvCell.y * uInvCell.y;
  gl_FragColor = vec4((r - l) * 0.5 * uInvCell.x, (d - u) * 0.5 * uInvCell.y, curve, 1.0);
}
`;

// Mean squares over a block of cells: the curvature, the slope, the change of the curvature.
const strengthFrag = /* glsl */ `
uniform sampler2D tShape;
uniform ivec2 uLast;
uniform vec2 uInvCell;
uniform int uBlock;      // cells along a block
uniform float uThrow;    // world units a ray is thrown aside per unit of slope
vec3 at(ivec2 p) { return texelFetch(tShape, min(p, uLast), 0).xyz * uThrow; }
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy) * uBlock;
  vec3 sum = vec3(0.0);
  for (int j = 0; j < uBlock; j++) {
    for (int i = 0; i < uBlock; i++) {
      ivec2 c = min(p + ivec2(i, j), uLast);
      vec3 s = at(c);
      vec2 change = (vec2(at(c + ivec2(1, 0)).z, at(c + ivec2(0, 1)).z) - s.z) * uInvCell;   // per world unit
      sum += min(vec3(s.z * s.z, dot(s.xy, s.xy), dot(change, change)), 60000.0);
    }
  }
  gl_FragColor = vec4(sum / float(uBlock * uBlock), 1.0);
}
`;

// How strong and how short are the waves around here? The answer has to be the same on a crest, on
// a flank and in a trough, or it would draw the wave a second time. So it is put together from
// slope and curvature: where one of them goes through zero, the other does not.
const wavesFrag = /* glsl */ `
uniform sampler2D tStrength;
uniform vec2 uBlocks;    // size of the grid in blocks
varying vec2 vUv;
${GLSL.bicubic}
void main() {
  vec2 size = vec2(textureSize(tStrength, 0));
  vec3 e = textureBicubic(tStrength, vUv * uBlocks / size, size).rgb;
  float both = sqrt(e.y * e.z);                         // slope² × wave number²
  float strength = sqrt(2.0 * mix(e.x, both, 0.25));    // 1: the light of a crest just meets in a line
  float k = sqrt(both / max(e.y, 1e-9));                // wave number, 2 pi / length
  gl_FragColor = vec4(strength, min(k, 60.0), 0.0, 1.0);
}
`;

// It is the pond that people are to look at. So a wave gets fainter the further out it runs, and
// soon it is gone. (Only in the picture. If the water itself calmed down out there, a faint echo
// of every wave would come back into the pond.)
const fadeGLSL = /* glsl */ `
uniform vec4 uFrame;     // the pond on the canvas: left, bottom, right, top, as shares of it
uniform vec2 uReach;     // size of the canvas, measured by how far the waves reach
// How much is left of a wave on this part of the canvas (at the place that is nearest to the pond)?
float fade(vec2 from, vec2 to) {
  float d = length(max(max(uFrame.xy - to, from - uFrame.zw), 0.0) * uReach);
  return exp(-d * d);
}
`;

// The tiles. One that has no wave in it is not drawn, so however large the screen is, calm water
// costs nothing; nor is one that lies in the pond. (Those on its rim are: the picture of the pond
// covers them afterwards.)  position.xy: column and row; corner: which corner of the tile, 0 or 1.
const pageVert = /* glsl */ `
uniform sampler2D tWaves;
uniform vec4 uLook;      // canvas (0…1 from its top left) → grid (0…1): offset, scale
uniform vec3 uTile;      // the level of tWaves on which a texel is as large as a tile, the size of such a texel
attribute vec2 corner;
varying vec2 vSpot;
varying vec2 vGrid;
${fadeGLSL}
vec2 toGrid(vec2 s) { return uLook.xy + vec2(s.x, 1.0 - s.y) * uLook.zw; }
void main() {
  const vec2 tiles = vec2(${TILES[0]}.0, ${TILES[1]}.0);
  vec2 from = position.xy / tiles, to = (position.xy + 1.0) / tiles;
  float most = 0.0;
  if (any(lessThan(from, uFrame.xy)) || any(greaterThan(to, uFrame.zw))) {
    vec2 g = toGrid(0.5 * (from + to));
    for (int i = 0; i < 9; i++) most = max(most, textureLod(tWaves, g + vec2(i % 3 - 1, i / 3 - 1) * uTile.yz, uTile.x).r);
    most *= fade(from, to);
  }
  vec2 s = mix(from, to, corner);
  vSpot = s;
  vGrid = toGrid(s);
  gl_Position = most < 0.0008 ? vec4(2.0, 2.0, 2.0, 1.0) : vec4(s * 2.0 - 1.0, 0.0, 1.0);
}
`;

const pageFrag = /* glsl */ `
uniform sampler2D tWaves;
uniform sampler2D tShape;
uniform vec2 uCells;     // size of the grid
uniform vec2 uPerUnit;   // 1 / size of the grid in world units
uniform float uThrow;
uniform float uFilm;     // how deep the film gets at most
varying vec2 vSpot;      // where we are on the canvas, 0…1 from its bottom left
varying vec2 vGrid;      // the same spot on the grid
${fadeGLSL}
const vec3 WATER = vec3(1.3, 0.28, 0.44);   // how much a film of it takes of red, green and blue…
const vec3 DEEP = vec3(0.0, 0.05, 0.03);    // …and what comes on top where it is deep
const vec2 SPLIT = vec2(0.8, 0.6);          // water splits the light along this way (as in pondCaustics)

// Slope and curvature, smooth (a cubic B-spline in four reads), and from the same four reads which
// way the curvature grows.
vec3 smoothShape(vec2 uv, out vec2 grows) {
  vec2 st = uv * uCells - 0.5, i = floor(st), f = st - i, f2 = f * f, f3 = f2 * f;
  vec2 w1 = (4.0 - 6.0 * f2 + 3.0 * f3) / 6.0, w3 = f3 / 6.0;
  vec2 g1 = (1.0 + 3.0 * f + 3.0 * f2 - 2.0 * f3) / 6.0, g0 = 1.0 - g1;
  vec2 h0 = i - 0.5 + w1 / g0, h1 = i + 1.5 + w3 / g1;
  vec3 a = textureLod(tShape, h0 / uCells, 0.0).xyz, b = textureLod(tShape, vec2(h1.x, h0.y) / uCells, 0.0).xyz;
  vec3 c = textureLod(tShape, vec2(h0.x, h1.y) / uCells, 0.0).xyz, d = textureLod(tShape, h1 / uCells, 0.0).xyz;
  grows = vec2(mix(b.z - a.z, d.z - c.z, g1.y), mix(c.z - a.z, d.z - b.z, g1.x)) / (h1 - h0) * uCells * uPerUnit;
  return mix(mix(a, b, g1.x), mix(c, d, g1.x), g1.y);
}

// Strength and wave number, taken over a wider area (four reads, or its texels would show).
vec2 wavesAround(vec2 uv) {
  vec2 t = 0.5 / vec2(textureSize(tWaves, 3)), s = vec2(t.x, -t.y);
  return 0.25 * (textureLod(tWaves, uv - t, 3.0) + textureLod(tWaves, uv + t, 3.0) + textureLod(tWaves, uv - s, 3.0) + textureLod(tWaves, uv + s, 3.0)).rg;
}

void main() {
  gl_FragColor = vec4(0.0);
  vec2 waves = textureLod(tWaves, vGrid, 0.0).rg;
  float share = fade(vSpot, vSpot);                     // of its strength that a wave still has out here
  float strength = waves.r * share, k = max(waves.g, 2.0);
  float power = strength * sqrt(8.0 / k) - 0.008;       // (long waves are bigger than they are bent)
  if (power <= 0.0) return;                             // still water: the page is the page

  // Which ray of the sun ends here? (Two Newton steps.) Every wave is in focus, the faint ones too,
  // or there would be nothing to see of them: the rays are thrown as far as it takes a crest of
  // this strength to draw a fine line, and never so far that they cross. Short waves stop earlier,
  // or their lines would be thinner than a pixel. (None of this moves a line: it lies under the
  // crest, where the water is level and a ray goes straight on.)
  float focus = min(mix(0.5, 0.75, smoothstep(0.0, 0.35, strength)), max(1.0 - 0.03 * k, 0.3));
  float throwing = uThrow * share * focus / (strength + 0.02);
  vec3 s = textureLod(tShape, vGrid, 0.0).xyz;
  vec2 off = -throwing * s.xy / max(1.0 + throwing * s.z, 1.0 - focus);
  s = textureLod(tShape, vGrid + off * uPerUnit, 0.0).xyz;
  off -= (off + throwing * s.xy) / max(1.0 + throwing * s.z, 1.0 - focus);
  vec2 grows;
  s = smoothShape(vGrid + off * uPerUnit, grows);

  // From here on everything is measured by the waves around: s.z is 1 on a crest and -1 in a
  // trough, s.xy reaches 1 on a flank. Red and blue see the crest a little to either side.
  float unit = uThrow * share / (strength + 0.01);
  float split = 0.02 * unit * dot(grows, SPLIT) / max(1.0 + throwing * s.z, 0.5);
  s *= unit * vec3(k, k, -1.0);
  vec3 crest = s.z - clamp(split, -0.4, 0.4) * vec3(1.0, 0.0, -1.0);

  // The film: clear on the crest, deep in the trough. Faint and short waves shade off softly;
  // strong, broad ones leave a hairline of light in an even film, as a caustic does.
  vec3 film = 1.0 - smoothstep(vec3(-0.9), vec3(0.9), crest) + 0.6 * clamp(-s.z, 0.0, 1.0);
  vec3 dim = clamp(0.5 - 0.58 * crest, 0.0, 1.0);
  film = mix(film, 2.1 * dim / (dim + 0.5), smoothstep(0.08, 0.5, strength) * (1.0 - smoothstep(13.0, 19.0, k)));

  film *= uFilm * (1.0 - exp(-1.2 * pow(power, 0.9)));

  // Drawn as clearly as the rings they belong to, the finest ripples would hang from the frame like
  // a fringe, long after the ring itself is gone. So they show only as much as the water there is
  // stirred up. (Asked of a wider area, or a fine line would fall into dots, and they would blink.)
  vec2 around = wavesAround(vGrid);
  film *= mix(1.0, 0.6 * min(around.r * share, 1.0), smoothstep(12.0, 32.0, around.g));

  film *= smoothstep(0.0, 0.7, length(s));                        // (no further than the wave itself reaches)
  film *= 1.0 + 0.25 * clamp(dot(s.xy, SPLIT), -1.0, 1.0);        // lit and averted flanks
  vec3 shade = 1.0 - exp(-film * (WATER + DEEP * film));
  float a = max(shade.r, max(shade.g, shade.b));
  gl_FragColor = vec4(a - shade, a);
}
`;

function tileGeometry() {
  const position = [];
  const corner = [];
  const index = [];
  for (let j = 0; j < TILES[1]; j++) {
    for (let i = 0; i < TILES[0]; i++) {
      const a = position.length / 3;
      position.push(i, j, 0, i, j, 0, i, j, 0, i, j, 0);
      corner.push(0, 0, 1, 0, 0, 1, 1, 1);
      index.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(position, 3));
  geometry.setAttribute('corner', new THREE.Float32BufferAttribute(corner, 2));
  geometry.setIndex(index);
  return geometry;
}

const pass = (uniforms, fragmentShader) =>
  new FullscreenPass(
    new THREE.ShaderMaterial({ uniforms, vertexShader: GLSL.fullscreenVert, fragmentShader, depthTest: false, depthWrite: false, blending: THREE.NoBlending }),
  );

const target = (width, height, format, generateMipmaps = false) =>
  new THREE.WebGLRenderTarget(width, height, {
    type: THREE.HalfFloatType,
    format,
    minFilter: generateMipmaps ? THREE.LinearMipmapNearestFilter : THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    depthBuffer: false,
    stencilBuffer: false,
    generateMipmaps,
  });

export class Beyond {
  constructor(ctx) {
    this.ctx = ctx;
    this.open = false; // is there anything around the pond?
    this.shape = null;
    this.strength = null;
    this.waves = null;

    const vec2 = () => ({ value: new THREE.Vector2() });
    const vec4 = () => ({ value: new THREE.Vector4(0, 0, 1, 1) });
    const shared = (this.shared = { tShape: { value: null }, uThrow: { value: 0 }, uLast: vec2(), uInvCell: vec2() }); // what several passes need
    this.shapePass = pass({ tSim: { value: null }, uLast: shared.uLast, uInvCell: shared.uInvCell, uBack: { value: 0 } }, shapeFrag);
    this.strengthPass = pass({ ...shared, uBlock: { value: 4 } }, strengthFrag);
    this.wavesPass = pass({ tStrength: { value: null }, uBlocks: vec2() }, wavesFrag);
    this.material = new THREE.ShaderMaterial({
      uniforms: {
        tShape: shared.tShape,
        tWaves: { value: null },
        uFrame: vec4(),
        uReach: vec2(),
        uLook: vec4(),
        uTile: { value: new THREE.Vector3() },
        uCells: vec2(),
        uPerUnit: vec2(),
        uThrow: shared.uThrow,
        uFilm: { value: CONFIG.beyond.film },
      },
      vertexShader: pageVert,
      fragmentShader: pageFrag,
      depthTest: false,
      depthWrite: false,
      blending: THREE.NoBlending, // (the colours come out premultiplied, the browser lays them over the page)
    });
    this.mesh = new THREE.Mesh(tileGeometry(), this.material);
    this.mesh.frustumCulled = false;
    this.scene = new THREE.Scene();
    this.scene.add(this.mesh);
  }

  resize(view) {
    const { sheet, open, grid } = view;
    this.open = CONFIG.beyond.on && (sheet.w > sheet.pw || sheet.h > sheet.ph);
    if (!this.open) {
      this.release();
      return;
    }
    const { nx, nz } = grid;
    const block = Math.max(2, Math.round((BLOCK * nx) / grid.w));
    const across = Math.ceil(nx / block);
    const down = Math.ceil(nz / block);
    if (!this.shape || this.shape.width !== nx || this.shape.height !== nz || this.strength.width !== across || this.strength.height !== down) {
      this.release();
      this.shape = target(nx, nz, THREE.RGBAFormat);
      this.strength = target(across, down, THREE.RGBAFormat);
      this.waves = target(Math.round((2 * nx) / block), Math.round((2 * nz) / block), THREE.RGFormat, true);
    }
    this.shared.tShape.value = this.shape.texture;
    this.shared.uLast.value.set(nx - 1, nz - 1);
    this.shared.uInvCell.value.set(nx / grid.w, nz / grid.h);
    this.strengthPass.material.uniforms.uBlock.value = block;
    this.wavesPass.material.uniforms.tStrength.value = this.strength.texture;
    this.wavesPass.material.uniforms.uBlocks.value.set(nx / block, nz / block);
    const u = this.material.uniforms;
    u.tWaves.value = this.waves.texture;
    u.uFrame.value.set(
      sheet.x / sheet.w,
      (sheet.h - sheet.y - sheet.ph) / sheet.h,
      (sheet.x + sheet.pw) / sheet.w,
      (sheet.h - sheet.y) / sheet.h,
    );
    u.uReach.value.set(open.w, open.h).divideScalar(Math.max(CONFIG.beyond.reach, 0.01));
    u.uCells.value.set(nx, nz);
    u.uPerUnit.value.set(1 / grid.w, 1 / grid.h);
  }

  /** Draw the page's part of the canvas (the pond's own part is the post pass's business). */
  render() {
    const { renderer, water, view, camera, caustics } = this.ctx;
    if (!this.open || !water.targets) return;

    this.shared.uThrow.value = caustics.material.uniforms.uShift.value;
    this.shapePass.material.uniforms.tSim.value = water.targets.a.texture;
    this.shapePass.material.uniforms.uBack.value = 1 - water.sinceStep;
    this.shapePass.render(renderer, this.shape);
    this.strengthPass.render(renderer, this.strength);
    this.wavesPass.render(renderer, this.waves);

    // From a spot on the page down to the floor, as the camera sees it, and up the ray of the sun.
    const { open, grid, camH } = view;
    const k = CONFIG.beyond.depth / camH;
    const s = U.uSunSlopeW.value;
    const x0 = open.x0 * (1 + k) - camera.position.x * k + s.x * CONFIG.beyond.depth;
    const z0 = open.z0 * (1 + k) - camera.position.z * k + s.y * CONFIG.beyond.depth;
    const u = this.material.uniforms;
    const look = u.uLook.value.set(
      (x0 - grid.x0) / grid.w,
      (z0 - grid.z0) / grid.h,
      (open.w * (1 + k)) / grid.w,
      (open.h * (1 + k)) / grid.h,
    );
    const { width, height } = this.waves;
    const level = Math.max(0, Math.ceil(Math.log2(Math.max((look.z * width) / TILES[0], (look.w * height) / TILES[1]))));
    u.uTile.value.set(level, 2 ** level / width, 2 ** level / height);
    renderer.setRenderTarget(null);
    renderer.setClearColor(0x000000, 0);
    renderer.clear(true, false, false);
    renderer.render(this.scene, dummyCamera);
  }

  release() {
    for (const map of [this.shape, this.strength, this.waves]) if (map) map.dispose();
    this.shape = this.strength = this.waves = null;
  }

  dispose() {
    this.release();
    this.shapePass.dispose();
    this.strengthPass.dispose();
    this.wavesPass.dispose();
    this.material.dispose();
    this.mesh.geometry.dispose();
  }
}
