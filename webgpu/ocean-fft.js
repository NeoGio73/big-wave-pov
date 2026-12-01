// The FFT ocean's GPU half (WebGPU only): each frame, compute shaders turn the spectra from
// ocean-spectrum.js into the sea's chop at time t (Tessendorf 2001), for three tiles ("cascades"):
//   1. time step: each wave's amplitude turned by its phase, and from it the spectra of the
//      height, the sideways ("choppy") displacement and their slopes (8 real fields, packed in
//      pairs as 4 complex ones: two storage buffers of vec4);
//   2. inverse FFT: log2(N) passes along the rows, log2(N) down the columns, ping-ponging
//      between two pairs of buffers, all three cascades in each dispatch;
//   3. assemble: per cascade, two textures the water's materials sample (with mipmaps, which
//      three.js rebuilds after each write):
//        disp:  (sideways east, height, sideways north, whitecap foam (biggest tile only)), metres
//        slope: (dh/dx, dh/dy, d(sideways x)/dx, d(sideways y)/dy)
//      Whitecaps come from the Jacobian of the sideways displacement: where it drops below a
//      threshold the surface is folding over a crest. Foam is kept from frame to frame and fades,
//      so caps leave a streak behind them.
// The heights the board needs come from the same waves summed on the CPU (ocean-spectrum.js).
import * as THREE from 'three/webgpu';
import { Fn, instancedArray, instanceIndex, uniform, vec2, vec4, float, uint, uvec2, textureStore, cos, sin, max, min, smoothstep, select } from 'three/tsl';
import { buildCascades, butterflies, heightFromModes } from './ocean-spectrum.js?v=fft2';

export class OceanFFT {
  // sea: { U, fetch, fromDeg, Hs? }; opts: { N, Ls, seed, chop }
  constructor(renderer, sea, { N = 256, Ls = [500, 85, 17], seed = 1234, chop = 0.85 } = {}) {
    this.renderer = renderer; this.N = N; this.Ls = Ls;
    const C = Ls.length, NN = N * N, S = Math.log2(N);
    const spec = buildCascades(sea, N, Ls, seed);
    this.Hs = spec.Hs; this.Tp = spec.Tp; this.modes = spec.modes.filter(m => m.c < 2).slice(0, 512);
    this.slopeVar = spec.slopeVar; this.bands = spec.bands;
    const cat = key => { const a = new Float32Array(C * NN * 4); spec.cascades.forEach((c, i) => a.set(c[key], i * NN * 4)); return a; };
    const H0 = instancedArray(cat('h0'), 'vec4'), KW = instancedArray(cat('kw'), 'vec4');
    const BF = instancedArray(butterflies(N), 'vec4');
    const A = [instancedArray(C * NN, 'vec4'), instancedArray(C * NN, 'vec4')];
    const B = [instancedArray(C * NN, 'vec4'), instancedArray(C * NN, 'vec4')];
    const FOAM = instancedArray(C * NN, 'float');
    this.uTime = uniform(0); this.uDt = uniform(0); this.uChop = uniform(chop);
    // Whitecaps, on the biggest tile's waves only (the wind sea's dominant crests; the smaller tiles'
    // caps came out as a repeating sprinkle of dots): where the Jacobian drops below uCapJ. A 6 m/s
    // wind sea never folds outright (its lowest Jacobian there is about 0.91); 0.94 marks the
    // steepest 1% of it, and a stronger wind steepens more.
    this.uCapJ = uniform(0.94);
    this.uCapFade = uniform(0.5);        // fraction of whitecap foam left after a second
    const cmul = (w, z) => vec2(w.x.mul(z.x).sub(w.y.mul(z.y)), w.x.mul(z.y).add(w.y.mul(z.x)));
    const pack = (a, b) => vec2(a.x.sub(b.y), a.y.add(b.x));      // a + i b, for a and b complex

    // 1. the spectra at time t
    const spectra = Fn(() => {
      const g = instanceIndex;
      const h0 = H0.element(g), kw = KW.element(g);
      const ph = kw.z.mul(this.uTime), cs = cos(ph), sn = sin(ph);
      // h(k, t) = h0(k) e^(-i w t) + conj(h0(-k)) e^(i w t): each wave runs along +k
      const hr = h0.x.mul(cs).add(h0.y.mul(sn)).add(h0.z.mul(cs)).sub(h0.w.mul(sn));
      const hi = h0.y.mul(cs).sub(h0.x.mul(sn)).add(h0.w.mul(cs)).add(h0.z.mul(sn));
      const H = vec2(hr, hi), mH = vec2(hi, hr.negate()), iH = vec2(hi.negate(), hr);   // h, -i h, i h
      const kx = kw.x, ky = kw.y, ik = kw.w;
      const Dx = mH.mul(kx.mul(ik)), Dy = mH.mul(ky.mul(ik));                            // -i (k/|k|) h
      const Dxy = H.mul(kx.mul(ky).mul(ik)), Dxx = H.mul(kx.mul(kx).mul(ik)), Dyy = H.mul(ky.mul(ky).mul(ik));
      const hx = iH.mul(kx), hy = iH.mul(ky);
      A[0].element(g).assign(vec4(pack(Dx, Dy), pack(H, Dxy)));
      B[0].element(g).assign(vec4(pack(hx, hy), pack(Dxx, Dyy)));
    })().compute(C * NN, [64]);

    // 2. one butterfly pass (stage s, along rows or down columns), src -> dst
    const pass = (s, vertical, src, dst) => Fn(() => {
      const g = instanceIndex, base = g.div(NN).mul(NN), r = g.mod(NN), x = r.mod(N), y = r.div(N);
      const bf = BF.element(uint(s * N).add(vertical ? y : x));
      const a = uint(bf.z), b = uint(bf.w), w = bf.xy;
      const ia = vertical ? base.add(a.mul(N)).add(x) : base.add(y.mul(N)).add(a);
      const ib = vertical ? base.add(b.mul(N)).add(x) : base.add(y.mul(N)).add(b);
      for (const [S0, S1] of [[A[src], A[dst]], [B[src], B[dst]]]) {
        const pa = S0.element(ia), pb = S0.element(ib);
        S1.element(g).assign(vec4(pa.xy.add(cmul(w, pb.xy)), pa.zw.add(cmul(w, pb.zw))));
      }
    })().compute(C * NN, [64]);
    const passes = []; let cur = 0;
    for (const vertical of [false, true]) for (let s = 0; s < S; s++) { passes.push(pass(s, vertical, cur, 1 - cur)); cur = 1 - cur; }

    // 3. the textures
    this.disp = []; this.slope = [];
    const assemble = Ls.map((L, c) => {
      const disp = new THREE.StorageTexture(N, N), slope = new THREE.StorageTexture(N, N);
      for (const t of [disp, slope]) {
        t.type = THREE.HalfFloatType; t.wrapS = t.wrapT = THREE.RepeatWrapping;
        t.minFilter = THREE.LinearMipmapLinearFilter; t.magFilter = THREE.LinearFilter; t.generateMipmaps = true;
        t.anisotropy = 8;
      }
      this.disp.push(disp); this.slope.push(slope);
      return Fn(() => {
        const r = instanceIndex, x = r.mod(N), y = r.div(N), g = r.add(c * NN);
        // the transform's result is shifted by half the grid: every other cell changes sign
        const sg = select(x.add(y).mod(2).equal(0), float(1), float(-1));
        const a = A[cur].element(g).mul(sg), b = B[cur].element(g).mul(sg);   // (Dx, Dy, h, Dxy), (hx, hy, Dxx, Dyy)
        const lam = this.uChop;
        const jxx = b.z.mul(lam).add(1), jyy = b.w.mul(lam).add(1), jxy = a.w.mul(lam);
        const J = jxx.mul(jyy).sub(jxy.mul(jxy));
        const f = FOAM.element(g);
        const cap = smoothstep(this.uCapJ, this.uCapJ.sub(0.035), J);
        const fNew = min(max(f.mul(this.uCapFade.pow(this.uDt)), cap), 1);
        f.assign(fNew);
        textureStore(disp, uvec2(x, y), vec4(a.x.mul(lam), a.z, a.y.mul(lam), c === 0 ? fNew : 0)).toWriteOnly();
        textureStore(slope, uvec2(x, y), vec4(b.x, b.y, b.z.mul(lam), b.w.mul(lam))).toWriteOnly();
      })().compute(NN, [64]);
    });
    this.kernels = [spectra, ...passes, ...assemble];
    this._dbg = { A, B, cur, FOAM };
    this.frame = 0; this.every = 1;
  }
  // run the compute shaders for time t (s); dt: time since the last update, s
  update(t, dt) {
    if (this.every > 1 && (this.frame++ % this.every)) return;
    this.uTime.value = t; this.uDt.value = Math.min(Math.max(dt, 0), 0.25);
    this.renderer.compute(this.kernels);
  }
  // the chop's height at (x east, y north) at time t, from its 512 biggest waves (the board's
  // physics; the rest of the sea adds about 5 cm rms)
  height(x, y, t) { return heightFromModes(this.modes, x, y, t); }
}
