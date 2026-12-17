// Shadow mask: everything in ctx.scenes.shadow is drawn "as seen from the sun" into a mip-mapped
// texture covering the pond domain (r = how much light is blocked, g = that × caster height).
// Receivers call pondShadow(P) (shared.js), which picks a blurrier mip the further the caster is
// above them – deep fish get crisp shadows on the floor, lily pads and airborne koi get soft ones.
//
// To cast a shadow, add a mesh to ctx.scenes.shadow with `frustumCulled = false` and a material
// built from shadowCasterParams() (see shared.js for the two lines your shaders must end with).

import * as THREE from 'three';
import { U, dummyCamera } from '../core/shared.js';

export class ShadowMask {
  constructor(ctx) {
    this.ctx = ctx;
    this.target = null;
  }

  resize(view) {
    const long = this.ctx.quality.shadowSize;
    const k = long / Math.max(view.domain.w, view.domain.h);
    const w = Math.max(64, Math.round(view.domain.w * k));
    const h = Math.max(64, Math.round(view.domain.h * k));
    if (this.target && this.target.width === w && this.target.height === h) return;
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
    });
    U.tShadow.value = this.target.texture;
    U.uShadowTexel.value.set(1 / w, 1 / h);
  }

  render() {
    if (!this.target) return;
    const renderer = this.ctx.renderer;
    renderer.setRenderTarget(this.target);
    renderer.setClearColor(0x000000, 0);
    renderer.clear(true, false, false);
    renderer.render(this.ctx.scenes.shadow, dummyCamera);
  }

  dispose() {
    if (this.target) this.target.dispose();
  }
}
