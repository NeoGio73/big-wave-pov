// The sea's short waves as a spectrum: the plain-JavaScript half of the FFT ocean (ocean-fft.js runs
// the GPU half). Nothing here touches three.js, so it can be checked on its own (node).
//
// Method (Tessendorf, "Simulating Ocean Water", 2001): the sea surface is a sum of waves on a grid of
// wavenumbers k, each with a random amplitude drawn from an ocean spectrum and moving at the
// deep-water speed (omega^2 = g k). Its sum over a square tile of side L is an inverse FFT, done on the
// GPU each frame. Three tiles of different sizes ("cascades") each hold one band of wavelengths, so
// the sea has 1 km swells' worth of chop down to 10 cm ripples without one huge grid.
//
// The spectrum is JONSWAP (Hasselmann et al. 1973) for a wind sea: wind speed U (m/s) blowing over a
// fetch F (m), with Mitsuyasu's directional spread (cos-2s, narrower near the peak). The long swell
// that the board rides between sets stays in ../swell.js (a few trains the physics can follow); this
// spectrum is the wind chop on top of it. Its height is scaled to a chosen Hs.
export const G = 9.81;

// xorshift32: the same sea every time for the same seed
export function rng(seed) {
  let s = (seed >>> 0) || 1;
  return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
}
function gauss(r) {
  const u = Math.max(r(), 1e-12), v = r(), m = Math.sqrt(-2 * Math.log(u));
  return [m * Math.cos(2 * Math.PI * v), m * Math.sin(2 * Math.PI * v)];
}

// JONSWAP S(omega), m^2 s / rad, before scaling
export function jonswap(U, F) {
  const x = G * F / (U * U);                           // dimensionless fetch
  const alpha = 0.076 * Math.pow(x, -0.22);
  const wp = 22 * (G / U) * Math.pow(x, -1 / 3);       // peak angular frequency, rad/s
  const gamma = 3.3;
  const S = w => {
    if (w <= 0) return 0;
    const sig = w <= wp ? 0.07 : 0.09;
    const r = Math.exp(-((w - wp) ** 2) / (2 * sig * sig * wp * wp));
    return alpha * G * G / w ** 5 * Math.exp(-1.25 * (wp / w) ** 4) * gamma ** r;
  };
  // Hs: fetch-limited (JONSWAP) or fully developed (Pierson-Moskowitz), whichever is smaller
  const HsFetch = 1.6e-3 * Math.sqrt(x) * U * U / G, HsPM = 0.21 * U * U / G;
  return { S, wp, Tp: 2 * Math.PI / wp, Hs: Math.min(HsFetch, HsPM) };
}

// Mitsuyasu spreading D(theta) for frequency w, normalised over the circle
function spread(theta, w, wp, sp) {
  const s = Math.min(40, w <= wp ? sp * (w / wp) ** 5 : sp * (w / wp) ** -2.5);
  const c = Math.abs(Math.cos(theta / 2));
  // normalisation of cos^(2s)(theta/2) over [-pi, pi]: 2^(2s-1) Gamma(s+1)^2 / (pi Gamma(2s+1))
  const lg = lgamma(s + 1) * 2 - lgamma(2 * s + 1) + (2 * s - 1) * Math.LN2 - Math.log(Math.PI);
  return Math.exp(lg) * c ** (2 * s);
}
function lgamma(z) {      // Lanczos, good to ~1e-10 for z > 0.5
  const g = 7, p = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313,
    -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];
  z -= 1; let x = p[0];
  for (let i = 1; i < g + 2; i++) x += p[i] / (z + i);
  const t = z + g + 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(x);
}

// The cascades' spectra, ready for the GPU.
//   sea: { U, fetch, fromDeg, Hs? }  (fromDeg: compass direction the wind comes from)
//   N: grid size (power of 2); Ls: tile sizes, metres, largest first
// Returns per cascade Float32Arrays of N*N vec4s:
//   h0: (h0(k).re, h0(k).im, conj(h0(-k)).re, conj(h0(-k)).im), metres
//   kw: (kx, ky, omega, 1/|k|), rad/m and rad/s
// plus `modes` (every wave as amplitude, kx, ky, omega, phase) for the CPU, sorted biggest first,
// and the spectrum's own numbers (Hs used, peak period).
export function buildCascades(sea, N, Ls, seed = 1234) {
  const { S, wp, Tp, Hs: HsWind } = jonswap(sea.U, sea.fetch);
  const Hs = sea.Hs ?? HsWind;
  const bt = (sea.fromDeg + 180) * Math.PI / 180, th0 = Math.atan2(Math.cos(bt), Math.sin(bt));  // heading, from east, ccw
  const cp = G / wp, sp = 11.5 * Math.pow(sea.U / cp, -2.5);                                      // Mitsuyasu
  // bands: each cascade holds wavelengths down to a quarter of the next tile (so a tile repeats at
  // least four of its waves), the last one down to near its grid's limit
  const kCut = Ls.map((L, i) => i + 1 < Ls.length ? 2 * Math.PI * 4 / Ls[i + 1] : 0.9 * Math.PI * N / L);
  const r = rng(seed);
  const out = Ls.map(() => ({ h0: new Float32Array(N * N * 4), kw: new Float32Array(N * N * 4) }));
  let varSum = 0;
  Ls.forEach((L, c) => {
    const dk = 2 * Math.PI / L, kLo = c === 0 ? 0 : kCut[c - 1], kHi = kCut[c];
    const amp = new Float32Array(N * N * 2);
    for (let m = 0; m < N; m++) for (let n = 0; n < N; n++) {
      const kx = (n - N / 2) * dk, ky = (m - N / 2) * dk, k = Math.hypot(kx, ky), i = m * N + n;
      const [g1, g2] = gauss(r);
      if (k <= kLo || k > kHi || k === 0) continue;
      const w = Math.sqrt(G * k), dwdk = G / (2 * w);
      const S2 = S(w) * spread(Math.atan2(ky, kx) - th0, w, wp, sp) * dwdk / k;   // per unit area of k-space
      const a = Math.sqrt(S2 * dk * dk / 2) / Math.SQRT2;                         // E|h0|^2 = S2 dk^2 / 2
      amp[2 * i] = g1 * a; amp[2 * i + 1] = g2 * a;
      varSum += 2 * (amp[2 * i] ** 2 + amp[2 * i + 1] ** 2);
      const kv = out[c].kw; kv[4 * i] = kx; kv[4 * i + 1] = ky; kv[4 * i + 2] = w; kv[4 * i + 3] = 1 / k;
    }
    out[c].amp = amp;
  });
  // scale to the chosen Hs (Hs = 4 sqrt(variance))
  const scale = varSum > 0 ? (Hs / 4) / Math.sqrt(varSum) : 0;
  const modes = [];
  Ls.forEach((L, c) => {
    const { amp, h0, kw } = out[c];
    for (let m = 0; m < N; m++) for (let n = 0; n < N; n++) {
      const i = m * N + n, j = ((N - m) % N) * N + ((N - n) % N);     // the cell at -k
      const ar = amp[2 * i] * scale, ai = amp[2 * i + 1] * scale;
      h0[4 * i] = ar; h0[4 * i + 1] = ai;
      h0[4 * i + 2] = amp[2 * j] * scale; h0[4 * i + 3] = -amp[2 * j + 1] * scale;
      if (ar || ai) modes.push({ c, a: 2 * Math.hypot(ar, ai), kx: kw[4 * i], ky: kw[4 * i + 1], w: kw[4 * i + 2], ph: Math.atan2(ai, ar) });
    }
    delete out[c].amp;
  });
  modes.sort((p, q) => q.a - p.a);
  // each cascade's slope variance (sum of (a k)^2 / 2) and its band of wavelengths (m): when its waves
  // are smaller than a pixel, the water's materials turn their averaged-away slopes into roughness
  const slopeVar = Ls.map(() => 0);
  for (const m of modes) slopeVar[m.c] += (m.a * Math.hypot(m.kx, m.ky)) ** 2 / 2;
  const bands = Ls.map((L, c) => [2 * Math.PI / kCut[c], c === 0 ? L : 2 * Math.PI / kCut[c - 1]]);
  return { cascades: out, modes, Hs, Tp, kCut, slopeVar, bands };
}

// Height of the chop at (x east, y north) at time t, summing the given modes:
// h = sum 2|h0| cos(k.x - omega t + phase), the same sea the GPU's FFT makes
export function heightFromModes(modes, x, y, t, count = modes.length) {
  let h = 0;
  for (let i = 0; i < count; i++) { const m = modes[i]; h += m.a * Math.cos(m.kx * x + m.ky * y - m.w * t + m.ph); }
  return h;
}

// Butterfly table for an inverse FFT of size N (radix 2, Cooley-Tukey; Flugge 2017): for each stage s
// and index j, (twiddle re, im, input a, input b), with out[j] = in[a] + twiddle * in[b]. The first
// stage reads in bit-reversed order, so no separate reordering pass is needed.
export function butterflies(N) {
  const S = Math.log2(N), out = new Float32Array(S * N * 4);
  const rev = j => { let r = 0; for (let b = 0; b < S; b++) r |= ((j >> b) & 1) << (S - 1 - b); return r; };
  for (let s = 0; s < S; s++) for (let j = 0; j < N; j++) {
    const k = (j * (N >> (s + 1))) % N, span = 1 << s, top = (j % (span * 2)) < span;
    let a, b;
    if (s === 0) [a, b] = top ? [rev(j), rev(j + 1)] : [rev(j - 1), rev(j)];
    else [a, b] = top ? [j, j + span] : [j - span, j];
    const o = 4 * (s * N + j);
    out[o] = Math.cos(2 * Math.PI * k / N); out[o + 1] = Math.sin(2 * Math.PI * k / N); out[o + 2] = a; out[o + 3] = b;
  }
  return out;
}
