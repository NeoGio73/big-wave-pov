// The water's look for the WebGPU version: ../water.js rewritten as TSL node materials (three.js
// r187), so the same water runs under WebGPURenderer (WebGPU, or its WebGL 2 fallback). Every
// number is the same as in ../water.js; what changed:
// - no planar mirror (../reflect.js): on the tiers that have it, screen-space reflections (SSR,
//   main.js) mirror the scene in the water, the steep face and the lip included. Each water
//   pixel tells SSR how reflective it is (its Fresnel term, none under foam) through mrtNode.
// - the foam lace's line width is taken from the screen-space size of its pattern, measured
//   outside the branch that draws it (WGSL allows no derivatives inside a branch).
// - the foam puffs are drawn as instanced sprites (WebGPU draws points one pixel wide).
// - under WebGPU the open sea's chop is an FFT ocean (ocean-fft.js): setOceanFFT() hands its
//   textures to the materials before they are built. A dense patch of sea round the camera
//   (oceanMaterial(..., detail)) is moved by it; everywhere it gives the slopes and whitecaps.
//   Under WebGL 2 the sea keeps the noise ripples above.
import * as THREE from 'three/webgpu';
import {
  Fn, If, uniform, uniformArray, texture, attribute, varying, vec2, vec3, vec4, float, sin, cos, dot, fract, floor,
  mix, smoothstep, clamp, max, min, abs, pow, exp, log, sqrt, length, normalize, reflect, select, fwidth, Discard,
  positionLocal, normalLocal, modelWorldMatrix, modelViewMatrix, cameraPosition, cameraViewMatrix, frontFacing,
  mrt, packNormalToRGB, uv, instancedDynamicBufferAttribute, materialOpacity,
} from 'three/tsl';
import { comps, CENTER, HALF } from '../swell.js?v=pov1';

export const PALETTE = {
  deep: [0.02, 0.075, 0.11],
  shallow: [0.035, 0.16, 0.18],
  glow: [0.04, 0.3, 0.33],
  foam: [0.9, 0.93, 0.95],
  faceLift: 1.6,
  lace: 1.0,
  curtain: 1.0,
  puffs: 1.0,
  crestSpray: 1.0,
  streak: 4.0,
  slicks: 0.6,
  haze: {
    skyZenith: [0.22, 0.36, 0.58], skyHorizon: [0.7, 0.72, 0.74], fogColor: [0.62, 0.67, 0.72],
    fogDensity: 0.00034, ambient: 1.15, glint: 0.45, sheen: 0.5, turbidity: 7, rayleigh: 1.2, mie: 0.008,
  },
};
const col3 = c => new THREE.Color(c[0], c[1], c[2]);
const HZ = PALETTE.haze;

// Uniforms shared by every water material (main.js sets them as before: common.uX.value = ...).
// uDepth and uFoam hold the two data textures; the materials read them when they are built.
export const common = {
  uDeep: uniform(col3(PALETTE.deep)), uShallow: uniform(col3(PALETTE.shallow)), uGlow: uniform(col3(PALETTE.glow)),
  uFoamTint: uniform(col3(PALETTE.foam)), uFaceLift: uniform(PALETTE.faceLift), uLace: uniform(PALETTE.lace),
  uCurtain: uniform(PALETTE.curtain), uCrest: uniform(new THREE.Vector2(0, 1)), uSeaDir: uniform(new THREE.Vector2(1, 0)),
  uStreak: uniform(PALETTE.streak), uSlicks: uniform(PALETTE.slicks), uAmbient: uniform(HZ.ambient), uGlint: uniform(HZ.glint),
  uSheen: uniform(HZ.sheen), uSunDir: uniform(new THREE.Vector3(0, 1, 0)),
  uSunColor: uniform(new THREE.Color(1.0, 0.86, 0.7).multiplyScalar(2.2)),
  uSkyZenith: uniform(col3(HZ.skyZenith)), uSkyHorizon: uniform(col3(HZ.skyHorizon)), uFogColor: uniform(col3(HZ.fogColor)),
  uFogDensity: uniform(HZ.fogDensity), uTime: uniform(0), uSea: uniform(0),
  uDepth: { value: null }, uDepthRect: uniform(new THREE.Vector4()),
  uFoam: { value: null }, uFoamRect: uniform(new THREE.Vector4()),
  // the water's colour over the seabed (Beer-Lambert): the seabed's colour and the water's extinction
  // per metre for red, green and blue light (main.js sets them per spot)
  uBed: uniform(new THREE.Color(0.09, 0.1, 0.08)), uSigma: uniform(new THREE.Vector3(0.45, 0.12, 0.13)),
  // the sea's roughness below what a pixel shows (FFT ocean): slope variance of the ripples too small for
  // the FFT (uRough0), and each cascade's (uSV) with its band of wavelengths (uBandLo, uBandHi; m)
  uRough0: uniform(0), uSV: uniform(new THREE.Vector3()), uBandLo: uniform(new THREE.Vector3(1, 1, 1)), uBandHi: uniform(new THREE.Vector3(2, 2, 2)),
  // the eye under water (0..1, eased) and how deep, m (main.js, each frame)
  uUnder: uniform(0), uCamDepth: uniform(0),
  // SSR on or off (main.js): the water then tells SSR, through the MRT, how reflective each pixel is
  ssr: false,
};
const C = common;

// ---- shared functions ----
// Hashes without sine ("hash without sine", D. Hoskins): fract(sin(x) * 43758.5) loses its
// randomness for large x, and how much differs between GPUs (the lace came out twice as thick under
// WebGPU as under WebGL 2). These give the same values on every backend.
const hash = Fn(([p]) => {
  const p3 = fract(vec3(p.x, p.y, p.x).mul(0.1031)).toVar();
  p3.addAssign(dot(p3, p3.yzx.add(33.33)));
  return fract(p3.x.add(p3.y).mul(p3.z));
});
const vnoise = Fn(([p]) => {
  const i = floor(p), f = fract(p), u = f.mul(f).mul(f.mul(-2).add(3));
  return mix(mix(hash(i), hash(i.add(vec2(1, 0))), u.x), mix(hash(i.add(vec2(0, 1))), hash(i.add(vec2(1, 1))), u.x), u.y);
});
const skyColor = Fn(([r]) => {
  const e = clamp(r.y, 0, 1);
  const c = mix(C.uSkyHorizon, C.uSkyZenith, pow(e, 0.45));
  const s = max(dot(r, C.uSunDir), 0);
  return c.add(C.uSunColor.mul(pow(s, 6).mul(0.18).add(pow(s, 200).mul(2))));
});
// the open sea's ripples as a slope (d height / d east, d north); see ../water.js
const seaRipples = Fn(([xy, dist]) => {
  const a = dot(xy, C.uCrest), b = dot(xy, C.uSeaDir);
  let g = vec2(0);
  for (let i = 0; i < 4; i++) {
    const amp = 0.5 * 0.55 ** i, fr = 0.09 * 2.3 ** i, e = 0.35;
    const drift = vec2(0.25 * i - 0.3, 1.0).mul(C.uTime.mul(1.2 + 0.5 * i));
    const p = vec2(a.div(C.uStreak), b).add(drift).mul(fr);
    const ha = vnoise(p.add(vec2(e, 0))).sub(vnoise(p.sub(vec2(e, 0))));
    const hb = vnoise(p.add(vec2(0, e))).sub(vnoise(p.sub(vec2(0, e))));
    const fade = float(1).div(dist.mul(fr * 0.02).add(1));
    const gp = vec2(ha, hb).mul(fr * amp / (2 * e)).mul(fade);
    g = g.add(C.uCrest.mul(gp.x.div(C.uStreak))).add(C.uSeaDir.mul(gp.y));
  }
  const slick = smoothstep(0.45, 0.75, vnoise(vec2(a.mul(0.0035), b.mul(0.03)).add(vec2(0, C.uTime.mul(0.01)))));
  return g.mul(float(1).sub(C.uSlicks.mul(0.8).mul(slick)));
});
const inRect = uv0 => uv0.x.greaterThanEqual(0).and(uv0.y.greaterThanEqual(0)).and(uv0.x.lessThanEqual(1)).and(uv0.y.lessThanEqual(1));
const waterDepth = xy => {
  const uv0 = xy.sub(C.uDepthRect.xy).div(C.uDepthRect.zw);
  return select(inRect(uv0), texture(C.uDepth.value, uv0).r.mul(40), float(60));
};
const foamAt = xy => {
  const uv0 = xy.sub(C.uFoamRect.xy).div(C.uFoamRect.zw);
  return select(inRect(uv0), texture(C.uFoam.value, uv0).r, float(0));
};
const seaFoam = xy => {
  const f = foamAt(xy);
  const pattern = vnoise(xy.mul(0.16).add(C.uTime.mul(0.05))).mul(0.6).add(vnoise(xy.mul(0.5)).mul(0.4));
  return smoothstep(0.15, 0.85, clamp(f.mul(pattern.mul(0.9).add(0.55)), 0, 1));
};
// The water's own colour at a point `depth` metres deep, seen along V (to the eye): the colour the
// water scatters back (as before: the spot's shallow colour shading to its deep one from 3 to 28 m),
// and, where it is shallow enough, the seabed through it. Light goes down to the seabed and back up
// toward the eye losing red first (Beer-Lambert, per channel), so a pale bottom shows turquoise.
// bedDepth (default depth): how much water lies between the seabed and the eye's line (more up a face).
const waterBody = (depth, V, bedDepth = depth) => {
  const scatter = mix(C.uShallow, C.uDeep, smoothstep(3.0, 28.0, depth));
  const path = bedDepth.mul(float(1).add(float(1).div(max(V.y, 0.2))));
  const T = exp(C.uSigma.mul(path).negate());
  return C.uBed.mul(T).add(scatter.mul(vec3(1).sub(T)));
};
// how rough the sea is at this pixel beyond the slopes it draws: the ripples too small for the FFT,
// plus each cascade's waves where they are smaller than the pixel (mipmapping has averaged them flat)
const roughAt = xy => {
  if (!F) return float(0);
  const lf = log(max(length(fwidth(xy)), 1e-4).mul(2));
  const lost = smoothstep(log(C.uBandLo), log(C.uBandHi), vec3(lf));
  return C.uRough0.add(dot(C.uSV, lost));
};
// foam lace: the edges of moving cells (a Voronoi pattern), broken into pieces
const hash2 = Fn(([p]) => {
  const p3 = fract(vec3(p.x, p.y, p.x).mul(vec3(0.1031, 0.103, 0.0973))).toVar();
  p3.addAssign(dot(p3, p3.yzx.add(33.33)));
  return fract(p3.xx.add(p3.yz).mul(p3.zy));
});
const cellEdge = Fn(([p, t]) => {
  const i = floor(p), f = fract(p);
  const d1 = float(8).toVar(), d2 = float(8).toVar();
  for (let y = -1; y <= 1; y++) for (let x = -1; x <= 1; x++) {
    const g = vec2(x, y);
    const o = sin(t.add(hash2(i.add(g)).mul(6.2831))).mul(0.42).add(0.5);
    const r = g.add(o).sub(f), d = dot(r, r);
    d2.assign(min(d2, max(d1, d))); d1.assign(min(d1, d));          // nearest and second nearest, without branches
  }
  return sqrt(d2).sub(sqrt(d1));
});
// fw: the pattern's size on screen (its fwidth), measured by the caller outside any branch
const lace = Fn(([p, t, width, fw]) => {
  const w = vec2(vnoise(p.mul(0.8)), vnoise(p.mul(0.8).add(5.2))).sub(0.5);
  const pw = p.add(w.mul(1.4));
  const wid = width.mul(vnoise(p.mul(1.9).add(1.7)).mul(1.2).add(0.4));
  const e = cellEdge(pw, t), aa = fw.mul(1.5).add(1e-4);
  const line = float(1).sub(smoothstep(wid, wid.add(aa), e)).toVar();
  const e2 = cellEdge(pw.mul(2.4).add(7.1), t.mul(1.3)), aa2 = fw.mul(2.4 * 1.5).add(1e-4);
  line.assign(max(line, float(1).sub(smoothstep(wid.mul(0.6), wid.mul(0.6).add(aa2), e2)).mul(0.55)));
  line.mulAssign(smoothstep(0.42, 0.68, vnoise(p.mul(1.3).add(3.3))));
  return mix(line, 0.08, smoothstep(0.25, 0.6, aa));
});
// the water's colour (rgb) and how much of it is the sky's reflection (a: its Fresnel term,
// none under foam), which SSR uses to mirror the scene there
// rough2: slope variance the pixel doesn't draw; it blurs the sky's reflection and spreads the sun's
// glint (wider and dimmer: the glitter path on a rough sea)
const shadeWater = Fn(([n, V, base, foam, thin, dist, rough2]) => {
  const L = C.uSunDir;
  const ndl = max(dot(n, L), 0);
  const fres = pow(float(1).sub(max(dot(n, V), 0)), 5).mul(0.98).add(0.02);
  const R0 = reflect(V.negate(), n), R = vec3(R0.x, abs(R0.y), R0.z);
  const r = sqrt(rough2);
  const col = base.mul(C.uSkyZenith.mul(C.uAmbient).mul(0.9).add(C.uSunColor.mul(ndl).mul(0.25))).toVar();
  // light through thin water (the lip, the top of the face): the sun's, strongest straight behind it
  // (water scatters light forward), and the sky's, so a thin lip glows aqua whichever way the sun is
  const toSun = max(dot(V.negate(), L), 0);
  const back = pow(toSun, 3).mul(1.4).add(0.35).add(pow(toSun, 12).mul(2.5));
  col.addAssign(C.uGlow.mul(thin).mul(back).mul(C.uSunColor).mul(0.35));
  col.addAssign(C.uGlow.mul(thin.mul(thin)).mul(mix(C.uSkyHorizon, C.uSkyZenith, 0.5)).mul(1.1));
  const sky = skyColor(R).mul(0.5).add(skyColor(normalize(R.add(vec3(0, r, 0)))).mul(0.25))
    .add(skyColor(normalize(vec3(R.x, max(R.y.sub(r), 0.0), R.z))).mul(0.25));
  col.assign(mix(col, sky, fres));
  const rl = max(dot(R, L), 0);
  const e = clamp(float(1).div(rough2.add(0.002)), 30, 500);
  col.addAssign(C.uSunColor.mul(pow(rl, e).mul(e.div(500)).mul(C.uGlint).mul(25).add(pow(rl, 30).mul(C.uSheen).mul(0.35))).mul(float(1).sub(foam)));
  const foamCol = C.uFoamTint.mul(C.uSkyZenith.mul(1.1).add(C.uSunColor.mul(0.45).mul(ndl.mul(0.6).add(0.4))));
  const f = clamp(foam, 0, 1);
  col.assign(mix(col, foamCol, f));
  const fog = float(1).sub(exp(dist.negate().mul(C.uFogDensity)));
  return vec4(mix(col, C.uFogColor, fog), fres.mul(float(1).sub(f)).mul(float(1).sub(fog)));
});
// The surface seen from under water: n the surface's normal (up), V toward the eye (down). Looking
// up, the sky shows through Snell's window, a circle about 97 degrees across (the light from the
// whole sky bent into it, brightest round its rim); outside it the surface is a mirror (total
// internal reflection) showing the dim water below. Foam from below is bright.
const shadeUnder = (n, V, foam) => {
  const d = V.negate();                                          // the eye's ray, going up
  const cosI = clamp(dot(d, n), 0, 1), sinT = sqrt(float(1).sub(cosI.mul(cosI))).mul(1.333);
  const win = float(1).sub(smoothstep(0.93, 1.0, sinT));
  const cosT = sqrt(max(float(1).sub(sinT.mul(sinT)), 0));
  const h = normalize(vec2(d.x, d.z).add(1e-5)), sky = skyColor(vec3(h.x.mul(min(sinT, 1)), cosT, h.y.mul(min(sinT, 1))));
  const rim = smoothstep(0.7, 0.98, sinT).mul(win).mul(0.5);
  const below = C.uShallow.mul(C.uSkyZenith.mul(C.uAmbient)).mul(0.9);  // the water lit from above, seen in the mirror
  const col = mix(below, sky.mul(0.85).add(C.uSkyHorizon.mul(rim)), win);
  const foamCol = C.uFoamTint.mul(C.uSkyZenith.mul(1.2).add(C.uSunColor.mul(0.25)));
  return mix(col, foamCol, clamp(foam, 0, 1));
};
// Caustics: the sun's light focused by the waves into a moving net of bright lines on the seabed
// (and anything else under water), fading with depth. xy in metres.
export const caustics = (xy, depth) => {
  const p = xy.mul(0.55);
  const w = vec2(vnoise(p.mul(0.5)), vnoise(p.mul(0.5).add(4.7))).sub(0.5).mul(1.2);
  const e1 = cellEdge(p.add(w), C.uTime.mul(0.9)), e2 = cellEdge(p.mul(1.6).add(w.yx).add(9.1), C.uTime.mul(1.2));
  const c1 = exp(e1.mul(-9)), c2 = exp(e2.mul(-9));
  return c1.mul(c2).mul(3).add(c1.add(c2).mul(0.25)).mul(exp(depth.mul(-0.12)));
};

// what the water hands to SSR (only while SSR is on: a material's MRT must match the pass's).
// normal.a = how strongly it reflects; sky = the sky it reflects, weighted the way SSRNode weights a hit
// (its Fresnel coefficient), so main.js can swap that sky for the reflected scene where a ray hits;
// sky.a = n·V, which turns SSR's hit distance into its distance from the surface plane (for its falloff).
function setReflectivity(mat, nWorld, V, refl) {
  const R0 = reflect(V.negate(), nWorld), coe = dot(V.negate(), R0).add(1).mul(0.5);
  const sky = skyColor(vec3(R0.x, abs(R0.y), R0.z)).mul(coe);
  mat.userData.mrtOn = mrt({
    normal: vec4(packNormalToRGB(cameraViewMatrix.mul(vec4(nWorld, 0)).xyz.normalize()), refl),
    sky: vec4(sky, max(dot(nWorld, V), 0.0)),
  });
  mat.mrtNode = C.ssr ? mat.userData.mrtOn : null;
}
export function setSSR(on, materials) {
  C.ssr = on;
  for (const m of materials) { m.mrtNode = on ? m.userData.mrtOn : null; m.needsUpdate = true; }
}

// the background swell (../swell.js) in TSL: height and its slope, (h, dh/dx, dh/dy)
const swellH = (xy, t) => {
  let h = float(0), g = vec2(0);
  for (const c of comps) {
    const p = dot(vec2(c.dx, c.dy), xy).mul(c.k).sub(t.mul(c.w)).add(c.ph);
    h = h.add(cos(p).mul(c.a));
    g = g.sub(vec2(c.dx, c.dy).mul(sin(p).mul(c.a * c.k)));
  }
  return [h, g];
};
const swellFade = (depth, xy) => {
  const d = abs(xy.sub(vec2(CENTER[0], CENTER[1])));
  return smoothstep(1.0, 7.0, depth).mul(float(1).sub(smoothstep(HALF - 900, HALF - 100, max(d.x, d.y))));
};

// ---- the FFT ocean's chop (WebGPU) ----
// F: its textures, tile sizes and the camera's patch (uPatch: centre x east, y north, half-width R; m)
let F = null;
export function setOceanFFT(fft) {
  F = fft ? { fft, L: fft.Ls, N: fft.N, uPatch: uniform(new THREE.Vector3(0, 0, 1)) } : null;
  return F;
}
// texture coordinates of xy in cascade c (half a texel over: texel i holds the point i L / N)
const fftUV = (xy, c) => xy.div(F.L[c]).add(0.5 / F.N);
// how much of the chop moves the surface at xy: all of it in the patch round the camera, fading out
// towards the patch's edge (where the coarser sea, which only takes its slopes, takes over), and
// none in water too shallow to hold it. main.js's chopWeight() is the same for the board.
const patchW = xy => {
  const d = abs(xy.sub(F.uPatch.xy)), e = max(d.x, d.y).div(F.uPatch.z);
  return float(1).sub(smoothstep(0.7, 0.95, e)).mul(smoothstep(0.3, 1.5, waterDepth(xy)));
};
// the chop's displacement at xy (three.js axes: east, up, south), cascades cs weighted ws; vertex stage
const fftDisp = (xy, cs, ws) => {
  let d = vec3(0);
  cs.forEach((c, i) => { const t = texture(F.fft.disp[c], fftUV(xy, c)).level(0); d = d.add(vec3(t.x, t.y, t.z.negate()).mul(ws[i])); });
  return d;
};
// the chop's slope (d height / d east, d height / d north), foreshortened where the chop bunches the
// surface sideways, and its whitecap foam; fragment stage (mipmapped, so distant water averages out)
const fftSurface = xy => {
  let h = vec2(0), j = vec2(0), cap = float(0);
  F.L.forEach((L, c) => {
    const sl = texture(F.fft.slope[c], fftUV(xy, c));
    h = h.add(sl.xy); j = j.add(sl.zw);
    if (c === 0) cap = texture(F.fft.disp[c], fftUV(xy, c)).w;
  });
  return { slope: h.div(max(j.add(1), vec2(0.25))), cap };
};
// whitecap foam as it looks: a solid core at the cap, broken into bubbly patches and holes towards
// its edges and its trail. The finest octave (about 8 cm) fades out where a pixel covers more than
// a few centimetres, so distant caps don't sparkle.
const capFoam = (cap, xy) => {
  const fw = length(fwidth(xy));
  const fine = float(1).sub(smoothstep(0.02, 0.06, fw));
  const n = vnoise(xy.mul(1.7)).mul(0.45).add(vnoise(xy.mul(5.3)).mul(0.3))
    .add(mix(float(0.125), vnoise(xy.mul(13.0)), fine).mul(0.25));
  const c = smoothstep(0.05, 0.85, cap);
  return smoothstep(float(0.62).sub(c.mul(0.45)), float(0.72).sub(c.mul(0.4)), n).mul(smoothstep(0.03, 0.2, cap));
};
// wind slicks: the smooth lanes that the ripples (../water.js) also had
const slickAt = xy => {
  const a = dot(xy, C.uCrest), b = dot(xy, C.uSeaDir);
  return smoothstep(0.45, 0.75, vnoise(vec2(a.mul(0.0035), b.mul(0.03)).add(vec2(0, C.uTime.mul(0.01)))));
};

// ---- the open sea ----
// inner = true: the detailed square round the reef, moving with the background swell. inner =
// false: a flat sheet to the horizon, cut away where the detailed square is. detail = true (with the
// FFT ocean): the dense patch round the camera, moved by the swell and the chop; the other two are
// cut away under it. All are cut away in the bands where a breaking wave's strip lies. The geometry
// must lie flat (x east, y up, z south) with no rotation on the mesh: main.js rotates the plane's
// geometry, not the mesh.
export function oceanMaterial(maxBands, inner, detail = false) {
  const m = new THREE.MeshBasicNodeMaterial({ fog: false });
  const uBands = uniformArray(Array.from({ length: maxBands }, () => new THREE.Vector4()), 'vec4');
  const uDir = uniform(new THREE.Vector2(1, 0)), uVRange = uniform(new THREE.Vector2(-1e9, 1e9));
  m.userData.u = { uBands, uDir, uVRange };
  const wBase = modelWorldMatrix.mul(vec4(positionLocal, 1)).xyz;
  let vGrad = vec2(0), vXY0 = null;
  if (inner) {
    const xy = vec2(wBase.x, wBase.z.negate());
    const [h, g] = swellH(xy, C.uTime);
    const f = swellFade(waterDepth(xy), xy);
    let p = positionLocal.add(vec3(0, h.mul(f), 0));
    if (detail && F) {
      // the chop: its long and middle waves everywhere in the patch, its ripples only close to the
      // camera, where the grid is fine enough to carry them
      const near = float(1).sub(smoothstep(6, 25, length(xy.sub(F.uPatch.xy))));
      p = p.add(fftDisp(xy, [0, 1, 2], [1, 1, near]).mul(patchW(xy)));
      vXY0 = varying(xy);
    }
    m.positionNode = p;
    vGrad = varying(g.mul(f));
  }
  const vW = varying(modelWorldMatrix.mul(vec4(m.positionNode || positionLocal, 1)).xyz);
  // built once, used by the colour and by what the water hands to SSR
  const xy = vec2(vW.x, vW.z.negate());
  const xy0 = vXY0 || xy;               // where the chop's textures are read: the point before the chop moved it
  const dist = length(cameraPosition.sub(vW));
  let g, foam = seaFoam(xy);
  if (F) {
    const fs = fftSurface(xy0);
    g = fs.slope.mul(float(1).sub(C.uSlicks.mul(0.5).mul(slickAt(xy)))).add(vGrad);
    foam = max(foam, capFoam(fs.cap, xy0));
  } else g = seaRipples(xy, dist).add(vGrad);
  const n = normalize(vec3(g.x.negate(), 1.0, g.y));
  const V = normalize(cameraPosition.sub(vW));
  const sh = shadeWater(n, V, waterBody(waterDepth(xy), V), foam, float(0), dist, roughAt(xy0));
  m.colorNode = Fn(() => {
    if (!inner) Discard(abs(xy.x.sub(CENTER[0])).lessThan(HALF - 2).and(abs(xy.y.sub(CENTER[1])).lessThan(HALF - 2)));
    if (F && !detail) { const d = abs(xy.sub(F.uPatch.xy)); Discard(max(d.x, d.y).lessThan(F.uPatch.z.mul(0.97))); }
    const u = dot(xy, uDir), v = dot(xy, vec2(uDir.y.negate(), uDir.x));
    const inV = v.greaterThan(uVRange.x).and(v.lessThan(uVRange.y));
    for (let i = 0; i < maxBands; i++) {
      const band = uBands.element(i);
      Discard(inV.and(band.z.greaterThan(0.5)).and(abs(u.sub(band.x)).lessThan(band.y)));
    }
    // from below (main.js draws both sides only while the eye is under water)
    return select(frontFacing, vec4(sh.rgb, 1), vec4(shadeUnder(n, V, foam), 1));
  })();
  setReflectivity(m, n, V, sh.a);
  return m;
}
// the open sea's materials: both sides while the eye is under water, only the top otherwise
export function setUnderwater(on, materials) {
  for (const m of materials) { const side = on ? THREE.DoubleSide : THREE.FrontSide; if (m.side !== side) { m.side = side; m.needsUpdate = true; } }
}

// ---- foam puffs: soft clumps of whitewater as camera-facing sprites (see ../water.js) ----
// Per sprite: position, size (m), alpha, which of the four pictures in the atlas, and a turn.
// Returns the mesh, its instanced arrays, uScale (pixels per metre at 1 m, in CSS pixels) and
// update(n) to send the first n sprites.
export function puffSprites(atlas, count) {
  const A = {
    pos: new THREE.InstancedBufferAttribute(new Float32Array(count * 3), 3), size: new THREE.InstancedBufferAttribute(new Float32Array(count), 1),
    alpha: new THREE.InstancedBufferAttribute(new Float32Array(count), 1), cell: new THREE.InstancedBufferAttribute(new Float32Array(count), 1),
    rot: new THREE.InstancedBufferAttribute(new Float32Array(count), 1),
  };
  for (const a of Object.values(A)) a.setUsage(THREE.DynamicDrawUsage);
  const uScale = uniform(500);
  const m = new THREE.PointsNodeMaterial({ transparent: true, depthWrite: false, sizeAttenuation: false, fog: false });
  const P = instancedDynamicBufferAttribute(A.pos), S = instancedDynamicBufferAttribute(A.size);
  const AL = instancedDynamicBufferAttribute(A.alpha), CE = instancedDynamicBufferAttribute(A.cell), RO = instancedDynamicBufferAttribute(A.rot);
  m.positionNode = P;
  const vz = modelViewMatrix.mul(vec4(P, 1)).z.negate();
  m.sizeNode = vec2(min(S.mul(uScale).div(max(vz, 0.1)), 900.0));
  const vDist = varying(vz), vRot = varying(RO), vCell = varying(CE), vAlpha = varying(AL);
  m.colorNode = Fn(() => {
    const c = uv().sub(0.5);
    const cs = cos(vRot), sn = sin(vRot);
    const r = vec2(cs.mul(c.x).sub(sn.mul(c.y)), sn.mul(c.x).add(cs.mul(c.y))).add(0.5);
    const inside = inRect(r);
    const cellXY = vec2(vCell.mod(2.0), floor(vCell.div(2.0)));
    const t = texture(atlas, cellXY.add(r).mul(0.5));
    const lit = mix(0.25, 1.0, uv().y).mul(t.r.mul(0.3).add(0.7));
    const col = C.uFoamTint.mul(C.uSkyZenith.mul(C.uAmbient).mul(1.1).add(C.uSunColor.mul(lit).mul(0.45))).mul(mix(0.8, 1.0, lit));
    const a = select(inside, t.a.mul(vAlpha), float(0));
    return vec4(mix(col, C.uFogColor, float(1).sub(exp(vDist.negate().mul(C.uFogDensity)))), a);
  })();
  const mesh = new THREE.Sprite(m);
  mesh.count = 0; mesh.frustumCulled = false;
  return { mesh, A, uScale, update(n) { mesh.count = n; for (const a of Object.values(A)) { a.needsUpdate = true; a.clearUpdateRanges?.(); } } };
}

// the picture for the puffs: four clumps in a 2 x 2 atlas (as ../water.js)
export function puffAtlas(size = 512) {
  const cv = document.createElement('canvas'); cv.width = cv.height = size;
  const g = cv.getContext('2d'), h = size / 2;
  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const lump = document.createElement('canvas'); lump.width = lump.height = size;
  const lg = lump.getContext('2d');
  for (let cell = 0; cell < 4; cell++) {
    const ox = (cell % 2) * h, oy = Math.floor(cell / 2) * h, cx = ox + h / 2, cy = oy + h * 0.55;
    for (let i = 0; i < 14; i++) {
      const a = rnd() * 6.283, d = rnd() * h * 0.2, r = h * (0.12 + rnd() * 0.16);
      const x = cx + Math.cos(a) * d * 1.3, y = cy + Math.sin(a) * d - rnd() * h * 0.08;
      const gr = g.createRadialGradient(x, y, 0, x, y, r);
      gr.addColorStop(0, 'rgba(255,255,255,0.9)'); gr.addColorStop(0.6, 'rgba(255,255,255,0.5)'); gr.addColorStop(1, 'rgba(255,255,255,0)');
      g.fillStyle = gr; g.fillRect(ox, oy, h, h);
    }
    for (let i = 0; i < 10; i++) {
      const x = cx + (rnd() - 0.5) * h * 0.5, y = cy + (rnd() - 0.6) * h * 0.4, r = h * (0.05 + rnd() * 0.08);
      const gr = lg.createRadialGradient(x, y, 0, x, y, r);
      gr.addColorStop(0, 'rgba(255,255,255,1)'); gr.addColorStop(1, 'rgba(255,255,255,0)');
      lg.fillStyle = gr; lg.fillRect(ox, oy, h, h);
    }
  }
  const img = g.getImageData(0, 0, size, size), lu = lg.getImageData(0, 0, size, size).data, d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const a = d[i + 3] / 255, n = 0.15 + 0.7 * rnd();
    const t = Math.min(1, Math.max(0, (a - n + 0.2) / 0.25));
    d[i + 3] = 255 * t * t * (3 - 2 * t) * Math.min(1, a * 2.2);
    const b = 150 + 105 * Math.min(1, lu[i + 3] / 255);
    d[i] = d[i + 1] = d[i + 2] = b;
  }
  g.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.NoColorSpace;
  return tex;
}

// ---- simple particles (spray, mist, the rail's spray, droplets in the air): sprites with a
// colour and alpha each, sized in metres like PointsMaterial with size attenuation ----
export function sprayPoints(count, size, map, opts = {}) {
  const pos = new THREE.InstancedBufferAttribute(new Float32Array(count * 3), 3).setUsage(THREE.DynamicDrawUsage);
  const col = opts.color ? null : new THREE.InstancedBufferAttribute(new Float32Array(count * 4), 4).setUsage(THREE.DynamicDrawUsage);
  const m = new THREE.PointsNodeMaterial({ transparent: true, depthWrite: false, sizeAttenuation: true, size, fog: true });
  m.positionNode = instancedDynamicBufferAttribute(pos);
  const tex = texture(map, uv());
  if (col) {
    const c = instancedDynamicBufferAttribute(col);
    m.colorNode = vec4(c.rgb.mul(tex.rgb), 1);
    m.opacityNode = c.a.mul(tex.a).mul(materialOpacity);
  } else {
    m.color = new THREE.Color(opts.color);
    m.colorNode = vec4(vec3(m.color.r, m.color.g, m.color.b).mul(tex.rgb), 1);
    m.opacityNode = tex.a.mul(materialOpacity);
  }
  const mesh = new THREE.Sprite(m);
  mesh.count = count; mesh.frustumCulled = false;
  return { mesh, material: m, pos: pos.array, col: col && col.array, setCount(n) { mesh.count = n; }, update() { pos.needsUpdate = true; if (col) col.needsUpdate = true; } };
}

// ---- the breaking waves ----
export function waveMaterial() {
  const m = new THREE.MeshBasicNodeMaterial({ side: THREE.DoubleSide, fog: false, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 });
  const aFoam = attribute('foam', 'float'), aThin = attribute('thin', 'float'), aFx = attribute('fx', 'vec2');
  // vertex: whitewater churns, lumps that boil and roll, bigger where the foam is thick
  const hash3 = Fn(([p]) => {
    const p3 = fract(p.mul(0.1031)).toVar();
    p3.addAssign(dot(p3, p3.zyx.add(31.32)));
    return fract(p3.x.add(p3.y).mul(p3.z));
  });
  const vnoise3 = Fn(([p]) => {
    const i = floor(p), f = fract(p), u = f.mul(f).mul(f.mul(-2).add(3));
    const h = (x, y, z) => hash3(i.add(vec3(x, y, z)));
    return mix(mix(mix(h(0, 0, 0), h(1, 0, 0), u.x), mix(h(0, 1, 0), h(1, 1, 0), u.x), u.y),
               mix(mix(h(0, 0, 1), h(1, 0, 1), u.x), mix(h(0, 1, 1), h(1, 1, 1), u.x), u.y), u.z);
  });
  const w0 = positionLocal;   // the strips are built in world coordinates (the mesh is not moved)
  const churn = vnoise3(vec3(w0.xz.mul(0.12), C.uTime.mul(0.9))).mul(0.65).add(vnoise3(vec3(w0.xz.mul(0.35), C.uTime.mul(1.7).add(3.0))).mul(0.35));
  const amt = smoothstep(0.25, 0.9, aFoam);
  let pos = positionLocal.add(normalLocal.mul(churn.sub(0.35).mul(1.6).mul(amt)));
  let vXY0 = null;
  if (F) {
    // the FFT chop on the strip's flat water (within 0.4-2 m of the background sea's height), so it
    // meets the open sea's chop at the strip's edges; main.js's surface() does the same for the board
    const xy0 = vec2(w0.x, w0.z.negate());
    const sw = swellH(xy0, C.uTime)[0].mul(swellFade(waterDepth(xy0), xy0));
    const flat = float(1).sub(smoothstep(0.4, 2.0, abs(w0.y.sub(C.uSea).sub(sw))));
    pos = pos.add(fftDisp(xy0, [0, 1], [1, 1]).mul(patchW(xy0).mul(flat)));
    vXY0 = varying(xy0);
  }
  m.positionNode = pos;
  const vW = varying(m.positionNode), vN = varying(normalLocal), vFoam = varying(aFoam), vThin = varying(aThin);
  const vChurn = varying(churn.mul(amt)), vFx = varying(aFx);

  // fragment, as ../water.js waveMaterial
  const xy = vec2(vW.x, vW.z.negate());
  const along = dot(xy, C.uCrest), across = dot(xy, vec2(C.uCrest.y, C.uCrest.x.negate())), up = vW.y.sub(C.uSea);
  // the lace's pattern space: cells about 4 m along the wave and 3 m up the face (they were 11 m by 5 m,
  // which drew a coarse network of cracks)
  const lp = vec2(along.mul(0.24), up.mul(0.3).add(dot(xy, vec2(C.uCrest.y.negate(), C.uCrest.x)).mul(0.1)));
  const lfw = length(fwidth(lp));                 // the lace's size on screen (made a variable before the branch, below)
  const V = normalize(cameraPosition.sub(vW));
  const gN = normalize(vN);
  const fs = F ? fftSurface(vXY0) : null;
  const nOut = Fn(() => {
    const n = select(frontFacing, normalize(vN), normalize(vN).negate()).toVar();
    n.assign(select(dot(n, V).lessThan(0), n.negate(), n));
    const rough = float(0.12).add(smoothstep(0.3, 0.9, vFoam).mul(0.5)).toVar();
    const onFlat = float(1).sub(smoothstep(0.5, 3.0, up));
    const slick = smoothstep(0.45, 0.75, vnoise(vec2(along.mul(0.0035), across.mul(0.03)).add(vec2(0, C.uTime.mul(0.01)))));
    rough.mulAssign(float(1).sub(C.uSlicks.mul(0.8).mul(slick).mul(onFlat).mul(float(1).sub(smoothstep(0.1, 0.4, vFoam)))));
    const q = vec2(along.mul(0.35).div(C.uStreak), across.mul(0.35).add(up.mul(0.4))).add(vec2(C.uTime.mul(0.1), C.uTime.mul(0.6)));
    const rx = vnoise(q).sub(0.5).toVar(), rz = vnoise(q.add(vec2(17.3, 5.1))).sub(0.5).toVar();
    // close to the camera, finer and stronger chop
    const near = exp(length(cameraPosition.sub(vW)).negate().div(25.0)).mul(float(1).sub(smoothstep(0.3, 0.8, vFoam)));
    const q2 = q.mul(3.7).add(vec2(5.3, 1.7));
    rx.addAssign(near.mul(1.3).mul(vnoise(q2).sub(0.5))); rz.addAssign(near.mul(1.3).mul(vnoise(q2.add(vec2(9.1, 3.7))).sub(0.5)));
    rough.mulAssign(near.mul(0.8).add(1));
    n.assign(normalize(n.add(vec3(rx, 0, rz).mul(rough))));
    // the strip's flat water is drawn as the open sea is
    const gUp = select(gN.y.lessThan(0), gN.negate(), gN);
    const flatW = smoothstep(0.975, 0.997, gUp.y).mul(float(1).sub(smoothstep(0.05, 0.3, vFoam)));
    let gs;
    if (F) {
      gs = fs.slope.mul(float(1).sub(C.uSlicks.mul(0.5).mul(slickAt(xy))));
      // the chop carries on up the face, fading where the foam takes over
      n.assign(normalize(n.add(vec3(gs.x.negate(), 0, gs.y).mul(float(0.6).mul(float(1).sub(smoothstep(0.2, 0.6, vFoam)))))));
    } else gs = seaRipples(xy, length(cameraPosition.sub(vW)));
    n.assign(normalize(mix(n, normalize(gUp.add(vec3(gs.x.negate(), 0, gs.y))), flatW)));
    return n;
  })();
  m.colorNode = Fn(() => {
    const dist = length(cameraPosition.sub(vW));
    const f = smoothstep(0.12, 0.8, vFoam.mul(vnoise(xy.mul(0.22).add(vec2(0, vW.y.mul(0.3))).add(C.uTime.mul(0.2))).mul(0.8).add(0.6))).toVar();
    const gUp = select(gN.y.lessThan(0), gN.negate(), gN);
    const flatW = smoothstep(0.975, 0.997, gUp.y).mul(float(1).sub(smoothstep(0.05, 0.3, vFoam)));
    f.assign(mix(f, max(f, F ? max(seaFoam(xy), capFoam(fs.cap, vXY0)) : seaFoam(xy)), flatW));
    // the lip's falling curtain
    // (its streaks wander sideways as they fall, so they don't line up as even bars)
    const alongW = along.add(vnoise(vec2(up.mul(0.18).add(C.uTime.mul(0.9)), along.mul(0.25))).sub(0.5).mul(2.2));
    const s1 = vnoise(vec2(alongW.mul(1.1), up.mul(0.07).add(C.uTime.mul(1.6))));
    const s2 = vnoise(vec2(alongW.mul(2.9).add(11.0), up.mul(0.12).add(C.uTime.mul(2.3))));
    const streak = smoothstep(0.6, 0.88, s1.mul(0.6).add(s2.mul(0.4))).mul(vnoise(vec2(alongW.mul(0.35), up.mul(0.15).add(C.uTime.mul(0.7)))).mul(0.6).add(0.4));
    const curtain = clamp(vFx.y.mul(C.uCurtain), 0, 1);
    f.assign(max(f, streak.mul(curtain).mul(0.8)));
    // foam lace on the face near the curl
    const laceAmt = clamp(vFx.x.mul(C.uLace), 0, 1).mul(float(1).sub(smoothstep(0.5, 0.9, vFoam)));
    // TSL writes a node's code where it is first used: toVar() here keeps the derivative out of the branch
    const fw = lfw.toVar();
    If(laceAmt.greaterThan(0.01), () => {
      const ln = lace(lp.add(vec2(0, C.uTime.mul(0.05))), C.uTime.mul(0.25), laceAmt.mul(0.02).add(0.018), fw);
      f.assign(max(f, ln.mul(laceAmt).mul(0.6)));
    });
    // up the face, the water column is the face's height over the seabed: looking into it shows no seabed
    const wd = waterDepth(xy);
    const body = waterBody(wd, V, wd.add(max(up, 0).mul(3))).mul(mix(1.0, C.uFaceLift, smoothstep(0.0, 14.0, up)));
    const thinMore = vThin.mul(curtain.mul(float(1).sub(streak)).mul(0.6).add(1));
    const sh = shadeWater(nOut, V, body, f, thinMore, dist, F ? roughAt(vXY0) : float(0));
    const col = sh.rgb.mul(mix(1.0, vChurn.div(max(smoothstep(0.25, 0.9, vFoam), 0.05)).mul(0.5).add(0.72), f));
    if (new URLSearchParams(location.search).get('debug') === 'f') return vec4(f, laceAmt, fw.mul(10), 1);
    // from under water: the wave's underside, lit through it, whitewater bright
    const nUp = select(gN.y.lessThan(0), gN.negate(), gN);
    return select(C.uUnder.greaterThan(0.5), vec4(shadeUnder(nUp, V, f), 1), vec4(col, 1));
  })();
  const DBG = new URLSearchParams(location.search).get('debug');
  if (DBG === 'fx') m.colorNode = vec4(vFx.x, vFoam, vFx.y, 1);
  if (DBG === 'lace') m.colorNode = Fn(() => { const fw = lfw.toVar(); return vec4(fw.mul(10), lace(lp, C.uTime.mul(0.25), float(0.05), fw), 0, 1); })();
  setReflectivity(m, nOut, V, Fn(() => {
    const fres = pow(float(1).sub(max(dot(nOut, V), 0)), 5).mul(0.98).add(0.02);
    return fres.mul(float(1).sub(smoothstep(0.15, 0.6, vFoam)));
  })());
  return m;
}
