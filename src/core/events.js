// Minimal synchronous event bus shared by all pond modules.
//
// Events used across modules (payloads are plain objects, world units):
//   'splash'  { x, z, power, kind, size?, dirX?, dirZ? }
//             kind: 'land'    a koi hits the water after a fall / leap   (power ≈ 0.4 … 1.5)
//                   'exit'    a koi bursts out of the water at the start of a leap
//                   'blup'    a koi kisses the surface from below (tiny ring)
//                   'droplet' a splash droplet falls back into the water
//   'bubbles' { x, y, z, count, spread? }      underwater bubble burst (dive trails, blups)
//   'touch'   { x, z, strength, kind, id, dx, dz, speed }
//                                              user poked the water; kind: 'down' | 'drag' | 'hover';
//                                              id = which pointer, dx/dz = how far it moved since its
//                                              previous 'touch', speed in world units per second
//   'koi:add' { x, z }                         request: drop a new koi at (x, z) (z/x optional)
//   'pause'   { paused }                       the pond was stopped where it is, or set going again
//                                              (ctx.paused; changed with ctx.setPaused(on))
//   'resize'  view                             after the layout changed
//   'quality' quality                          after the quality tier changed
//   'contextrestored'                          the GPU context came back after being lost: re-bake
//                                              anything that lived only in a render target

export class Events {
  constructor() {
    this.map = new Map();
  }

  on(type, fn) {
    let list = this.map.get(type);
    if (!list) this.map.set(type, (list = []));
    list.push(fn);
    return () => this.off(type, fn);
  }

  off(type, fn) {
    const list = this.map.get(type);
    if (!list) return;
    const i = list.indexOf(fn);
    if (i >= 0) list.splice(i, 1);
  }

  emit(type, payload) {
    const list = this.map.get(type);
    if (!list) return;
    // Copy so handlers may unsubscribe while we iterate.
    for (const fn of list.slice()) {
      try {
        fn(payload);
      } catch (err) {
        console.error(`[pond] handler for "${type}" failed`, err);
      }
    }
  }
}
