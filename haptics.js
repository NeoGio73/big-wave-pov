// What the surfer feels, through a PS5 controller (window.DualSense, shared/dualsense.js: the
// driver from the Non-Visual Chemistry project, MIT). Two motors:
// - strong (the left, heavy one): a swell lifting you, the drop and the bottom turn, the rail
//   biting in a carve, the roar in the barrel, the lip landing near you, the wipeout
// - weak (the right, light one): the board chattering over the water (faster, harder), the
//   catch of each paddle stroke
// Over WebHID (Chrome or Edge, "PS5 controller" button) R2 also stiffens while you lie on the
// board, so paddling with it feels like pulling water; standing, it goes loose.
const DS = () => window.DualSense;
const WATER = [2, 2, 3, 3, 3, 4, 4, 4, 4, 4];            // R2 resistance, zone by zone (0-8)

export class Haptics {
  constructor() { this.on = true; this.vh = 0; this.ah = 0; this.lastH = null; this.lastLip = -1e9; this.mode = null; this.trig = undefined; }

  setOn(v) { this.on = v; if (!v) { DS()?.stopHaptics(); this.setTrig(null); } }

  setTrig(name) {
    if (this.trig === name) return;
    this.trig = name;
    DS()?.setTrigger('r2', name === 'water' && this.on ? WATER : null);
  }

  // one-offs: 'made' (you rode it out)
  event(kind) {
    const ds = DS(); if (!ds || !this.on) return;
    if (kind === 'made') ds.tap(2, { onMs: 90, offMs: 110, strong: 150, weak: 200 });
  }

  // s: { active, clock, mode, h (m), speed (m/s), steer (-1..1), pop (0..1), inBarrel, wipeT, impacts: [0..1] }
  update(dt, s) {
    const ds = DS(); if (!ds) return;
    if (!this.on || !s.active || !(dt > 0)) {
      ds.setRumble(0, 0); this.lastH = null;
      if (!s.active) this.setTrig(null);
      return;
    }
    // the board's up-and-down acceleration (m/s²): its height differenced twice, each step smoothed
    // over about a tenth of a second. A jump in height (back to the lineup, a new section of
    // water) starts it afresh rather than reading as a huge jolt.
    if (this.lastH !== null && Math.abs(s.h - this.lastH) < 1.5 && s.mode === this.mode) {
      const k = 1 - Math.exp(-dt * 12), vPrev = this.vh;
      this.vh += (Math.max(-15, Math.min(15, (s.h - this.lastH) / dt)) - this.vh) * k;
      this.ah += (Math.max(-40, Math.min(40, (this.vh - vPrev) / dt)) - this.ah) * k;
    } else { this.vh = 0; this.ah = 0; }
    this.lastH = s.h;
    // changes of state: the takeoff and the wipeout get a hit of their own
    if (s.mode !== this.mode) {
      if (s.mode === 'ride' && (this.mode === 'paddle' || this.mode === 'sit')) ds.tap(1, { onMs: 140, offMs: 10, strong: 230, weak: 170 });
      if (s.mode === 'wipe') ds.buzz(450, 255, 230);
      this.mode = s.mode;
    }
    let strong = 0, weak = 0;
    const lift = Math.min(1, Math.abs(this.ah) / 14);
    if (s.mode === 'sit' || s.mode === 'paddle') {
      this.setTrig('water');
      strong += 90 * Math.min(1, Math.abs(this.ah) / 2.5);   // a swell or a wave lifting you
      if (s.mode === 'paddle') {                               // a hand catching the water, twice a cycle (as in figure.js)
        const ph = (s.clock * 5.5 / Math.PI) % 1;
        if (ph < 0.13) { weak += 120; strong += 35; }
      }
    } else if (s.mode === 'ride') {
      this.setTrig(null);
      if (s.pop > 0.6) {
        weak += Math.min(190, 30 + 7 * s.speed) * (0.65 + 0.35 * Math.random());
        strong += 110 * Math.min(1, Math.abs(s.steer) * s.speed / 18);
      }
      strong += 230 * lift;                                    // the drop, and the bottom turn after it
      if (s.inBarrel) { strong += 120 + 45 * Math.sin(s.clock * 9); weak += 40; }
    } else if (s.mode === 'wipe') {
      this.setTrig(null);
      const f = Math.exp(-s.wipeT / 1.3);
      strong += 230 * f * (0.6 + 0.4 * Math.random()); weak += 170 * f * Math.random();
    } else this.setTrig(null);
    // the lip landing near you: a thump
    const imp = Math.max(0, ...(s.impacts || []));
    if (imp > 0.12 && s.clock - this.lastLip > 0.4) {
      this.lastLip = s.clock;
      ds.buzz(Math.round(120 + 220 * imp), 255 * Math.min(1, 1.3 * imp), 120 * imp);
    }
    ds.setRumble(Math.min(255, strong), Math.min(255, weak));
  }
}
