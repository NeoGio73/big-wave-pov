// Mavericks wave prototype: one set of the 11 December 2015 swell breaking on the real reef.
// Local frame: origin at Mavericks as published (37.4915 N, 122.5083 W); x east, y north (metres).
// three.js: X = x, Y = up, Z = -y.
//
// THE WEBGPU VERSION. The same game as ../main.js (the physics, the waves, the surfer, the cameras,
// the controller and the sound are the same files, loaded from the folder above), drawn with
// three.js r187's WebGPURenderer: WebGPU where the browser has it, WebGL 2 where it does not. The
// water is TSL (webgpu/water.js). On the High and Ultra tiers screen-space reflections (SSR) mirror
// the scene in the water, the wave's face and the lip included, and bloom softens the sun's glint.
// The graphics tier is chosen as in Daughter (CHM1025/daughter): a short measurement once the
// scene is up, a step up or down from it, and a step down later if frames run slow.
// Address options as ../main.js, plus ?tier=ultra|high|medium|low (no measuring) and ?webgl;
// for tuning, ?debug=fx|lace|f (the wave's foam) and ?ssrdbg=d|rgb|sky|a (the reflections).
import * as THREE from 'three/webgpu';
import { pass, mrt, output, normalView, vec4, vec3, vec2, float, packNormalToRGB, unpackRGBToNormal, sample, renderOutput, uniform, step, clamp, max, smoothstep, mix, exp, sin, uv, positionWorld, perspectiveDepthToViewZ, Fn, If } from 'three/tsl';
import { SkyMesh } from 'three/addons/objects/SkyMesh.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { ssr } from 'three/addons/tsl/display/SSRNode.js';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import { fxaa } from 'three/addons/tsl/display/FXAANode.js';
import { Breaker, LIP, LIP_TIP, CREST, NP, setStripHalfWidth, SHAPE, setLipShape } from '../breaker.js?v=pov1';
import { common, oceanMaterial, waveMaterial, PALETTE, puffSprites, puffAtlas, sprayPoints, setSSR, setOceanFFT, setUnderwater, caustics } from './water.js?v=gpu5';
import { OceanFFT } from './ocean-fft.js?v=fft2';
import { upgradeRider } from '../surfer.js?v=pov1';
import * as Swell from '../swell.js?v=pov1';
import { Board, buildRider } from '../rider.js?v=pov1';
import { Sound } from '../sound.js?v=pov1';
import { buildLandmarks } from '../landmarks.js?v=pov1';
import { Haptics } from '../haptics.js?v=pov1';

const $ = id => document.getElementById(id);
const smooth = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

// the spot: ?spot=teahupoo (its data in data/teahupoo/); none: Mavericks, in data/
// the day: ?day=2017-01-21 (one of that spot's days.json); the default is its wave.json
const SPOT = (new URLSearchParams(location.search).get('spot') || '').replace(/[^a-z]/g, '');
const DAY = new URLSearchParams(location.search).get('day');
const D = SPOT ? `../data/${SPOT}/` : '../data/';
const [wave, tmeta, tbuf, dayList] = await Promise.all([
  fetch(DAY && /^[0-9-]+$/.test(DAY) ? `${D}days/${DAY}.json?v=pov1` : `${D}wave.json?v=pov1`).then(r => r.ok ? r.json() : fetch(`${D}wave.json?v=pov1`).then(q => q.json())),
  fetch(`${D}terrain.json?v=pov1`).then(r => r.json()),
  fetch(`${D}terrain.bin?v=pov1`).then(r => r.arrayBuffer()),
  fetch(`${D}days.json?v=pov1`).then(r => r.json()).catch(() => []),
]);
// how the break is laid out; Mavericks' values (below) when the spot's data leaves them out
const BRK = wave.break || {};
// how far each wave's strip reaches either side of its crest (160 m at Mavericks)
const STRIP = BRK.strip_half_m ?? 160; setStripHalfWidth(STRIP);
// the lip's shape and timing (breaker.js SHAPE, LIP); Mavericks' when the spot gives none
setLipShape(BRK.lip || {});
const terr = new Float32Array(tbuf);
const SEA = wave.tide_m_navd88;                         // water level, m above NAVD88

// ---- numbers from the wave model and the descriptions of the break ----
const C = wave.set_wave.speed_m_s;                      // how fast a breaking wave travels
const T = wave.buoy.period_s;
const HSET = wave.set_wave.height_m;
const NSET = 4;                                         // at most four waves in a set (one strip each)
const A = THREE.MathUtils.degToRad(wave.travel_deg_ccw_from_east);
// HAND: 1 a right-hander (Mavericks), -1 a left (Teahupo'o). The code calls the way the wall runs
// "south" (v falling): NRM points against the wall, so for a left it is turned round, and the
// peel, the camera and the assist all follow the wall whichever way it goes.
const HAND = BRK.hand ?? 1;
const DIR = [Math.cos(A), Math.sin(A)], NRM = [-Math.sin(A) * HAND, Math.cos(A) * HAND];
// the takeoff ("the Corner"): the north end of the model's break line on the 2015 run, 67 m east and
// 45 m north of the published spot. It is a place on the reef, so on other days (swells from other
// directions) it stays there and only the wave's frame turns round it.
const CORNER = BRK.corner ?? [67.2, 44.5];
const U_PK = CORNER[0] * DIR[0] + CORNER[1] * DIR[1], V_PK = CORNER[0] * NRM[0] + CORNER[1] * NRM[1];
const DUDV = BRK.du_dv ?? 2.0;                          // the break point runs 1 m along the crest per 2 m the wave travels
const WALL = BRK.wall_m ?? 220;                         // metres of wall before the channel
const LEFT = BRK.back_m ?? 90;                          // the short break the other way from the takeoff
const U0 = -460, U_END = 1300;
const PEEL = C / DUDV;

// ---- terrain lookups ----
function elev(x, y) {                                   // m above NAVD88
  const fx = (x - tmeta.x0) / tmeta.cell, fy = (y - tmeta.y0) / tmeta.cell;
  if (fx < 0 || fy < 0 || fx >= tmeta.nx - 1 || fy >= tmeta.ny - 1) return -60;
  const i = Math.floor(fx), j = Math.floor(fy), a = fx - i, b = fy - j, n = tmeta.nx;
  return terr[j * n + i] * (1 - a) * (1 - b) + terr[j * n + i + 1] * a * (1 - b) +
         terr[(j + 1) * n + i] * (1 - a) * b + terr[(j + 1) * n + i + 1] * a * b;
}
const toXY = (u, v) => [DIR[0] * u + NRM[0] * v, DIR[1] * u + NRM[1] * v];
const W3 = (x, y, h) => new THREE.Vector3(x, h, -y);

// ---- renderer, scene, sky ----
let renderer;
try {
  renderer = new THREE.WebGPURenderer({ antialias: false, forceWebGL: new URLSearchParams(location.search).has('webgl'), powerPreference: 'high-performance' });
  await renderer.init();
} catch (e) {
  console.error(e);
  $('loading').innerHTML = '<p style="max-width:30em;text-align:center">This browser cannot run the WebGPU version (it needs WebGPU or WebGL 2). <a href="../" style="color:#7fe3f5">Play the original version</a>.</p>';
  throw e;
}
const isWebGPU = !!renderer.backend.isWebGPUBackend, backendName = isWebGPU ? 'WebGPU' : 'WebGL 2';
// The FFT ocean (ocean-fft.js, WebGPU only): the wind chop on top of the swell. The wind is chosen,
// not measured (the buoys' wind records for these mornings were not to hand): a 6 m/s breeze, from
// the north-west over 50 km at Mavericks and with the trade wind from the east-south-east over
// 100 km at Teahupo'o. ?wind=speed,from[,fetch km] changes it; ?fft=0 turns it off (the noise
// ripples of the WebGL version come back).
const qsF = new URLSearchParams(location.search);
const SEA_STATE = { teahupoo: { U: 6, fetch: 100e3, fromDeg: 120 } }[SPOT] || { U: 6, fetch: 50e3, fromDeg: 300 };
{ const w = (qsF.get('wind') || '').split(',').map(Number); if (w[0] > 0) SEA_STATE.U = w[0]; if (w.length > 1 && isFinite(w[1])) SEA_STATE.fromDeg = w[1]; if (w[2] > 0) SEA_STATE.fetch = w[2] * 1000; }
const fft = isWebGPU && qsF.get('fft') !== '0' ? new OceanFFT(renderer, SEA_STATE, { N: +qsF.get('fftn') || 256 }) : null;
const FFTP = setOceanFFT(fft);
if (fft) {
  // the slopes no pixel can draw: each cascade's when its waves are smaller than the pixel, and always
  // the ripples shorter than the FFT's (15 cm): Cox and Munk's measured slope variance for this wind,
  // 0.003 + 0.00512 U, less what the FFT resolves, halved to keep some sparkle in the glint
  const sv = fft.slopeVar, total = sv.reduce((a, b) => a + b, 0);
  common.uRough0.value = Math.max(0.002, 0.5 * (0.003 + 0.00512 * SEA_STATE.U - total));
  common.uSV.value.set(...sv); common.uBandLo.value.set(...fft.bands.map(b => b[0])); common.uBandHi.value.set(...fft.bands.map(b => b[1]));
}
// The water's colour over the seabed: its extinction per metre for red, green and blue, and the
// seabed's colour (chosen to match published underwater photographs, not measured): greener coastal
// water over dark rock at Mavericks; clear tropical water over pale coral and sand at Teahupo'o.
const WATER = { teahupoo: { bed: [0.42, 0.40, 0.31], sigma: [0.35, 0.065, 0.045] } }[SPOT] || { bed: [0.09, 0.1, 0.08], sigma: [0.45, 0.12, 0.13] };
common.uBed.value.setRGB(...WATER.bed); common.uSigma.value.set(...WATER.sigma);
const coarse = matchMedia('(pointer: coarse)').matches;
// Graphics tiers, as in Daughter: resolution, how much spray and foam (fx), SSR and bloom.
// Ultra and High only where WebGPU runs; WebGL 2 tops out at Medium.
const TIERS = {
  ultra: { label: 'Ultra', scale: 1, minScale: 0.8, maxDpr: 2, fx: 1, ssr: { quality: 0.6, res: 1 }, bloom: { strength: 0.18, radius: 0.4, threshold: 4.0, res: 0.5 }, aa: 'fxaa' },
  high: { label: 'High', scale: 1, minScale: 0.8, maxDpr: 1.5, fx: 1, ssr: { quality: 0.4, res: 0.5 }, bloom: { strength: 0.18, radius: 0.4, threshold: 4.0, res: 0.5 }, aa: 'fxaa' },
  medium: { label: 'Medium', scale: 0.85, minScale: 0.75, maxDpr: 1.25, fx: 0.65, ssr: null, bloom: { strength: 0.18, radius: 0.4, threshold: 4.0, res: 0.5 }, aa: 'fxaa' },
  low: { label: 'Low', scale: 0.6, minScale: 0.5, maxDpr: 1, fx: 0.35, ssr: null, bloom: null, aa: null },
};
const ORDER = ['low', 'medium', 'high', 'ultra'];
const Q = { tier: null, auto: true, fx: 1, scale: 1, fps: null };
// tone mapping: ?tone=aces|agx|neutral and ?exposure= to compare (the default is set below)
{
  const qs = new URLSearchParams(location.search), TM = { aces: THREE.ACESFilmicToneMapping, agx: THREE.AgXToneMapping, neutral: THREE.NeutralToneMapping };
  const tone = TM[qs.get('tone')] ? qs.get('tone') : 'aces';
  renderer.toneMapping = TM[tone];
  renderer.toneMappingExposure = +qs.get('exposure') || { aces: 0.55, agx: 1.0, neutral: 0.7 }[tone];
}
document.body.appendChild(renderer.domElement);
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(55, innerWidth / innerHeight, 0.3, 30000);

const el = THREE.MathUtils.degToRad(wave.sun.elevation_deg), az = THREE.MathUtils.degToRad(wave.sun.azimuth_deg);
const sunDir = new THREE.Vector3(Math.sin(az) * Math.cos(el), Math.sin(el), -Math.cos(az) * Math.cos(el));
common.uSunDir.value.copy(sunDir);
// the spot's own look (wave.look): water colours and light, over the palette in water.js
const LOOK = wave.look || {}, HZ = { ...PALETTE.haze, ...(LOOK.haze || {}) };
const setC = (u, c) => { if (c) u.value.setRGB(c[0], c[1], c[2]); };
setC(common.uDeep, LOOK.deep); setC(common.uShallow, LOOK.shallow); setC(common.uGlow, LOOK.glow);
if (LOOK.faceLift) common.uFaceLift.value = LOOK.faceLift;
setC(common.uSkyZenith, HZ.skyZenith); setC(common.uSkyHorizon, HZ.skyHorizon); setC(common.uFogColor, HZ.fogColor);
common.uFogDensity.value = HZ.fogDensity; common.uAmbient.value = HZ.ambient; common.uGlint.value = HZ.glint; common.uSheen.value = HZ.sheen;
common.uSea.value = SEA;

// the sky (three.js's TSL SkyMesh, its clouds turned off to match the original), and the same sky
// as the light reflected off the cliffs, rocks and surfer
const skySet = k => { k.turbidity.value = HZ.turbidity; k.rayleigh.value = HZ.rayleigh; k.mieCoefficient.value = HZ.mie; k.mieDirectionalG.value = 0.8; k.sunPosition.value.copy(sunDir); if (k.cloudCoverage) k.cloudCoverage.value = 0; };
const sky = new SkyMesh(); sky.scale.setScalar(20000); skySet(sky); scene.add(sky);
const pmrem = new THREE.PMREMGenerator(renderer);
const skyScene = new THREE.Scene(); const sky2 = new SkyMesh(); sky2.scale.setScalar(1000); skySet(sky2); skyScene.add(sky2);
scene.environment = pmrem.fromScene(skyScene, 0, 0.1, 2000).texture;

const sun = new THREE.DirectionalLight(0xffe2c4, 2.2); sun.position.copy(sunDir).multiplyScalar(1000); scene.add(sun);
scene.add(new THREE.HemisphereLight(0x9ab8d8, 0x4a4030, 0.6));
// the same haze over the cliffs, rocks and surfer as over the water (the sky dome stays clear of it)
scene.fog = new THREE.FogExp2(common.uFogColor.value.clone(), HZ.fogDensity);

// ---- terrain: land and rocks (the seabed is under the opaque sea) ----
{
  const S = 2, nx = Math.floor((tmeta.nx - 1) / S) + 1, ny = Math.floor((tmeta.ny - 1) / S) + 1;
  const pos = new Float32Array(nx * ny * 3), col = new Float32Array(nx * ny * 3);
  // the land's colours: Mavericks' dry bluffs, or the spot's own (wave.look.land)
  const LC = LOOK.land || {}, col3 = (a, d) => new THREE.Color(...(a || d));
  const cSand = col3(LC.sand, [0.62, 0.55, 0.42]), cRock = col3(LC.rock, [0.32, 0.29, 0.25]),
        cScrub = col3(LC.scrub, [0.36, 0.38, 0.22]), cWet = col3(LC.wet, [0.18, 0.16, 0.13]), c = new THREE.Color();
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const x = tmeta.x0 + i * S * tmeta.cell, y = tmeta.y0 + j * S * tmeta.cell, z = terr[(j * S) * tmeta.nx + i * S];
    const k = j * nx + i; pos[3 * k] = x; pos[3 * k + 1] = Math.max(z, SEA - 30); pos[3 * k + 2] = -y;
    const dzx = elev(x + 6, y) - elev(x - 6, y), dzy = elev(x, y + 6) - elev(x, y - 6);
    const slope = Math.hypot(dzx, dzy) / 12;
    const above = z - SEA;
    if (above < -1.5) c.setRGB(...WATER.bed);              // the seabed (seen from under water)
    else if (above < 0.8) c.copy(cWet);
    else if (slope > 0.7) c.copy(cRock);
    else if (above < 4 && slope < 0.25) c.copy(cSand);
    else c.copy(cScrub).lerp(cRock, smooth(0.35, 0.7, slope));
    c.multiplyScalar(0.9 + 0.2 * Math.sin(x * 0.37 + y * 0.21) * Math.sin(y * 0.13));
    col[3 * k] = c.r; col[3 * k + 1] = c.g; col[3 * k + 2] = c.b;
  }
  const idx = [];
  for (let j = 0; j + 1 < ny; j++) for (let i = 0; i + 1 < nx; i++) {
    const a = j * nx + i, b = a + 1, c2 = a + nx, d = c2 + 1; idx.push(a, b, c2, b, d, c2);   // faces up (north is -z)
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3)); g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  g.setIndex(idx); g.computeVertexNormals();
  // under water, the sun's caustics play over the seabed and the rocks (only seen with the eye under water:
  // from above, the sea is opaque)
  const tm = new THREE.MeshStandardNodeMaterial({ vertexColors: true, roughness: 0.95, envMapIntensity: 0.5 });
  const sub = float(SEA).sub(positionWorld.y);
  tm.emissiveNode = Fn(() => {
    const e = vec3(0).toVar();
    If(common.uUnder.greaterThan(0.01).and(sub.greaterThan(0.2)), () => {   // skipped above water (the seabed is hidden)
      e.assign(common.uSunColor.mul(caustics(vec2(positionWorld.x, positionWorld.z.negate()), sub).mul(smoothstep(0.2, 1.0, sub)).mul(common.uSunDir.y.max(0).mul(0.35))));
    });
    return e;
  })();
  scene.add(new THREE.Mesh(g, tm));
}

// ---- the rocks inside the break and the station on Pillar Point (landmarks.js) ----
const marks = SPOT ? { wash() {} } : buildLandmarks(scene, { elev, W3, sea: SEA });   // Mavericks' own rocks

// ---- depth and foam maps for the water shaders ----
{
  const n = 512, data = new Uint8Array(n * n);
  const x0 = tmeta.x0, y0 = tmeta.y0, w = (tmeta.nx - 1) * tmeta.cell, h = (tmeta.ny - 1) * tmeta.cell;
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const d = SEA - elev(x0 + (i + 0.5) / n * w, y0 + (j + 0.5) / n * h);
    data[j * n + i] = Math.max(0, Math.min(255, Math.round(d / 40 * 255)));
  }
  const tex = new THREE.DataTexture(data, n, n, THREE.RedFormat); tex.magFilter = tex.minFilter = THREE.LinearFilter; tex.needsUpdate = true;
  common.uDepth.value = tex; common.uDepthRect.value.set(x0, y0, w, h);
}
const FOAM = { n: 512, x0: -900, y0: -1300, size: 2000 };
FOAM.f = new Float32Array(FOAM.n * FOAM.n); FOAM.b = new Uint8Array(FOAM.n * FOAM.n);
FOAM.tex = new THREE.DataTexture(FOAM.b, FOAM.n, FOAM.n, THREE.RedFormat);
FOAM.tex.magFilter = FOAM.tex.minFilter = THREE.LinearFilter; FOAM.tex.needsUpdate = true;
common.uFoam.value = FOAM.tex; common.uFoamRect.value.set(FOAM.x0, FOAM.y0, FOAM.size, FOAM.size);
function stamp(x, y, amount, r = 2) {
  const s = FOAM.n / FOAM.size, ci = Math.round((x - FOAM.x0) * s), cj = Math.round((y - FOAM.y0) * s);
  for (let j = cj - r; j <= cj + r; j++) for (let i = ci - r; i <= ci + r; i++) {
    if (i < 0 || j < 0 || i >= FOAM.n || j >= FOAM.n) continue;
    const k = j * FOAM.n + i; if (FOAM.f[k] < amount) FOAM.f[k] = amount;
  }
}

// ---- the sea and the set ----
// the detailed sea round the reef (moves with the background swell) and a flat sheet beyond it
// (the planes' geometry is laid flat, not the meshes turned: water.js moves the vertices in world height)
const oceanNear = new THREE.Mesh(new THREE.PlaneGeometry(2 * Swell.HALF, 2 * Swell.HALF, 560, 560).rotateX(-Math.PI / 2), oceanMaterial(NSET, true));
oceanNear.position.set(Swell.CENTER[0], SEA, -Swell.CENTER[1]);
oceanNear.frustumCulled = false; scene.add(oceanNear);
const ocean = new THREE.Mesh(new THREE.PlaneGeometry(40000, 40000).rotateX(-Math.PI / 2), oceanMaterial(NSET, false));
ocean.position.y = SEA; scene.add(ocean);
// With the FFT ocean, a dense patch of sea follows the camera, 400 m across, its grid finest under
// the camera (about 0.15 m 1 m away) and coarsest at its edge (2 m): the chop moves it, and only
// slopes the coarser sea round it. It moves in 2 m steps, so its vertices keep their places on the
// sea between steps.
const PATCH = { R: 200, S: 400, snap: 2 };
function patchGeometry(R, S) {
  const g = new THREE.BufferGeometry(), n = S + 1, pos = new Float32Array(n * n * 3), idx = new Uint32Array(S * S * 6);
  const f = u => Math.sign(u) * u * u * R;
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) { const k = 3 * (j * n + i); pos[k] = f(2 * i / S - 1); pos[k + 2] = f(2 * j / S - 1); }
  let q = 0;
  for (let j = 0; j < S; j++) for (let i = 0; i < S; i++) { const a = j * n + i, b = a + 1, c = a + n, d = c + 1; idx.set([a, c, b, b, c, d], q); q += 6; }
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3)); g.setIndex(new THREE.BufferAttribute(idx, 1));
  return g;
}
let oceanDetail = null;
if (fft) {
  oceanDetail = new THREE.Mesh(patchGeometry(PATCH.R, PATCH.S), oceanMaterial(NSET, true, true));
  oceanDetail.frustumCulled = false; oceanDetail.position.y = SEA; scene.add(oceanDetail);
  FFTP.uPatch.value.z = PATCH.R;
}
const oceans = oceanDetail ? [ocean, oceanNear, oceanDetail] : [ocean, oceanNear];
// the patch to the camera and the chop to time t, before each frame is drawn
let fftT = -1;
let underOn = false;
function updateOcean(t, dt) {
  // the eye under water: how deep below the surface over it (the surface as the board feels it)
  const cx0 = camera.position.x, cy0 = -camera.position.z;
  const depth = SEA + surface(cx0, cy0) - camera.position.y;
  const target = depth > 0.03 ? 1 : 0;
  common.uUnder.value += (target - common.uUnder.value) * Math.min(1, (dt > 0 ? dt : 0.016) * 12);
  common.uCamDepth.value = Math.max(depth, 0);
  if ((target === 1) !== underOn) { underOn = target === 1; setUnderwater(underOn, oceans.map(o => o.material)); }
  uNear.value = camera.near; uFar.value = camera.far;
  if (!fft) return;
  const cx = Math.round(camera.position.x / PATCH.snap) * PATCH.snap, cz = Math.round(camera.position.z / PATCH.snap) * PATCH.snap;
  oceanDetail.position.set(cx, SEA, cz);
  FFTP.uPatch.value.set(cx, -cz, PATCH.R);
  if (t !== fftT) { fft.update(t, Math.abs(t - fftT) < 1 ? Math.abs(t - fftT) : 0); fftT = t; }
}
// the chop's height at a point as the board feels it: the GPU's sea summed from its 512 biggest waves,
// weighted as water.js weights it (all of it in the camera's patch, none near the patch's edge or in
// very shallow water) times `w`
function chopAt(x, y, w) {
  if (!fft || w <= 0) return 0;
  const p = FFTP.uPatch.value, e = Math.max(Math.abs(x - p.x), Math.abs(y - p.y)) / p.z;
  const pw = (1 - smooth(0.7, 0.95, e)) * smooth(0.3, 1.5, SEA - elev(x, y));
  return pw > 0 ? pw * w * fft.height(x, y, clock) : 0;
}
for (const o of oceans) o.material.userData.u.uDir.value.set(DIR[0], DIR[1]);
common.uCrest.value.set(NRM[0], NRM[1]); common.uSeaDir.value.set(DIR[0], DIR[1]);
// the background sea's height at a point, as the shader works it out
const bg = (x, y) => { const f = Swell.fade(SEA - elev(x, y), x, y); return f > 0 ? f * Swell.height(x, y, clock) : 0; };

const stations = [];
for (let v = -1300; v < -450; v += 20) stations.push(v);
for (let v = -450; v < -220; v += 5) stations.push(v);
for (let v = -220; v < 170; v += 3) stations.push(v);    // the wall and the peak, where the lip throws
for (let v = 170; v < 260; v += 5) stations.push(v);
for (let v = 260; v <= 900; v += 20) stations.push(v);
for (const o of oceans) o.material.userData.u.uVRange.value.set(stations[0] + 60, stations[stations.length - 1] - 60);
const wmat = waveMaterial();
const waves = Array.from({ length: NSET }, (_, k) => {
  const b = new Breaker(stations, wmat); b.k = k; b.H0 = HSET; b.t0 = k * T; b.off = false;
  b.broke = new Float64Array(stations.length);
  scene.add(b.mesh); return b;
});

// Each set is drawn afresh from the buoy's statistics. Wave heights at sea follow the Rayleigh
// distribution: the chance a wave is higher than h is exp(-2 (h/Hs)^2). A set is the big waves of
// that distribution, here those over 1.3 Hs (one wave in thirty), three or four in a row (the biggest usually in the
// middle), about one period apart. The model's set wave is H1/100 = 1.67 Hs, so a wave x Hs high
// at sea breaks x / 1.67 times as high as the model's set wave: from about 0.78 to 1.2 of it.
let clock = 0, setStart = 2, paused = false, speed = 1, lull = 30, setNo = 0;
function resetSet(t) {
  setStart = t; setNo++;
  const n = Math.random() < 0.6 ? 4 : 3;
  const x = Array.from({ length: n }, () => Math.min(2.0, Math.sqrt(1.69 - Math.log(Math.random()) / 2))).sort((a, b) => a - b);
  // smallest first and last, the biggest second or third
  const order = n === 4 ? [x[0], x[3], x[2], x[1]] : [x[1], x[2], x[0]];
  if (Math.random() < 0.4) [order[1], order[2]] = [order[2], order[1]];
  let t0 = 0;
  waves.forEach((b, k) => {
    b.broke.fill(NaN); b.off = k >= n;
    if (b.off) return;
    b.H0 = HSET * order[k] / 1.67; b.t0 = t0;
    t0 += T * (0.85 + 0.3 * Math.random());
  });
  lull = 20 + 25 * Math.random();                         // the wait after the set (it can be many minutes at the real spot)
}
resetSet(-14);

// height along the crest for wave of height H0 (station v), before shoaling and caps
function crestHeight(H0, v) {
  const south = V_PK - v;
  let f;
  if (south >= 0) f = south <= WALL ? 1 - 0.22 * south / WALL : 0.78 - 0.33 * smooth(0, 160, south - WALL);
  else f = -south <= LEFT ? 1 - 0.3 * smooth(0, LEFT, -south) : 0.7 - 0.2 * smooth(0, 200, -south - LEFT);
  f *= smooth(stations[0], stations[0] + 350, v) * smooth(stations[stations.length - 1], stations[stations.length - 1] - 350, v);
  return H0 * f;
}
// where along the travel each part of the crest starts to break. Past the ends of the wall and
// of the left the line carries on (so the wave's shape stays smooth along the crest), but those
// parts never break there: `real` is false.
function breakLine(v) {
  const south = V_PK - v;
  if (south >= 0) return south <= WALL ? { u: U_PK + DUDV * south, real: true } : { u: U_PK + DUDV * WALL + 3 * (south - WALL), real: false };
  return -south <= LEFT ? { u: U_PK + 0.8 * -south, real: true } : { u: U_PK + 0.8 * LEFT + 3 * (-south - LEFT), real: false };
}

// how hard each part breaks: full on the wall, fading toward the channel and along the short left
function breakPower(v) {
  const south = V_PK - v;
  if (south >= 0) return south <= WALL ? 1 - 0.85 * smooth(WALL - 70, WALL, south) : 0.15;
  return -south <= LEFT ? 1 - 0.9 * smooth(LEFT * 0.3, LEFT, -south) : 0.1;
}
// the wave breaking on the wall now, or else the next one coming in
function currentWave() {
  for (const b of waves) if (b.active && b.u < U_PK + DUDV * (WALL - 70)) return b;   // still on the strong part of the wall
  return null;
}
// the station (section) nearest a position along the crest
function stationAt(v) {
  let lo = 0, hi = stations.length - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (stations[m] <= v) lo = m; else hi = m; }
  return v - stations[lo] > stations[hi] - v ? hi : lo;
}
// height of the sea surface above the flat sea at a point (x east, y north); with `near`,
// the surface nearest that height where the water folds over (the face under the lip)
const FR = { dir: DIR, nrm: NRM, sea: SEA };
// Blended between the two sections either side of the point: taking the nearest one alone made
// the height jump each time the board crossed from one section to the next.
function surface(x, y, near) {
  const u = x * DIR[0] + y * DIR[1], v = x * NRM[0] + y * NRM[1];
  let lo = 0, hi = stations.length - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (stations[m] <= v) lo = m; else hi = m; }
  const a = Math.min(1, Math.max(0, (v - stations[lo]) / (stations[hi] - stations[lo])));
  let h = null;                                          // a strip's surface already includes the background sea
  for (const b of waves) {
    if (!b.active || Math.abs(u - b.u) > STRIP - 10) continue;
    const y1 = b.heightAt(lo, u - b.u, FR, near), y3 = b.heightAt(hi, u - b.u, FR, near);
    const y2 = y1 === null ? y3 : y3 === null ? y1 : y1 * (1 - a) + y3 * a;
    if (y2 !== null && (h === null || (near === undefined ? y2 > h : Math.abs(y2 - near) < Math.abs(h - near)))) h = y2;
  }
  if (h === null) return bg(x, y) + chopAt(x, y, 1);
  // on a strip, the chop only on its flat water (as water.js draws it)
  return h + chopAt(x, y, 1 - smooth(0.4, 2.0, Math.abs(h - bg(x, y))));
}
// the wave at a point: which one, its section, how far ahead of its crest, its stage
function waveAt(x, y) {
  const u = x * DIR[0] + y * DIR[1], v = x * NRM[0] + y * NRM[1];
  const s = stationAt(v);
  let best = null;
  for (const b of waves) {
    if (!b.active || Math.abs(u - b.u) > STRIP - 10) continue;
    if (!best || Math.abs(u - b.u) < Math.abs(best.xrel)) best = { b, s, v, xrel: u - b.u, tau: b.tau[s], H: b.H[s], power: breakPower(v) };
  }
  return best;
}
// the water's own forward motion under a wave. Shallow-water theory gives u = C eta / (depth + eta);
// near breaking the crest's water speeds up until it moves as fast as the wave (the kinematic
// definition of breaking), and in the whitewater it is carried along at about the wave's speed.
// A train of waves also has a slow flow back out to sea under its troughs, which cancels most
// of the forward drift: without it each set wave would carry a floating surfer some 30 m in.
function water(x, y, h) {
  const d = Math.max(1, SEA - elev(x, y));
  const wv = waveAt(x, y);
  let w = h > 0.2 ? C * h / (d + h) : 0;
  if (wv && wv.H > 1) {
    if (wv.xrel > -2) {                                           // the front of the wave, not its back
      const top = smooth(0.35, 0.9, h / wv.H);                     // the upper part of the wave
      const breaking = wv.tau < LIP ? smooth(-1.5, 0, wv.tau) : 1;
      w = Math.min(C, w * (1 + 1.3 * breaking * top));
    }
    w -= C * 0.12 * wv.H / (d + 0.5 * wv.H);                      // the return flow
  }
  return [DIR[0] * w, DIR[1] * w];
}

const DEPTH = new Float32Array(stations.length), DEPTH_S = new Float32Array(stations.length);
function updateWaves(t) {
  for (const b of waves) {
    const u = U0 + C * (t - setStart - b.t0);
    b.u = u;
    b.active = !b.off && u > U0 - 1 && u < U_END;
    b.mesh.visible = b.active;
    if (!b.active) continue;
    // depth under the crest, smoothed along it over about 40 m: the reef's ledge would otherwise
    // change the wave's width abruptly from one section to the next
    for (let s = 0; s < stations.length; s++) { const [x, y] = toXY(u, stations[s]); DEPTH[s] = SEA - elev(x, y); }
    for (let s = 0; s < stations.length; s++) {
      let sum = 0, n = 0;
      for (let j = s - 1; j >= 0 && stations[s] - stations[j] <= 20; j--) { sum += DEPTH[j]; n++; }
      for (let j = s; j < stations.length && stations[j] - stations[s] <= 20; j++) { sum += DEPTH[j]; n++; }
      DEPTH_S[s] = sum / n;
    }
    b.update({
      u, sea: SEA, dir: DIR, nrm: NRM, bg,
      section: (v, s) => {
        const depth = DEPTH_S[s];
        let H = crestHeight(b.H0, v);
        const bl = breakLine(v);
        if (isNaN(b.broke[s])) {
          if (bl.real && u >= bl.u) b.broke[s] = t - (u - bl.u) / C;   // the break on the reef
          // too shallow for it: it breaks here (on the wall itself only over the rocks inside, so the peel stays in order)
          else if (depth < H / 0.78 * (bl.real ? (BRK.shallow_wall ?? 0.6) : 0.95) && depth > 0.3 && u > -200) b.broke[s] = t;
        }
        let tau = isNaN(b.broke[s]) ? (u - bl.u) / C : t - b.broke[s];
        if (isNaN(b.broke[s]) && !bl.real && tau > -0.6) tau = -0.6 - (tau + 0.6) * 0.8;   // the channel: it backs off
        H *= 0.6 + 0.4 * smooth(-28, 0, tau);                        // shoaling up to the break
        return { H, tau, depth, power: breakPower(v) };
      },
    });
  }
  for (const o of oceans) {
    const bands = o.material.userData.u.uBands.array;
    waves.forEach((b, i) => bands[i].set(b.u, STRIP - 8, b.active ? 1 : 0, 0));
  }
}

// ---- spray ----
const MAXP = 7000;
const sp = { pos: new Float32Array(MAXP * 3), vel: new Float32Array(MAXP * 3), age: new Float32Array(MAXP), life: new Float32Array(MAXP), col: new Float32Array(MAXP * 4), next: 0 };
sp.age.fill(1e9);
const dot = (() => {
  const c = document.createElement('canvas'); c.width = c.height = 64; const g = c.getContext('2d');
  const gr = g.createRadialGradient(32, 32, 0, 32, 32, 32); gr.addColorStop(0, 'rgba(255,255,255,1)'); gr.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = gr; g.fillRect(0, 0, 64, 64); return new THREE.CanvasTexture(c);
})();
// (instanced sprites: WebGPU draws points one pixel wide)
const SPRAY = sprayPoints(MAXP, 3.2, dot); sp.pos = SPRAY.pos; sp.col = SPRAY.col;
const spray = SPRAY.mesh;
spray.frustumCulled = false; scene.add(spray);
function emit(p, vx, vy, vz, life) {
  const i = sp.next; sp.next = (sp.next + 1) % MAXP;
  sp.pos[3 * i] = p[0]; sp.pos[3 * i + 1] = p[1]; sp.pos[3 * i + 2] = p[2];
  sp.vel[3 * i] = vx; sp.vel[3 * i + 1] = vy; sp.vel[3 * i + 2] = vz; sp.age[i] = 0; sp.life[i] = life;
}
function updateSpray(dt) {
  const D = new THREE.Vector3(DIR[0], 0, -DIR[1]);
  for (const b of waves) {
    if (!b.active) continue;
    for (let s = 0; s < stations.length; s++) {
      const tau = b.tau[s], H = b.H[s];
      if (H < 3) continue;
      const rate = (tau > LIP - 0.25 && tau < LIP + 0.7) ? 70 : (tau > 0 && tau < LIP) ? 6 : (tau > LIP && tau < LIP + 9) ? 10 * Math.exp(-(tau - LIP) / 4) : 0;
      let n = rate * dt * (H / 12) * Q.fx; n = Math.floor(n) + (Math.random() < n % 1 ? 1 : 0);
      // feathering: as the crest stands up just before it pitches, wisps of spray tear off its
      // top and blow back over the wave on the light offshore wind
      const power = breakPower(stations[s]);
      const fr = tau > -2.5 && tau <= 0.3 && power > 0.4 ? 45 * smooth(-2.5, -0.4, tau) * power * PALETTE.crestSpray : 0;
      let nf = fr * dt * (H / 12) * Q.fx; nf = Math.floor(nf) + (Math.random() < nf % 1 ? 1 : 0);
      for (let q = 0; q < nf; q++) {
        const p = b.point(s, CREST + 2), along = (Math.random() - 0.5) * 3, back = -4 - Math.random() * 6;
        emit([p[0] + NRM[0] * along, p[1] + 0.3, p[2] - NRM[1] * along],
             D.x * back + (Math.random() - 0.5) * 1.5, 2 + Math.random() * 4, D.z * back + (Math.random() - 0.5) * 1.5, 1.2 + Math.random() * 1.6);
      }
      for (let q = 0; q < n; q++) {
        const impact = tau > LIP - 0.25 && tau < LIP + 0.7;
        const p = b.point(s, impact ? LIP_TIP : (tau < LIP ? LIP_TIP : CREST));
        const up = impact ? 6 + Math.random() * 0.9 * H : tau < LIP ? 1 + Math.random() * 3 : 2 + Math.random() * 6;
        const fw = (impact ? 2 : -6) + Math.random() * 6;                 // light offshore wind blows crest spray back
        emit([p[0] + (Math.random() - 0.5) * 4, p[1], p[2] + (Math.random() - 0.5) * 4],
             D.x * fw + (Math.random() - 0.5) * 5, up, D.z * fw + (Math.random() - 0.5) * 5, 1.5 + Math.random() * 2.5);
      }
    }
  }
  for (let i = 0; i < MAXP; i++) {
    const a = (sp.age[i] += dt), L = sp.life[i];
    if (a > L) { sp.col[4 * i + 3] = 0; continue; }
    sp.vel[3 * i + 1] -= 9.81 * dt;
    const drag = Math.exp(-0.6 * dt);
    sp.vel[3 * i] *= drag; sp.vel[3 * i + 1] *= drag; sp.vel[3 * i + 2] *= drag;
    sp.pos[3 * i] += sp.vel[3 * i] * dt; sp.pos[3 * i + 1] += sp.vel[3 * i + 1] * dt; sp.pos[3 * i + 2] += sp.vel[3 * i + 2] * dt;
    if (sp.pos[3 * i + 1] < SEA) { sp.pos[3 * i + 1] = SEA; sp.vel[3 * i + 1] = 0; }
    const fade = Math.min(1, a / 0.2) * (1 - a / L);
    sp.col[4 * i] = sp.col[4 * i + 1] = sp.col[4 * i + 2] = 1; sp.col[4 * i + 3] = 0.55 * fade;
  }
  SPRAY.update();
}

// ---- mist: a soft cloud rising off the whitewater, drifting back on the light offshore wind ----
const MAXM = 2600;
const mi = { pos: new Float32Array(MAXM * 3), vel: new Float32Array(MAXM * 3), age: new Float32Array(MAXM).fill(1e9),
             life: new Float32Array(MAXM), col: new Float32Array(MAXM * 4), next: 0 };
const MIST = sprayPoints(MAXM, 14, dot); mi.pos = MIST.pos; mi.col = MIST.col;
const mist = MIST.mesh;
mist.frustumCulled = false; scene.add(mist);
const BORE_FRONT = NP - 50 + 3;                          // a point on the whitewater's front shoulder
function updateMist(dt) {
  const D = new THREE.Vector3(DIR[0], 0, -DIR[1]);
  for (const b of waves) {
    if (!b.active) continue;
    for (let s = 0; s < stations.length; s++) {
      const tau = b.tau[s], H = b.H[s];
      if (H < 3 || !(tau > LIP - 0.2) || tau > LIP + 14) continue;
      const rate = (tau < LIP + 0.8 ? 10 : 3.5 * Math.exp(-(tau - LIP) / 6)) * (H / 12) * (stations[s + 1] !== undefined ? (stations[s + 1] - stations[s]) / 5 : 1);
      let n = rate * dt * Q.fx; n = Math.floor(n) + (Math.random() < n % 1 ? 1 : 0);
      for (let q = 0; q < n; q++) {
        const p = b.point(s, Math.random() < 0.5 ? BORE_FRONT : CREST);
        const i = mi.next; mi.next = (mi.next + 1) % MAXM;
        mi.pos[3 * i] = p[0] + (Math.random() - 0.5) * 6; mi.pos[3 * i + 1] = p[1] + Math.random() * 2; mi.pos[3 * i + 2] = p[2] + (Math.random() - 0.5) * 6;
        const back = -2 - Math.random() * 3;
        mi.vel[3 * i] = D.x * back + (Math.random() - 0.5) * 2; mi.vel[3 * i + 1] = 1.5 + Math.random() * 3; mi.vel[3 * i + 2] = D.z * back + (Math.random() - 0.5) * 2;
        mi.age[i] = 0; mi.life[i] = 4 + Math.random() * 5;
      }
    }
  }
  const drag = Math.exp(-0.8 * dt);
  for (let i = 0; i < MAXM; i++) {
    const a = (mi.age[i] += dt), L = mi.life[i];
    if (a > L) { mi.col[4 * i + 3] = 0; continue; }
    mi.vel[3 * i + 1] = mi.vel[3 * i + 1] * drag - 0.3 * dt;
    mi.vel[3 * i] *= drag; mi.vel[3 * i + 2] *= drag;
    mi.pos[3 * i] += mi.vel[3 * i] * dt; mi.pos[3 * i + 1] += mi.vel[3 * i + 1] * dt; mi.pos[3 * i + 2] += mi.vel[3 * i + 2] * dt;
    const fade = Math.min(1, a / 0.8) * Math.pow(1 - a / L, 1.5);
    mi.col[4 * i] = mi.col[4 * i + 1] = mi.col[4 * i + 2] = 0.95; mi.col[4 * i + 3] = 0.16 * fade;
  }
  MIST.update();
}

// ---- foam puffs: big grainy clumps riding on the whitewater ----
// Each is pinned to a point of a broken section (from the foam top to the front of the bore),
// so it moves with the wave; it swells as the lip lands, boils gently, and fades as the
// whitewater ages. Its place, size and picture come from a fixed random number per wave,
// section and slot, so the same puffs stay put from frame to frame (and in a replay).
const PUFF_SLOTS = 3, MAXPUFF = 2400;
const PUFF_I0 = CREST, PUFF_I1 = NP - 20;               // the foam top to the bore's toe
const pf = { pos: new Float32Array(MAXPUFF * 3), size: new Float32Array(MAXPUFF), alpha: new Float32Array(MAXPUFF),
             cell: new Float32Array(MAXPUFF), rot: new Float32Array(MAXPUFF) };
const PUFF = puffSprites(puffAtlas(), MAXPUFF);
for (const k of ['pos', 'size', 'alpha', 'cell', 'rot']) pf[k] = PUFF.A[k].array;
const puffs = PUFF.mesh;
puffs.frustumCulled = false; scene.add(puffs);
const hr = n => { const x = Math.sin(n * 12.9898 + 78.233) * 43758.5453; return x - Math.floor(x); };
function updatePuffs(t) {
  let n = 0;
  const amt = PALETTE.puffs, slots = Math.max(1, Math.round(PUFF_SLOTS * Q.fx));
  if (amt > 0) for (const b of waves) {
    if (!b.active) continue;
    for (let s = 0; s < stations.length && n < MAXPUFF; s++) {
      const tau = b.tau[s], H = b.H[s];
      if (!(tau > LIP - 0.3) || tau > LIP + 16 || H < 2) continue;
      const grow = smooth(LIP - 0.3, LIP + 1.2, tau), age = Math.exp(-(tau - LIP) / 9);
      const gap = s + 1 < stations.length ? stations[s + 1] - stations[s] : 5;
      for (let j = 0; j < slots && n < MAXPUFF; j++) {
        const key = (setNo * 7 + b.k) * 100003 + s * 31 + j;
        const r1 = hr(key), r2 = hr(key + 0.37), r3 = hr(key + 0.71), r4 = hr(key + 0.13);
        const p = b.point(s, PUFF_I0 + Math.floor(r1 * (PUFF_I1 - PUFF_I0)));
        const side = (r2 - 0.5) * gap;                   // spread along the crest between sections
        pf.pos[3 * n] = p[0] + NRM[0] * side; pf.pos[3 * n + 2] = p[2] - NRM[1] * side;
        const sz = H * (0.35 + 0.4 * r3) * (0.5 + 0.5 * grow) * (1 + 0.12 * Math.sin(t * 1.3 + r4 * 6.28));
        pf.pos[3 * n + 1] = Math.max(p[1] + sz * 0.18, SEA + sz * 0.15);
        pf.size[n] = sz;
        pf.alpha[n] = amt * smooth(LIP - 0.3, LIP + 0.5, tau) * age * (0.55 + 0.45 * r4);
        pf.cell[n] = Math.floor(r2 * 4) % 4;
        pf.rot[n] = (r3 - 0.5) * 0.8 + 0.05 * Math.sin(t * 0.7 + r1 * 6.28);
        n++;
      }
    }
  }
  PUFF.update(n);
  // sprite size in pixels per metre at one metre away
  PUFF.uScale.value = innerHeight / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2));   // CSS pixels: the sprite scales by the pixel ratio itself
}

// ---- foam left behind ----
let foamTimer = 0;
function updateFoam(dt) {
  // white water round the rocks: some always (the background swell washing over them), a lot while
  // a broken wave runs through
  marks.wash(dt, clock, (x, y) => SEA + surface(x, y), r => {
    const u = r.x * DIR[0] + r.y * DIR[1];
    let a = 0.35 + 0.4 * Math.max(0, bg(r.x, r.y) / 0.8);
    for (const b of waves) if (b.active && u - b.u > -15 && u - b.u < 40) a = 1;
    return a;
  });
  for (const b of waves) {
    if (!b.active) continue;
    for (let s = 0; s < stations.length; s++) {
      const tau = b.tau[s]; if (!(tau > LIP - 0.3)) continue;
      const amt = Math.min(1, Math.exp(-(tau - LIP) / 30) * smooth(1.5, 6, b.H[s]) * 1.2);
      for (const i of [CREST, NP - 40, NP - 30]) { const p = b.point(s, i); stamp(p[0], -p[2], amt, 2); }
    }
  }
  foamTimer += dt;
  if (foamTimer > 0.1) {                                 // ten times a second: fade old foam, send the map
    const k = Math.exp(-foamTimer / 40);
    foamTimer = 0;
    for (let i = 0; i < FOAM.f.length; i++) { const f = FOAM.f[i] *= k; FOAM.b[i] = f >= 1 ? 255 : f * 255; }
    FOAM.tex.needsUpdate = true;
  }
}

// ---- views ----
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true; controls.enabled = false;
const peakXY = toXY(U_PK, V_PK);
let view = 'cliff';
// the two views you surf in: your own eyes (POV) and the follow camera behind you
const isPlay = v => v === 'eyes' || v === 'surf';
const cliff = (() => {                                  // the bluff on Pillar Point where people watch from
  let best = null;
  for (let x = -200; x < 1600; x += 12) for (let y = -300; y < 1400; y += 12) {
    const z = elev(x, y); if (z < SEA + 18) continue;
    const d = Math.hypot(x - peakXY[0], y - peakXY[1]);
    if (!best || d < best.d) best = { x, y, z, d };
  }
  return best;
})();
function setView(name) {
  view = name; controls.enabled = name === 'free';
  document.querySelectorAll('[data-view]').forEach(b => b.classList.toggle('on', b.dataset.view === name));
  const look = W3(peakXY[0] + 40, peakXY[1] - 60, SEA + 6);
  if (name === 'cliff') { camera.position.copy(W3(cliff.x, cliff.y, cliff.z + 2)); camera.fov = 16; camera.lookAt(look); }   // a long lens, as photographers there use
  if (name === 'channel') {
    const cv = BRK.channel_view;                         // the spot's own (x, y, height above the sea; metres)
    if (cv) { camera.position.copy(W3(cv.at[0], cv.at[1], SEA + cv.at[2])); camera.fov = cv.fov || 45; camera.lookAt(W3(cv.look[0], cv.look[1], SEA + cv.look[2])); }
    else { const [x, y] = toXY(240, V_PK - WALL - 140); camera.position.copy(W3(x, y, SEA + 5)); camera.fov = 45; camera.lookAt(W3(peakXY[0], peakXY[1] - 60, SEA + 8)); }
  }
  if (name === 'lineup') { const [x, y] = toXY(U_PK - 70, V_PK - 25); camera.position.copy(W3(x, y, SEA + 1.2)); camera.fov = 60; camera.lookAt(W3(x - 400, y + 30, SEA + 6)); }
  if (name === 'aerial') { camera.position.copy(W3(peakXY[0] - 380, peakXY[1] - 520, SEA + 210)); camera.fov = 50; camera.lookAt(W3(peakXY[0] + 260, peakXY[1] + 160, SEA)); }
  if (name === 'ride') camera.fov = 72;
  if (name === 'surf') { camera.fov = 62; camInit = false; }
  if (name === 'eyes') { camera.fov = EYES.fov; eyeCam.ok = false; }
  // the eyes are close to the board, the hands and the chest: a nearer clipping plane there
  camera.near = name === 'eyes' ? EYES.near : 0.3; camera.far = name === 'eyes' ? 22000 : 30000;
  rider.setPOV(name === 'eyes');
  $('ride').hidden = $('pad').hidden = $('gauges').hidden = !isPlay(name);
  rider.group.visible = isPlay(name);
  if (name !== 'eyes') $('under').style.opacity = 0;
  if (name === 'free') { controls.target.copy(look); }
  camera.updateProjectionMatrix();
}
const rideCam = { pos: new THREE.Vector3(), look: new THREE.Vector3(), ok: false };
function updateRide(dt) {
  // follow the curl of the wave now breaking: stand on the face just ahead of it, look back in
  let best = null;
  const b = currentWave();
  if (b) for (let s = 0; s < stations.length; s++) {
    const tau = b.tau[s], v = stations[s];
    if (v > V_PK || V_PK - v > WALL) continue;
    if (tau > 0.2 && tau < 1.8 && (!best || v < best.v)) best = { b, s, v };
  }
  if (!best) return;
  // stand on the open face ahead of the curl, look back along the wave into it
  const aheadV = best.v - 45;
  const Hb = best.b.H[best.s];
  const [ax, ay] = toXY(best.b.u + 1.3 * Hb, aheadV);
  const hs = surface(ax, ay);
  const pos = W3(ax, ay, SEA + Math.max(hs, 0) + 2.2);
  const curl = best.b.point(Math.min(stations.length - 1, best.s + 3), LIP_TIP);
  const look = new THREE.Vector3(...curl).add(new THREE.Vector3(DIR[0], 0, -DIR[1]).multiplyScalar(-0.5 * Hb)); look.y -= 3;
  if (!rideCam.ok) { rideCam.pos.copy(pos); rideCam.look.copy(look); rideCam.ok = true; }
  const k = 1 - Math.exp(-dt * 4); rideCam.pos.lerp(pos, k); rideCam.look.lerp(look, k);
  camera.position.copy(rideCam.pos); camera.lookAt(rideCam.look);
}

// ---- the surfer ----
const rider = buildRider(); scene.add(rider.group);
// the bought surfer and board, once they have loaded (until then, and if they fail, the simple shapes)
upgradeRider(rider, { kit: LOOK.kit || 'cold' }).then(() => rider.setPOV(view === 'eyes' && !replay))
  .catch(e => console.warn('surfer model not loaded, keeping the simple figure:', e));
const board = new Board();
const keys = {};
const touch = { left: false, right: false, paddle: false };
let best = 0;
const BEST_KEY = `bigwavepov:best:${SPOT || 'mavericks'}`;
try { best = +localStorage.getItem(BEST_KEY) || 0; } catch {}
function toLineup(out = 30) {
  if (typeof $ === 'function' && $('replayBtn')) $('replayBtn').hidden = true;
  // sitting 30 m outside the Corner, facing the shore, as the set comes. Closer in, the first wave
  // of the set sucks you up its face; each wave that passes under you pushes you a few metres in.
  const [x, y] = toXY(U_PK - out, V_PK + 4);
  board.reset(x, y, A);
  board.msg = 'Sitting just outside the Corner. A set will come: when the wave you want is close behind you, paddle (↑) toward the shore. Waves you let go push you in: turn round and paddle back out between them.';
}
toLineup();
addEventListener('keydown', e => {
  keys[e.key] = true;
  if (e.key === 'r' || e.key === 'R') toLineup();
  if (e.key.startsWith('Arrow') || e.key === ' ') e.preventDefault();
  if (e.target.tagName === 'SELECT') return;
  if (e.key === 'c' || e.key === 'C') switchCam();
  if (e.key === '[' || e.key === ']') setFov(EYES.fov + (e.key === ']' ? 5 : -5));
  if (e.key === 'h' || e.key === 'H') setHorizon(EYES.roll > 0 ? 0 : 0.3);
});
addEventListener('keyup', e => { keys[e.key] = false; });
for (const [id, k] of [['padL', 'left'], ['padR', 'right'], ['padP', 'paddle']]) {
  const el = $(id);
  el.addEventListener('pointerdown', e => { touch[k] = true; el.classList.add('held'); el.setPointerCapture?.(e.pointerId); e.preventDefault(); });
  for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) el.addEventListener(ev, () => { touch[k] = false; el.classList.remove('held'); });
  el.addEventListener('contextmenu', e => e.preventDefault());
}
$('padBack').onclick = () => toLineup();
let assistOn = true;
$('assist').onclick = () => { assistOn = !assistOn; $('assist').classList.toggle('on', assistOn); };

// the assist: with no steering, hold the middle of the face and run along the wall to the south.
// Over the ground that means moving with the wave (C toward the shore) and along it at the peel's
// speed: a heading about 27 degrees south of the wave's direction, a little lower when too high.
function assist(bd) {
  const w = waveAt(bd.x, bd.y); if (!w) return 0;
  const target = 0.5 * w.H;
  const k = Math.max(-0.35, Math.min(0.35, 0.05 * (target - w.xrel)));    // too high: go down; too low: go up
  // ahead of the curl: under a throwing lip (tau > 0 here), run harder along the line to get out
  const along = PEEL * (1.15 + 0.7 * Math.max(0, Math.min(2.5, w.tau + 0.6)));
  const dx = DIR[0] * C * (1 + k) - NRM[0] * along, dy = DIR[1] * C * (1 + k) - NRM[1] * along;
  let d = Math.atan2(dy, dx) - bd.heading; d = Math.atan2(Math.sin(d), Math.cos(d));
  return Math.max(-1, Math.min(1, d * 2.5));
}

// what the wave does to the surfer: catching it, the barrel, the wipeouts, the channel
const LANDING = (H, power) => Math.max(SHAPE.throw * H * power, 1.5) + 1;
function judge(dt) {
  const w = waveAt(board.x, board.y);
  const vAlong = board.vx * DIR[0] + board.vy * DIR[1];
  const vCrest = board.x * NRM[0] + board.y * NRM[1];
  if (board.mode === 'sit' || board.mode === 'paddle') {
    if (!w) return;
    // in: paddling toward the shore, on the face as it stands up to break (or carried that fast by
    // it): the wave picks you up; you pop up and drop with the speed the face gives you
    const toShore = Math.cos(board.heading - A) > 0.65;
    const pickedUp = board.mode === 'paddle' && toShore && vAlong > 1.5 && w.xrel > 0.12 * w.H && w.xrel < 1.1 * w.H &&
      board.h > 0.3 * w.H && w.tau > -4 && w.tau < 0.5 && w.power > 0.3;
    if (pickedUp || (board.mode === 'paddle' && w.xrel > 0.12 * w.H && w.xrel < 1.3 * w.H && board.h > 0.25 * w.H && w.tau < 0.6 && vAlong > 0.45 * C)) {
      board.mode = 'ride'; board.standT = 0;
      const sp = Math.max(board.speed, 0.92 * C);           // the drop: free fall down the top of the face
      board.vx = Math.cos(board.heading) * sp; board.vy = Math.sin(board.heading) * sp;
      board.ride = { start: clock, v0: vCrest, barrel: 0, wave: w.b.k + 1, H: w.b.H0, set: setNow() };
      board.msg = `You're in! Stand up and go ${HAND > 0 ? 'right' : 'left'} along the wall: ← and → steer.`;
      return;
    }
    if (w.tau > -0.3 && w.tau < LIP + 0.4 && w.xrel > -4 && w.xrel < 0.45 * w.H && board.h > 0.6 * w.H && w.power > 0.4)
      return wipe('Over the falls: you were on the crest as it threw. Paddle earlier, or wait for the next one.');
    if (w.tau > LIP && w.xrel < LANDING(w.H, w.power) + 0.4 * w.H && w.xrel > -3 && board.h > 1)
      return wipe('Caught inside: the whitewater ran you over.');
  } else if (board.mode === 'ride') {
    const r = board.ride;
    r.dist = Math.max(0, r.v0 - vCrest);
    if (!w) return finish('The wave left you behind.', false);
    const land = LANDING(w.H, w.power);
    // in the barrel: the lip thrown well out over you (not just starting to pitch), you low on the face under it
    board.inBarrel = w.tau > 0.5 && w.tau < LIP && w.xrel > 0.2 * w.H && w.xrel < land && board.h < 0.75 * w.H;
    if (board.inBarrel) r.barrel += dt;
    if (w.tau > LIP - 0.15 && w.tau < LIP + 2 && w.xrel > -3 && w.xrel < land + 1.5)
      return wipe('The lip landed on you. Stay ahead of the curl: go along the wall sooner, or lower.');
    if (w.tau > LIP + 2 && w.xrel < land + 0.35 * w.H && w.xrel > -3)
      return wipe('Buried by the whitewater: the curl caught up with you.');
    if (w.xrel < -8) return r.dist > WALL - 30 ? finish('You kicked out over the back at the end of the wall!', true) : finish('You went over the back of the wave.', false);
    if (board.standT > 1.2 && board.speed < 3.5) return finish('You lost your speed and the wave went on without you.', false);
    if (vCrest < V_PK - WALL - 25) return finish('You made it to the channel!', true);
  } else if (board.mode === 'wipe' && board.wipeT > 3.5) {
    board.mode = 'out';
    board.msg += ' Press R (or "Back to the lineup") to paddle back out.';
  }
}
function wipe(msg) {
  if (board.ride) { board.ride.end = clock + 1.5; $('replayBtn').hidden = false; }
  board.mode = 'wipe'; board.wipeT = 0;
  board.msg = 'Wipeout! ' + msg + summary();
}
function finish(msg, made) {
  if (board.ride) { board.ride.end = clock; $('replayBtn').hidden = false; }
  board.mode = 'out';
  board.vx *= 0.3; board.vy *= 0.3;
  board.msg = msg + summary() + ' Press R (or "Back to the lineup") to paddle back out.';
  if (made && board.ride) {
    const score = board.ride.dist;
    if (score > best) { best = score; try { localStorage.setItem(BEST_KEY, String(best)); } catch {} }
  }
  if (made) haptics.event('made');
}
function summary() {
  const r = board.ride; if (!r) return '';
  const t = clock - r.start;
  return ` Ride: ${t.toFixed(1)} s, ${Math.round(r.dist || 0)} m along the wall, top speed ${(board.topSpeed * 2.237).toFixed(0)} mph` +
    (r.barrel > 0.4 ? `, ${r.barrel.toFixed(1)} s in the barrel` : '') + '.';
}

// move the surfer, a fixed step at a time
let acc = 0;
function updateSurfer(dt) {
  acc += dt;
  // keys and the touch pad, and a controller: the left stick steers (as far as it is pushed),
  // R2 paddles (as hard as it is pulled; Cross paddles flat out)
  const pad = window.DualSense?.state || null;
  const keyPaddle = !!(keys.ArrowUp || keys.w || keys.W || keys[' '] || touch.paddle || pad?.buttons.cross);
  const r2 = pad ? pad.r2 : 0;
  const input = {
    turn: Math.max(-1, Math.min(1, ((keys.ArrowLeft || keys.a || keys.A || touch.left) ? 1 : 0) - ((keys.ArrowRight || keys.d || keys.D || touch.right) ? 1 : 0) - deadzone(pad ? pad.lx : 0))),
    paddle: keyPaddle || r2 > 0.12,
    power: keyPaddle ? 1 : Math.min(1, 0.35 + (r2 - 0.12) / 0.55),
  };
  const env = { surface, water };
  while (acc >= 1 / 120) {
    acc -= 1 / 120;
    if (board.mode !== 'out') board.step(1 / 120, input, env, assistOn ? assist : null);
    else board.step(1 / 120, { turn: input.turn, paddle: false }, env, null);
    judge(1 / 120);
  }
}
// place the model on the water, tilted with the surface and leaning into turns
const _f = new THREE.Vector3(), _n = new THREE.Vector3(), _r = new THREE.Vector3(), _m = new THREE.Matrix4();
let poseP = 0, tuckP = 0, crouchP = 0.35;
function placeSurfer(dt) {
  const riding = board.mode === 'ride';
  // the pop-up takes about 0.7 s; lying down again (after a ride) a little longer
  poseP = riding ? Math.min(1, poseP + dt / 0.7) : Math.max(0, poseP - dt / 1.2);
  // low on the drop, lower still under the lip; otherwise bent more in the turns
  const crouch = riding && board.standT < 1.6 ? 0.9 : 0.35 + 0.35 * Math.abs(board.steer);
  crouchP += (crouch - crouchP) * Math.min(1, dt * 4);
  tuckP += ((riding && board.inBarrel ? 1 : 0) - tuckP) * Math.min(1, dt * 5);
  const f = frameNow();
  placeFrom(f);
  if (dt > 0 && !replay) record(f);
}
// the surfer's state as a plain record: drawn now, and kept for the replay
function frameNow() {
  const wiped = board.mode === 'wipe' || (board.mode === 'out' && board.wipeT > 0);
  // The physics keeps the board's middle on the water. A straight 3.2 m board crossing a hollow
  // (the trough in front of a steepening face) would then have its nose and tail under it, so as
  // drawn it rests where it touches: lifted onto the water at the nose and tail when that is higher.
  let h = board.h;
  if (!wiped) {
    const fx = Math.cos(board.heading), fy = Math.sin(board.heading), e = 1.5;
    const hn = surface(board.x + fx * e, board.y + fy * e, board.h), ht = surface(board.x - fx * e, board.y - fy * e, board.h);
    h = Math.max(h, (hn + ht) / 2);
  }
  return { t: clock, x: board.x, y: board.y, h, hd: board.heading, steer: board.steer, vx: board.vx, vy: board.vy, hx: board.hx || 0, hy: board.hy || 0,
    riding: board.mode === 'ride', wiped, wipeT: board.wipeT, hide: board.mode === 'out' && board.wipeT > 0,
    paddling: board.mode === 'paddle', pop: wiped ? 1 : poseP, crouch: crouchP, tuck: tuckP };
}
function placeFrom(f) {
  _n.set(-f.hx, 1, f.hy).normalize();
  _f.set(Math.cos(f.hd), 0, -Math.sin(f.hd));
  _f.addScaledVector(_n, -_f.dot(_n)).normalize();
  _r.crossVectors(_f, _n);
  _m.makeBasis(_f, _n, _r);
  rider.group.quaternion.setFromRotationMatrix(_m);
  if (f.riding) rider.group.rotateX(-f.steer * 0.35);
  if (f.wiped) { rider.group.rotateZ(f.wipeT * 4.0); rider.group.rotateX(f.wipeT * 2.3); }
  rider.group.position.copy(W3(f.x, f.y, SEA + f.h + 0.03));
  rider.group.visible = !f.hide;
  rider.pose({ pop: f.pop, t: f.t, paddling: f.paddling, crouch: f.crouch, lean: f.riding ? -f.steer : 0, tuck: f.tuck, flail: f.wiped ? 1 : 0, pov: view === 'eyes' && !replay });
}
// spray thrown off the rail in a turn (a fan up and out from the tail, more the harder and faster
// the turn), and a faint foam line left on the water behind the board
const MAXR = 900;
const rs = { pos: new Float32Array(MAXR * 3), vel: new Float32Array(MAXR * 3), age: new Float32Array(MAXR).fill(1e9), life: new Float32Array(MAXR), col: new Float32Array(MAXR * 4), next: 0 };
const RS = sprayPoints(MAXR, 0.28, dot); rs.pos = RS.pos; rs.col = RS.col;
const railSpray = RS.mesh;
railSpray.frustumCulled = false; scene.add(railSpray);
function emitRail(p, vx, vy, vz, life) {
  const i = rs.next; rs.next = (rs.next + 1) % MAXR;
  rs.pos.set(p, 3 * i); rs.vel[3 * i] = vx; rs.vel[3 * i + 1] = vy; rs.vel[3 * i + 2] = vz; rs.age[i] = 0; rs.life[i] = life;
}
let trailT = 0;
function boardSprayParticles(dt) {
  for (let i = 0; i < MAXR; i++) {
    const a = (rs.age[i] += dt), L = rs.life[i];
    if (a > L) { rs.col[4 * i + 3] = 0; continue; }
    rs.vel[3 * i + 1] -= 9.81 * dt;
    for (let k = 0; k < 3; k++) rs.pos[3 * i + k] += rs.vel[3 * i + k] * dt;
    rs.col[4 * i] = rs.col[4 * i + 1] = rs.col[4 * i + 2] = 1; rs.col[4 * i + 3] = 0.65 * Math.min(1, a / 0.05) * (1 - a / L);
  }
  RS.update();
}
function boardSpray(dt) {
  boardSprayParticles(dt);
  if (board.mode !== 'ride' || poseP < 0.6) return;
  railFrom({ x: board.x, y: board.y, h: board.h, hd: board.heading, steer: board.steer, vx: board.vx, vy: board.vy }, dt);
  const f = [Math.cos(board.heading), Math.sin(board.heading)];
  if ((trailT += dt) > 0.05) { trailT = 0; stamp(board.x - f[0] * 1.6, board.y - f[1] * 1.6, 0.2 + 0.4 * Math.abs(board.steer), 0); }
}
function railFrom(b, dt) {
  const f = [Math.cos(b.hd), Math.sin(b.hd)];
  const vx0 = b.vx ?? f[0] * 20, vy0 = b.vy ?? f[1] * 20, sp = Math.hypot(vx0, vy0);
  const board = { x: b.x, y: b.y, h: b.h, steer: b.steer, vx: vx0, vy: vy0 };
  const side = board.steer > 0 ? -1 : 1;                 // the outside of the turn
  const out = [-f[1] * side, f[0] * side];
  let n = (sp / 15) * (15 + 380 * Math.abs(board.steer)) * dt * Q.fx;
  n = Math.floor(n) + (Math.random() < n % 1 ? 1 : 0);
  for (let i = 0; i < n; i++) {
    const back = 0.6 + Math.random() * 1.2;               // from the tail half of the rail
    const x = board.x - f[0] * back + out[0] * 0.3, y = board.y - f[1] * back + out[1] * 0.3;
    const kick = sp * (0.25 + 0.35 * Math.random()) * (0.3 + Math.abs(board.steer));
    const vx = out[0] * kick - f[0] * sp * 0.15 + board.vx * 0.5, vy = out[1] * kick - f[1] * sp * 0.15 + board.vy * 0.5;
    emitRail([x, SEA + board.h + 0.1, -y], vx, 1.5 + Math.random() * (2 + 5 * Math.abs(board.steer)), -vy, 0.6 + Math.random() * 0.8);
  }
}
// the follow camera: behind the surfer; while riding, a little toward the shore so the face shows
const camGoal = new THREE.Vector3(), lookGoal = new THREE.Vector3();
let camInit = false;
// How fast the ride feels (none of this changes the physics). While riding, the camera sits
// closer and lower, lags a little behind (so on the drop you see the surfer fall away from
// it), widens its view as the speed builds, and shakes slightly at speed; droplets in the air
// stream past it. reduce-motion settings in the browser turn the shake off.
const SPEED_FX = {
  near: 1,        // 1: the close chase camera; 0: the old one, 13 m back and 7 m to the side
  lag: 1,         // how far the camera trails on the drop and when speeding up (0: locked on)
  fov: 16,        // degrees the view widens at full speed (62 at rest)
  shake: 1,       // 0: none
  motes: 1,       // droplets streaming past (0: none)
};
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
const fastness = () => board.mode === 'ride' ? smooth(10, 21, board.speed) : 0;
let fovNow = 62;
function updateSurfCam(dt) {
  const f = [Math.cos(board.heading), Math.sin(board.heading)];
  const riding = board.mode === 'ride';
  // lying on the board with a wave close behind: look back over your shoulder at it
  let lookBack = false;
  if (board.mode === 'sit' || board.mode === 'paddle') {
    const u = board.x * DIR[0] + board.y * DIR[1];
    for (const b of waves) if (b.active && u - b.u > 8 && u - b.u < 170) lookBack = true;
  }
  let cx, cy, ch;
  if (lookBack) {
    cx = board.x + DIR[0] * 9; cy = board.y + DIR[1] * 9; ch = SEA + board.h + 4;
    lookGoal.copy(W3(board.x - DIR[0] * 40, board.y - DIR[1] * 40, SEA + board.h + 4));
  } else if (riding) {
    // following along the line: up the wall behind the surfer, a little toward the shore, looking
    // down the line; the close camera is about 8 m back and 4.5 m out, under 2 m above the board
    const nr = SPEED_FX.near;
    const back = 13 - 5 * nr, out = 7 - 2.5 * nr, high = 2.5 - 0.7 * nr;
    cx = board.x + NRM[0] * back + DIR[0] * out; cy = board.y + NRM[1] * back + DIR[1] * out; ch = SEA + board.h + high;
    const ahead = 10 + 6 * nr;
    lookGoal.copy(W3(board.x - NRM[0] * ahead + DIR[0] * 1, board.y - NRM[1] * ahead + DIR[1] * 1, SEA + board.h - 0.5));
  } else {
    cx = board.x - f[0] * 11; cy = board.y - f[1] * 11; ch = SEA + board.h + 3.2;
    lookGoal.copy(W3(board.x + f[0] * 8, board.y + f[1] * 8, SEA + board.h + 1.2));
  }
  camGoal.copy(W3(cx, cy, ch));
  if (!camInit) { camera.position.copy(camGoal); camInit = true; }
  // follow: riding, a softer spring (more so up and down), so the camera trails on the drop
  const lag = riding ? SPEED_FX.lag : 0;
  const kh = 1 - Math.exp(-dt * (5 - 1.5 * lag)), kv = 1 - Math.exp(-dt * (5 - 2.6 * lag));
  const cp = camera.position;
  cp.x += (camGoal.x - cp.x) * kh; cp.z += (camGoal.z - cp.z) * kh; cp.y += (camGoal.y - cp.y) * kv;
  // never under the water, also while swinging round
  const floor = SEA + surface(cp.x, -cp.z, board.h) + 1.6 - 0.4 * (riding ? SPEED_FX.near : 0);   // the face being ridden, not the lip above it
  if (cp.y < floor) cp.y = floor;
  camera.lookAt(lookGoal);
  // a wider view as the speed builds
  const fast = fastness();
  fovNow += (62 + SPEED_FX.fov * fast - fovNow) * (1 - Math.exp(-dt * 2));
  if (Math.abs(camera.fov - fovNow) > 0.01) { camera.fov = fovNow; camera.updateProjectionMatrix(); }
  // a slight shake at speed, a few quick wobbles at once (never on reduce-motion)
  const sh = reduceMotion ? 0 : SPEED_FX.shake * fast;
  if (sh > 0) {
    const t = clock * 1.0;
    camera.rotateX(sh * 0.0035 * (Math.sin(t * 13.1) + 0.6 * Math.sin(t * 21.7 + 1.3)));
    camera.rotateY(sh * 0.0025 * (Math.sin(t * 11.3 + 2.1) + 0.5 * Math.sin(t * 17.9)));
    camera.rotateZ(sh * 0.004 * Math.sin(t * 7.7 + 0.4));
  }
}

// ---- your own eyes (POV) ----
// The camera sits at the surfer's eyes (the head is hidden; you see your own chest, arms, legs
// and board), so the pop-up, the drop and the crouch in the barrel move it as they move the head.
// Where it looks is steadier than a real head would be (surfers hold their heads still, and a
// picture that rolls with the board makes people sick): along the way you are going, tilted
// with the slope of the water ahead, rolling with only a share of the board (EYES.roll; H sets
// it to 0, a level horizon). Sitting with a wave coming, the head turns to watch it over the
// shoulder on the peak's side; once you paddle for it, you look ahead and down the face.
// Looking round yourself: the right stick, Q and E, or dragging on the picture.
const EYES = { fov: 70, roll: 0.3, near: 0.12 };
try { const s = JSON.parse(localStorage.getItem('bigwavepov:eyes') || '{}'); if (s.fov) EYES.fov = s.fov; if (s.roll != null) EYES.roll = s.roll; } catch {}
const saveEyes = () => { try { localStorage.setItem('bigwavepov:eyes', JSON.stringify({ fov: EYES.fov, roll: EYES.roll })); } catch {} };
const gaze = { yaw: 0, pitch: 0, dragging: false, dx: 0, dy: 0, back: 0 };
const eyeCam = { off: new THREE.Vector3(), yaw: 0, pitch: 0, roll: 0, ok: false };
const _eye = new THREE.Vector3(), _e = new THREE.Euler(0, 0, 0, 'YXZ');
const wrapA = a => Math.atan2(Math.sin(a), Math.cos(a));
function deadzone(v, d = 0.12) { return Math.abs(v) < d ? 0 : (v - Math.sign(v) * d) / (1 - d); }
// metres to the nearest wave coming up behind the board (none: null)
function waveBehind() {
  const u = board.x * DIR[0] + board.y * DIR[1]; let d = null;
  for (const b of waves) if (b.active && u - b.u > 0 && (d === null || u - b.u < d)) d = u - b.u;
  return d;
}
function updateEyesCam(dt) {
  const wiped = board.mode === 'wipe' || (board.mode === 'out' && board.wipeT > 0);
  const under = board.mode === 'wipe' && board.wipeT < 2.6;
  if (wiped) {
    // held under by the whitewater, then up for air (the picture is mostly hidden by #under)
    _eye.copy(W3(board.x, board.y, SEA + surface(board.x, board.y) + (under ? -1.8 : 0.3)));
    camera.position.copy(_eye); eyeCam.ok = false;
  } else {
    rider.group.updateMatrixWorld(true);
    rider.eyeAt(_eye);
    // the head steadies itself against the board's small jolts: its place relative to the board
    // is smoothed (not its place in the world, which would leave it behind at speed)
    _eye.sub(rider.group.position);
    // lying on the board the model's head is only a hand above the deck; a paddler arches the
    // chest and holds the head higher (and higher still to look back over a shoulder)
    _eye.y += (1 - smooth(0, 0.45, poseP)) * (0.2 + 0.12 * gaze.back);
    if (!eyeCam.ok) eyeCam.off.copy(_eye);
    eyeCam.off.lerp(_eye, 1 - Math.exp(-dt * 22));
    camera.position.copy(rider.group.position).add(eyeCam.off);
  }
  // (lighter than in the original: the water is drawn from below now, and shows through)
  $('under').style.opacity = under ? 0.45 : board.mode === 'wipe' ? 0.2 : 0;

  // which way the head faces. Riding: down the face on the drop, then down the line, at the wall
  // about 40 m ahead along the wave (so the face and the lip stay in view, and in the barrel you
  // look for the way out). Otherwise: along the board.
  const riding = board.mode === 'ride';
  let base = riding && board.speed > 2 ? Math.atan2(board.vy, board.vx) : board.heading, facePitch = null, line = 0;
  if (riding) {
    const w = waveAt(board.x, board.y);
    line = smooth(0.8, 1.8, board.standT);
    if (w && line > 0) {
      const v = board.x * NRM[0] + board.y * NRM[1];
      const [px, py] = toXY(w.b.u + 0.45 * w.H, v - 40);
      base += wrapA(Math.atan2(py - board.y, px - board.x) - base) * 0.8 * line;
      facePitch = Math.atan2(SEA + surface(px, py) - camera.position.y, Math.hypot(px - board.x, py - board.y)) - 0.1;
    }
  }
  // watching the wave come: sitting, from 260 m out; paddling, until it is 45 m behind you
  const d = (board.mode === 'sit' || board.mode === 'paddle') ? waveBehind() : null;
  const back = d !== null && d < (board.mode === 'sit' ? 260 : 170) && d > (board.mode === 'paddle' ? 45 : 10) ? 1 : 0;
  gaze.back += (back - gaze.back) * (1 - Math.exp(-dt * 2.2));
  // looking round: right stick, Q / E, a drag; each springs back when let go
  const pad = window.DualSense?.state;
  const kq = (keys.q || keys.Q ? 1 : 0) - (keys.e || keys.E ? 1 : 0);
  const wantYaw = Math.max(-2.8, Math.min(2.8, -2.7 * deadzone(pad ? pad.rx : 0) + 1.6 * kq + gaze.dx));
  const wantPitch = Math.max(-1.1, Math.min(0.9, -0.9 * deadzone(pad ? pad.ry : 0) + gaze.dy));
  const kl = 1 - Math.exp(-dt * 7);
  gaze.yaw += (wantYaw - gaze.yaw) * kl; gaze.pitch += (wantPitch - gaze.pitch) * kl;

  const yaw = base + gaze.back * HAND * 2.7 + gaze.yaw;
  // the slope of the water along the look and across it (from the board's own reading)
  const fx = Math.cos(yaw), fy = Math.sin(yaw), hx = board.hx || 0, hy = board.hy || 0;
  const along = hx * fx + hy * fy, across = -hx * fy + hy * fx;
  const facing = 1 - gaze.back;
  let pitchT = (riding ? -0.2 : board.mode === 'paddle' ? -0.06 : 0.0) + facing * 0.65 * Math.atan(along);
  if (facePitch !== null) pitchT += (facePitch - pitchT) * 0.7 * line;
  pitchT += gaze.pitch;
  // looking well round over a shoulder while lying down, your own back and legs would fill the
  // picture: the body is left out then (the board stays)
  rider.setPOV(!riding && Math.abs(gaze.back * 2.7 + Math.abs(gaze.yaw)) > 1.25 ? 'board' : true);
  const rollT = wiped ? 0 : EYES.roll * (-Math.atan(across) + (riding ? 0.35 * board.steer : 0));
  if (!eyeCam.ok) { eyeCam.yaw = yaw; eyeCam.pitch = pitchT; eyeCam.roll = rollT; eyeCam.ok = true; }
  const k = 1 - Math.exp(-dt * (riding ? 6 : 4));
  eyeCam.yaw += wrapA(yaw - eyeCam.yaw) * k;
  eyeCam.pitch += (pitchT - eyeCam.pitch) * k;
  eyeCam.roll += (rollT - eyeCam.roll) * k;
  _e.set(eyeCam.pitch, eyeCam.yaw - Math.PI / 2, eyeCam.roll, 'YXZ');
  camera.quaternion.setFromEuler(_e);
  // a little wider as the speed builds, and a slight shake (none on reduce-motion)
  const fast = fastness();
  fovNow += (EYES.fov + 10 * fast - fovNow) * (1 - Math.exp(-dt * 2));
  if (Math.abs(camera.fov - fovNow) > 0.01) { camera.fov = fovNow; camera.updateProjectionMatrix(); }
  const sh = reduceMotion ? 0 : 0.6 * SPEED_FX.shake * fast;
  if (sh > 0) {
    const t = clock;
    camera.rotateX(sh * 0.0035 * (Math.sin(t * 13.1) + 0.6 * Math.sin(t * 21.7 + 1.3)));
    camera.rotateY(sh * 0.0025 * (Math.sin(t * 11.3 + 2.1) + 0.5 * Math.sin(t * 17.9)));
  }
}
// dragging on the picture turns the head while held
renderer.domElement.addEventListener('pointerdown', e => { if (view === 'eyes') { gaze.dragging = true; renderer.domElement.setPointerCapture?.(e.pointerId); } });
renderer.domElement.addEventListener('pointermove', e => {
  if (!gaze.dragging) return;
  gaze.dx = Math.max(-2.8, Math.min(2.8, gaze.dx - e.movementX * 0.006));
  gaze.dy = Math.max(-1.1, Math.min(0.9, gaze.dy - e.movementY * 0.005));
});
for (const ev of ['pointerup', 'pointercancel']) renderer.domElement.addEventListener(ev, () => { gaze.dragging = false; gaze.dx = gaze.dy = 0; });
function switchCam() { if (isPlay(view) && !replay) { rideCam.ok = false; setView(view === 'eyes' ? 'surf' : 'eyes'); } }
function setFov(f) {
  EYES.fov = Math.max(50, Math.min(100, f)); saveEyes();
  $('fov').textContent = `Field of view ${EYES.fov}°`;
}
function setHorizon(r) {
  EYES.roll = r; saveEyes();
  $('horizon').textContent = r > 0 ? 'Horizon: rolls a little' : 'Horizon: level';
}

// droplets hanging in the air round the camera: they stay where they are in the world, so at
// speed they stream past it (the surest sign of speed, as dust in a car's headlights)
const NMOTE = 260, MOTE_R = 22;
const mo = { pos: new Float32Array(NMOTE * 3), init: false };
const MO = sprayPoints(NMOTE, 0.11, dot, { color: 0xf4f7fa }); mo.pos = MO.pos;
const moMat = MO.material; moMat.opacity = 0;
const motes = MO.mesh; scene.add(motes);
const _mv = new THREE.Vector3(), _md = new THREE.Vector3();
function placeMote(i, ahead) {
  // somewhere round the camera; ahead: in front, where it will come from
  camera.getWorldDirection(_md);
  const r = MOTE_R * (ahead ? 0.5 + 0.5 * Math.random() : Math.cbrt(Math.random()));
  _mv.set(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).normalize().multiplyScalar(r);
  if (ahead) _mv.addScaledVector(_md, MOTE_R * 0.6);
  mo.pos[3 * i] = camera.position.x + _mv.x;
  mo.pos[3 * i + 1] = Math.max(SEA + 0.4, camera.position.y + _mv.y * 0.5);
  mo.pos[3 * i + 2] = camera.position.z + _mv.z;
}
function updateMotes(dt) {
  const fast = fastness(), show = isPlay(view) && SPEED_FX.motes > 0 && fast > 0.02;
  motes.visible = show;
  if (!show) { mo.init = false; return; }
  if (!mo.init) { for (let i = 0; i < NMOTE; i++) placeMote(i, false); mo.init = true; }
  const n = Math.round(NMOTE * Q.fx);
  MO.setCount(n);
  for (let i = 0; i < n; i++) {
    mo.pos[3 * i + 1] -= 0.3 * dt;                           // settling slowly
    const dx = mo.pos[3 * i] - camera.position.x, dy = mo.pos[3 * i + 1] - camera.position.y, dz = mo.pos[3 * i + 2] - camera.position.z;
    if (dx * dx + dy * dy + dz * dz > MOTE_R * MOTE_R || mo.pos[3 * i + 1] < SEA + 0.2) placeMote(i, true);
  }
  moMat.opacity = 0.8 * fast * SPEED_FX.motes;
  MO.update();
}
function rideHud() {
  const sp = board.speed * 2.237;
  const state = { sit: 'sitting', paddle: 'paddling', ride: 'riding', wipe: 'wiped out', out: 'done' }[board.mode];
  let warn = '';
  if (board.mode === 'sit' || board.mode === 'paddle') {
    const w = waveAt(board.x, board.y);
    let next = null;
    for (const b of waves) if (b.active) { const u = board.x * DIR[0] + board.y * DIR[1]; if (b.u < u && (!next || b.u > next.u)) next = b; }
    if (next) {
      const u = board.x * DIR[0] + board.y * DIR[1], d = u - next.u;
      if (d < 70 && d > 10) warn = `Wave ${next.k + 1} is ${Math.round(d)} m behind you: paddle now!`;
      else if (d <= 150 && d >= 70) warn = `Wave ${next.k + 1} (${next.H0.toFixed(0)} m) coming, ${Math.round(d)} m out.`;
    }
  }
  $('rideState').textContent = `${state}, ${sp.toFixed(0)} mph` + (board.ride && board.mode === 'ride' ? `, ${Math.round(board.ride.dist || 0)} m along the wall` : '') +
    (best ? ` · best ${Math.round(best)} m` : '');
  $('rideMsg').textContent = warn || board.msg;
  gauges(sp);
}
// the large gauges at the lower left: speed, top speed, the wave where you are, the ride so far
let gLast = '';
function gauges(mph) {
  const r = board.ride, w = waveAt(board.x, board.y), riding = board.mode === 'ride';
  const t = r ? Math.min(clock, r.end ?? clock) - r.start : 0;
  const H = w && Math.abs(w.xrel) < STRIP - 10 ? w.H : null;
  const vals = [
    mph.toFixed(0), `${(mph * 1.609).toFixed(0)} km/h`,
    board.topSpeed > 0 ? `${(board.topSpeed * 2.237).toFixed(0)} mph` : '–',
    H ? `${(H * 3.281).toFixed(0)} ft (${H.toFixed(1)} m)` : '–',
    r ? `${Math.round(r.dist || 0)} of ${WALL} m` : '–',
    r ? `${t.toFixed(1)} s` : '–',
    r ? `${r.barrel.toFixed(1)} s` : '–',
  ];
  const key = vals.join('|') + (riding && board.inBarrel);
  if (key === gLast) return;
  gLast = key;
  ['gSpeed', 'gKmh', 'gTop', 'gWave', 'gDist', 'gTime', 'gBarrel'].forEach((id, i) => { $(id).textContent = vals[i]; });
  const inB = riding && !!board.inBarrel;
  $('gauges').classList.toggle('barrel', inB);
  $('gBarrelNow').hidden = !inB;
}

// ---- interface ----
const SITE = wave.site || 'Mavericks';
document.title = `${SITE}, ${wave.label || '11 December 2015'}`;
$('title').textContent = `${SITE}, ${wave.label || '11 December 2015, morning'}`;
if (dayList.length) {
  $('day').innerHTML = dayList.map(d => `<option value="${d.day}">${d.label}: buoy ${d.Hs_m} m, sets about ${Math.round(d.set_m)} m</option>`).join('');
  $('day').value = wave.day || dayList[0].day;
  $('day').onchange = () => { const q = new URLSearchParams(location.search); q.set('day', $('day').value); q.delete('t'); location.search = q.toString(); };
} else $('day').hidden = true;
// the spot: a menu beside the day's
{
  const sel = document.createElement('select'); sel.id = 'spot'; sel.className = $('day').className; sel.setAttribute('aria-label', 'Surf spot');
  sel.innerHTML = [['', 'Mavericks, California'], ['teahupoo', "Teahupo'o, Tahiti"]].map(([v, l]) => `<option value="${v}">${l}</option>`).join('');
  sel.value = SPOT; sel.style.cssText = 'display:block;margin-bottom:6px;';
  sel.onchange = () => { const q = new URLSearchParams(location.search); if (sel.value) q.set('spot', sel.value); else q.delete('spot'); q.delete('day'); q.delete('t'); location.search = q.toString(); };
  $('day').before(sel);
}
$('buoy').textContent = `${wave.buoy.Hs_m} m at ${wave.buoy.period_s} s from ${wave.buoy.from_deg}° (${wave.buoy.source || 'Half Moon Bay buoy 46012'}); ` +
  (wave.tide_note || `tide ${wave.tide_m_above_MLLW} m above low water`);
$('note').textContent = `Seabed: ${wave.seabed_note || "NOAA's 3 m survey"}. Size, speed and where it breaks: the wave model run on that swell. ` +
  `Peels ${HAND > 0 ? 'right' : 'left'} along a ${WALL} m wall, as published. The break point runs at ${PEEL.toFixed(1)} m/s, so a surfer must go about ` +
  `${Math.hypot(C, PEEL).toFixed(0)} m/s (${(Math.hypot(C, PEEL) * 2.237).toFixed(0)} mph).`;
document.querySelectorAll('[data-view]').forEach(b => b.onclick = () => { rideCam.ok = false; setView(b.dataset.view); $('bar').classList.remove('open'); $('menu').setAttribute('aria-expanded', 'false'); });
renderer.domElement.addEventListener('pointerdown', () => { $('bar').classList.remove('open'); $('menu').setAttribute('aria-expanded', 'false'); });
$('menu').onclick = () => { const o = $('bar').classList.toggle('open'); $('menu').setAttribute('aria-expanded', String(o)); };
// the menu sits just under the panel at the top left, whatever its height
new ResizeObserver(() => document.body.style.setProperty('--hudH', $('hud').offsetHeight + 'px')).observe($('hud'));
document.querySelectorAll('[data-speed]').forEach(b => b.onclick = () => {
  speed = +b.dataset.speed; document.querySelectorAll('[data-speed]').forEach(x => x.classList.toggle('on', x === b));
});
$('pause').onclick = () => { paused = !paused; $('pause').textContent = paused ? 'Play' : 'Pause'; };
$('nextset').onclick = () => resetSet(clock + 1);
addEventListener('resize', () => { if (Q.tier) applySize(); });

function hud() {
  // the wave breaking on the wall now, or else the next one coming in
  const s = stations.findIndex(v => v >= V_PK);
  const now = currentWave();
  if (!now) { $('wave').textContent = 'lull: waiting for the next set'; return; }
  const ft = (now.H0 * 3.281).toFixed(0);
  const state = now.tau[s] < 0 ? 'coming in' : 'breaking';
  $('wave').textContent = `wave ${now.k + 1} of ${waves.filter(b => !b.off).length}, ${now.H0.toFixed(1)} m (${ft} ft) at the peak, ${state}; travelling ${C} m/s`;
}

// ---- sound ----
// the listener is the camera: how loud the breaking waves are depends on how near and how big
const sound = new Sound();
try { sound.on = localStorage.getItem('bigwavepov:sound') !== 'off'; } catch {}
$('sound').textContent = sound.on ? 'Sound on' : 'Sound off'; $('sound').classList.toggle('on', sound.on);
$('sound').onclick = () => {
  sound.setOn(!sound.on); $('sound').textContent = sound.on ? 'Sound on' : 'Sound off'; $('sound').classList.toggle('on', sound.on);
  try { localStorage.setItem('bigwavepov:sound', sound.on ? 'on' : 'off'); } catch {}
};
for (const ev of ['pointerdown', 'keydown']) addEventListener(ev, () => sound.start(), { capture: true });
const _cp = new THREE.Vector3();
let lastImpacts = [];
function listen(dt) {
  _cp.copy(camera.position);
  let roar = 0, hiss = 0; const impacts = [];
  for (const b of waves) {
    if (!b.active) { b.prevTau = null; continue; }
    const prev = b.prevTau || (b.prevTau = new Float32Array(stations.length).fill(NaN));
    for (let s = 0; s < stations.length; s += 2) {
      const tau = b.tau[s], H = b.H[s];
      if (!(tau > -0.5) || tau > LIP + 25 || H < 1.5) { prev[s] = tau; continue; }
      const p = b.point(s, CREST), d = Math.hypot(p[0] - _cp.x, p[1] - _cp.y, p[2] - _cp.z);
      const near = 1 / (1 + (d / 120) ** 2), size = H / 13 * breakPower(stations[s]);
      const w = (stations[Math.min(s + 2, stations.length - 1)] - stations[s]) / 6;   // per 3 m of crest
      roar += w * size * near * (tau < 0 ? 0 : tau < LIP ? 0.4 * tau / LIP : Math.exp(-(tau - LIP) / 8));
      hiss += w * size * near * (tau > LIP ? Math.exp(-(tau - LIP) / 12) : 0);
      if (prev[s] < LIP && tau >= LIP) impacts.push(Math.min(1, size * (1.2 / (1 + (d / 60) ** 1.5))));
      prev[s] = tau;
    }
  }
  const surfing = isPlay(view);
  lastImpacts = impacts;
  sound.update(dt, {
    roar: 1 - Math.exp(-roar / 1.5), hiss: 1 - Math.exp(-hiss / 2), impacts,
    speed: surfing && board.mode === 'ride' ? board.speed : 0, steer: surfing ? Math.abs(board.steer) : 0,
    paddling: surfing && board.mode === 'paddle', underwater: surfing && board.mode === 'wipe' && board.wipeT < 3,
    sea: view === 'cliff' || view === 'aerial' ? 0.6 : 1,
  });
}

// ---- a PS5 controller: rumble, and (over WebHID) R2's resistance ----
// shared/dualsense.js reads it either way: as a plain gamepad (any browser, after a button
// press; coarse rumble at best), or directly over WebHID once "PS5 controller" is clicked
// (Chrome or Edge; full rumble and trigger resistance, by USB cable or Bluetooth).
const haptics = new Haptics();
try { haptics.on = localStorage.getItem('bigwavepov:rumble') !== 'off'; } catch {}
const DS = window.DualSense;
function padLabel(st) {
  return { usb: 'PS5 controller: connected (USB)', bt: 'PS5 controller: connected (Bluetooth)', gamepad: 'Controller found: click for full rumble',
    unsupported: 'PS5 controller: needs Chrome or Edge', blocked: 'PS5 controller: not allowed on this page', error: 'PS5 controller: try again' }[st] || 'Connect PS5 controller';
}
if (DS) {
  $('ps5').textContent = padLabel(DS.status);
  $('ps5').onclick = () => DS.connect();
  DS.on('status', st => { $('ps5').textContent = padLabel(st); $('ps5').classList.toggle('on', st === 'usb' || st === 'bt' || st === 'gamepad'); });
  DS.on('log', m => console.log('[controller]', m));
  DS.on('button', (n, down) => {
    if (!down) return;
    sound.start();
    if (n === 'circle') toLineup();
    else if (n === 'triangle') switchCam();
    else if (n === 'square') replay ? endReplay() : startReplay();
    else if (n === 'options') $('pause').click();
    else if (n === 'up') resetSet(clock + 1);
    else if (n === 'l1' || n === 'r1') setFov(EYES.fov + (n === 'r1' ? 5 : -5));
    else if (n === 'create') $('assist').click();
    else if (n === 'touchpad') setHorizon(EYES.roll > 0 ? 0 : 0.3);
  });
} else $('ps5').hidden = true;
$('rumble').textContent = haptics.on ? 'Rumble on' : 'Rumble off'; $('rumble').classList.toggle('on', haptics.on);
$('rumble').onclick = () => {
  haptics.setOn(!haptics.on); $('rumble').textContent = haptics.on ? 'Rumble on' : 'Rumble off'; $('rumble').classList.toggle('on', haptics.on);
  try { localStorage.setItem('bigwavepov:rumble', haptics.on ? 'on' : 'off'); } catch {}
};
$('fov').onclick = () => setFov(EYES.fov >= 90 ? 60 : EYES.fov + 10);
$('horizon').onclick = () => setHorizon(EYES.roll > 0 ? 0 : 0.3);
setFov(EYES.fov); setHorizon(EYES.roll);

// ---- the replay ----
// Every frame in the Surf view is kept (the last minute). After a ride the replay plays it again at
// half speed, from 3 s before the take-off to 3 s after the end, with the same set of waves
// rebuilt from the same numbers, seen from the cliff, from the channel, or from the water.
const rec = [];
let replay = null;
function record(f) {
  rec.push(f);
  while (rec.length && rec[0].t < clock - 60) rec.shift();
}
function setNow() { return { setStart, lull, waves: waves.map(b => ({ H0: b.H0, t0: b.t0, off: b.off, broke: Float64Array.from(b.broke) })) }; }
function setRestore(st, keepBroke) {
  setStart = st.setStart; lull = st.lull;
  waves.forEach((b, i) => { const w = st.waves[i]; b.H0 = w.H0; b.t0 = w.t0; b.off = w.off; if (keepBroke) b.broke.set(w.broke); else b.broke.fill(NaN); });
}
function frameAt(t) {
  let lo = 0, hi = rec.length - 1;
  if (t <= rec[0].t) return rec[0]; if (t >= rec[hi].t) return rec[hi];
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (rec[m].t <= t) lo = m; else hi = m; }
  const a = rec[lo], b = rec[hi], k = (t - a.t) / Math.max(1e-6, b.t - a.t), o = { ...a };
  for (const key of ['x', 'y', 'h', 'vx', 'vy', 'steer', 'hx', 'hy', 'wipeT', 'pop', 'crouch', 'tuck']) o[key] = a[key] + (b[key] - a[key]) * k;
  o.hd = a.hd + Math.atan2(Math.sin(b.hd - a.hd), Math.cos(b.hd - a.hd)) * k; o.t = t;
  return o;
}
const RCAMS = ['water', 'cliff', 'channel'];
function startReplay() {
  const r = board.ride; if (!r || !r.set || !rec.length || replay) return;
  const t0 = Math.max(r.start - 3, rec[0].t), t1 = Math.min(r.end + 3, rec[rec.length - 1].t);
  if (t1 - t0 < 1) return;
  replay = { t: t0, t0, t1, rate: 0.5, cam: 'auto', back: { clock, set: setNow() }, camPos: null };
  setRestore(r.set, false);
  $('replayBar').hidden = false; $('pad').hidden = true; $('ride').hidden = true; $('gauges').hidden = true;
  rider.setPOV(false); $('under').style.opacity = 0; document.body.classList.remove('immersed');
  if (view === 'eyes') { camera.near = 0.3; camera.far = 30000; }
  showReplayButtons();
}
function endReplay() {
  if (!replay) return;
  clock = replay.back.clock; setRestore(replay.back.set, true);
  replay = null; camInit = false;
  $('replayBar').hidden = true; $('pad').hidden = $('ride').hidden = $('gauges').hidden = !isPlay(view);
  rider.setPOV(view === 'eyes'); eyeCam.ok = false;
  camera.near = view === 'eyes' ? EYES.near : 0.3; camera.far = view === 'eyes' ? 22000 : 30000; camera.updateProjectionMatrix();
}
function showReplayButtons() {
  document.querySelectorAll('[data-rcam]').forEach(b => b.classList.toggle('on', b.dataset.rcam === replay.cam));
  $('rslow').classList.toggle('on', replay.rate < 1);
}
document.querySelectorAll('[data-rcam]').forEach(b => b.onclick = () => { if (replay) { replay.cam = b.dataset.rcam; replay.camPos = null; showReplayButtons(); } });
$('rslow').onclick = () => { if (replay) { replay.rate = replay.rate < 1 ? 1 : 0.5; showReplayButtons(); } };
$('rexit').onclick = () => endReplay();
$('replayBtn').onclick = () => startReplay();
addEventListener('keydown', e => { if (e.key === 'v' || e.key === 'V') replay ? endReplay() : startReplay(); if (e.key === 'Escape') endReplay(); });
const _look = new THREE.Vector3(), _goal = new THREE.Vector3();
function replayCamera(f, dt) {
  let cam = replay.cam;
  if (cam === 'auto') cam = RCAMS[Math.min(2, Math.floor(3 * (replay.t - replay.t0) / (replay.t1 - replay.t0)))];
  if (cam !== replay.lastCam) { replay.lastCam = cam; replay.camPos = null; }
  _look.copy(W3(f.x, f.y, SEA + f.h + 1));
  if (cam === 'cliff' || cam === 'channel') {
    // a long lens on a tripod: fixed place, turning to follow, zoomed so the wave fills the frame
    if (!replay.camPos) replay.camPos = cam === 'cliff' ? W3(cliff.x, cliff.y, cliff.z + 2) : (() => { const [x, y] = toXY(240, V_PK - WALL - 140); return W3(x, y, SEA + 5); })();
    camera.position.copy(replay.camPos);
    if (cam === 'channel') camera.position.y = SEA + surface(camera.position.x, -camera.position.z) + 5;
    const d = camera.position.distanceTo(_look);
    camera.fov = THREE.MathUtils.radToDeg(2 * Math.atan(20 / d));   // about 40 m across at the surfer
  } else {
    // from the water: a photographer on a ski, on the shoulder ahead, staying level with the surfer
    const H = (waveAt(f.x, f.y) || { H: 10 }).H;
    const [gx, gy] = [f.x - NRM[0] * 45 + DIR[0] * 1.2 * H, f.y - NRM[1] * 45 + DIR[1] * 1.2 * H];
    _goal.copy(W3(gx, gy, SEA + Math.max(0, surface(gx, gy)) + 2.5));
    if (!replay.camPos) replay.camPos = _goal.clone();
    replay.camPos.lerp(_goal, 1 - Math.exp(-dt * 3));
    camera.position.copy(replay.camPos);
    camera.fov = 58;
  }
  camera.updateProjectionMatrix();
  camera.lookAt(_look);
}
function stepReplay(dtReal) {
  const dt = paused ? 0 : dtReal * replay.rate;
  replay.t += dt;
  if (replay.t >= replay.t1) { endReplay(); return; }
  clock = replay.t;
  common.uTime.value = clock;
  updateWaves(clock); updatePuffs(clock);
  if (dt > 0) { updateSpray(dt); updateMist(dt); updateFoam(dt); boardSprayParticles(dt); }
  const f = frameAt(replay.t);
  placeFrom(f);
  // rail spray, as it was thrown
  if (dt > 0 && f.riding && f.pop > 0.6) railFrom(f, dt);
  replayCamera(f, Math.max(dt, 0.016));
  motes.visible = false; mo.init = false;
  $('replayTime').textContent = `${(replay.t - replay.t0).toFixed(1)} / ${(replay.t1 - replay.t0).toFixed(1)} s`;
  if (dt > 0) listen(dt);
  updateOcean(clock, dt);
  pipeline.render();
}

// ---- loop ----
// address options: ?t=35 (start the clock there), &view=aerial, &pause=1
const P = new URLSearchParams(location.search);
if (P.has('t')) clock = +P.get('t');
if (P.has('pause')) { paused = true; $('pause').textContent = 'Play'; }
setView(P.get('view') || 'eyes');
$('loading').remove(); $('hud').hidden = false; $('bar').hidden = false;
let last = performance.now(), cpuMs = 0;

// ---- the picture: the scene, then SSR (High, Ultra), bloom, tone mapping, FXAA ----
// SSR mirrors what is on screen. The water tells it how reflective each pixel is (its Fresnel
// term, nothing under foam) in the alpha of the normal attachment; everything else is 0 there,
// so SSR traces only water. Its reflections are added to the water's own (the sky): SSR_K sets
// how strongly.
const pipeline = new THREE.RenderPipeline(renderer);
pipeline.outputColorTransform = false;
const SSR_K = uniform(1.0);
const uNear = uniform(0.1), uFar = uniform(30000);       // the camera's, for the depth buffer (set each frame)
const waterMats = [ocean.material, oceanNear.material, wmat];
let disposables = [];
function buildPipeline(T) {
  for (const d of disposables) d?.dispose?.();
  disposables = [];
  setSSR(!!T.ssr, waterMats);
  const scenePass = pass(scene, camera);
  disposables.push(scenePass);
  if (T.ssr) {
    scenePass.setMRT(mrt({ output, normal: vec4(packNormalToRGB(normalView), float(0)), sky: vec4(0) }));
    scenePass.getTexture('normal').type = THREE.UnsignedByteType;
  }
  const color = scenePass.getTextureNode('output');
  let hdr = color;
  if (T.ssr) {
    const depth = scenePass.getTextureNode('depth'), nTex = scenePass.getTextureNode('normal');
    const normal = sample(uv => unpackRGBToNormal(nTex.sample(uv).rgb));
    // SSR traces at reduced resolution, so it returns the unweighted reflection (weight 1 wherever the water
    // reflects) and the full-resolution reflectivity is applied below; weighting at half resolution left
    // black specks where neighbouring texels of a swell reflect very differently
    const s = ssr(color, depth, normal, { metalnessNode: step(0.004, nTex.a), roughnessNode: float(0.04), camera });
    s.quality.value = T.ssr.quality; s.maxDistance.value = 160; s.thickness.value = 0.8;
    s.resolutionScale = T.ssr.res;
    // read the reflection texture unfiltered: a filtered edge mixes "hit" and "missed" texels, and the
    // sky swap below then leaves a dark ring around every reflection when SSR runs at half resolution
    const rt = s._blurRenderTarget?.texture;
    if (rt) { rt.magFilter = THREE.NearestFilter; rt.minFilter = THREE.NearestMipmapNearestFilter; }
    disposables.push(s);
    // where a reflected ray hits something on screen, that thing replaces the sky the water was reflecting
    // (adding it on top would count the reflection twice); SSR's own distance falloff applies to both
    const sky = scenePass.getTextureNode('sky');
    // keep only reflections of things standing well clear of the water's own plane (the wave face and lip,
    // the cliffs, the rider): rays that merely catch the back of the next swell, or graze into the far sea,
    // came out as dark dashes at half resolution. Both are judged from the hit's height above the plane
    // (hit distance × n·V) and its distance, faded out from 1 to 3 m and from 90 to 220 m
    const hit = step(0.001, s.a), above = s.a.mul(sky.a), fall = clamp(float(1).sub(above.div(s.maxDistance)), 0, 1);
    const near = smoothstep(1, 3, above).mul(float(1).sub(smoothstep(90, 220, s.a)));
    hdr = vec4(max(hdr.rgb.add(s.rgb.sub(sky.rgb.mul(hit).mul(fall.mul(fall))).mul(near).mul(nTex.a).mul(SSR_K)), 0), 1);
    const SD = new URLSearchParams(location.search).get('ssrdbg');   // ?ssrdbg=d|rgb|sky|a: SSR's parts, for tuning
    if (SD === 'd') { const d = s.rgb.sub(sky.rgb.mul(hit).mul(fall.mul(fall))).mul(near).mul(nTex.a); hdr = vec4(max(d.r, 0).mul(2), max(d.r.negate(), 0).mul(2), hit.mul(0.3), 1); }
    if (SD === 'rgb') hdr = vec4(s.rgb, 1);
    if (SD === 'sky') hdr = vec4(sky.rgb.mul(hit), 1);
    if (SD === 'a') hdr = vec4(s.a.div(200), nTex.a, sky.a, 1);
  }
  // Under water: the picture wobbles a little, and with distance everything fades into the water's
  // colour, red first (the same extinction as the water's colour above), darker the deeper the eye.
  {
    const w = common.uUnder, t = common.uTime;
    const q = uv().add(vec2(sin(uv().y.mul(40).add(t.mul(2.1))), sin(uv().x.mul(33).add(t.mul(1.7)))).mul(0.0025).mul(w));
    const dist = perspectiveDepthToViewZ(scenePass.getTextureNode('depth').sample(q).r, uNear, uFar).negate();
    const Tr = exp(common.uSigma.mul(0.8).add(0.03).mul(dist).negate());
    const light = exp(common.uSigma.mul(common.uCamDepth).negate());
    const water = common.uShallow.mul(common.uSkyZenith.mul(common.uAmbient).mul(2.2).add(common.uSunColor.mul(0.3))).mul(light);
    const seen = (T.ssr ? hdr.rgb : color.sample(q).rgb).mul(Tr).add(water.mul(vec3(1).sub(Tr)));
    hdr = vec4(mix(hdr.rgb, seen, w), 1);
  }
  if (T.bloom) {
    const b = bloom(hdr, T.bloom.strength, T.bloom.radius, T.bloom.threshold);
    b.setResolutionScale(T.bloom.res);
    disposables.push(b);
    hdr = vec4(hdr.rgb.add(b.rgb), 1);
  }
  let out = renderOutput(hdr);
  if (T.aa === 'fxaa') out = fxaa(out);
  pipeline.outputNode = out;
  pipeline.needsUpdate = true;
}
function applySize() {
  const T = TIERS[Q.tier];
  renderer.setPixelRatio(Math.min(devicePixelRatio, T.maxDpr) * Q.scale);
  renderer.setSize(innerWidth, innerHeight);
  camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix();
}
function setTier(key) {
  const T = TIERS[key];
  Q.tier = key; Q.fx = T.fx; Q.scale = T.scale;
  if (fft) fft.every = key === 'low' ? 2 : 1;           // the chop at half the frame rate on Low
  applySize();
  buildPipeline(T);
  showGfx();
}
function showGfx(note) {
  $('gfx').textContent = `${backendName} · ${TIERS[Q.tier].label}${Q.auto ? ' (auto)' : ''}` + (note ? ` · ${note}` : Q.fps ? ` · ${Q.fps.toFixed(0)} fps` : '');
  $('tier').value = Q.auto ? 'auto' : Q.tier;
}
// the measurement (Daughter's): the frame time over 90 frames, half median and half mean; under
// 18.5 ms a step up (kept only if it stays under 19.5), over 34 ms a step down
const sleep = ms => new Promise(r => setTimeout(r, ms));
const FT = { list: [], on: false, slow: 0 };
async function measure(n) {
  FT.list.length = 0; FT.on = true;
  const t0 = performance.now();
  while (FT.list.length < n) { if (performance.now() - t0 > 8000) { FT.on = false; return null; } await sleep(50); }
  FT.on = false;
  const v = [...FT.list].sort((a, b) => a - b);
  return v[Math.floor(v.length / 2)] * 0.5 + v.reduce((a, b) => a + b, 0) / v.length * 0.5;
}
async function runBenchmark() {
  showGfx('measuring…');
  await sleep(1500);                                      // the first frames compile shaders
  let ms = await measure(90);
  if (ms !== null && Q.auto) {
    const idx = ORDER.indexOf(Q.tier), top = isWebGPU ? 3 : 1;
    if (ms < 18.5 && idx < top) {
      const prev = Q.tier;
      setTier(ORDER[idx + 1]); await sleep(1200);
      const ms2 = await measure(90);
      if (ms2 === null || ms2 > 19.5) setTier(prev); else ms = ms2;
    } else if (ms > 34 && idx > 0) {
      setTier(ORDER[idx - 1]); await sleep(1200);
      const ms2 = await measure(90); if (ms2 !== null) ms = ms2;
    }
  }
  Q.fps = ms ? 1000 / ms : null;
  showGfx();
}
// while playing on Auto: below 30 frames a second for 4 s, first a little less resolution, then a tier down
function watchSpeed(ms) {
  if (FT.on) { FT.list.push(ms); return; }
  if (!Q.auto || document.hidden || ms > 250) return;
  FT.slow = ms > 1000 / 30 ? FT.slow + ms : 0;
  if (FT.slow > 4000) {
    FT.slow = 0;
    const T = TIERS[Q.tier];
    if (Q.scale - 0.1 >= T.minScale - 1e-6) { Q.scale -= 0.1; applySize(); }
    else if (ORDER.indexOf(Q.tier) > 0) setTier(ORDER[ORDER.indexOf(Q.tier) - 1]);
  }
}
$('tier').onchange = () => {
  const k = $('tier').value;
  if (k === 'auto') { Q.auto = true; setTier(isWebGPU ? 'high' : 'medium'); runBenchmark(); }
  else { Q.auto = false; setTier(k); Q.fps = null; showGfx(); }
};
{
  const want = P.get('tier');
  if (TIERS[want]) { Q.auto = false; setTier(want); }
  else setTier(coarse ? (isWebGPU ? 'medium' : 'low') : isWebGPU ? 'high' : 'medium');
}
window.__mav = { get clock() { return clock; }, set clock(v) { clock = v; }, waves, setView, resetSet, stations, camera, controls, cliff, elev, marks, W3,
  board, keys, toLineup, waveAt, surface, toXY, rider, haptics, EYES, gaze, eyeCam, get view() { return view; }, HANDKEY: HAND > 0 ? 'ArrowLeft' : 'ArrowRight',
  pause(p) { paused = p; }, get cpuMs() { return cpuMs; }, Q, setTier, TIERS, renderer, isWebGPU, pipeline, SSR_K, scene, sound, SPEED_FX,
  get assistOn() { return assistOn; }, set assistOn(v) { assistOn = v; $('assist').classList.toggle('on', v); },
  // for tests: run the game without drawing, `ctl(state)` pressing keys each frame (1/30 s), until it returns true
  sim(ctl, maxT = 60) {
    const t0 = clock, dt = 1 / 30;
    while (clock - t0 < maxT) {
      clock += dt;
      if (waves.every(b => b.off || U0 + C * (clock - setStart - b.t0) > U_END)) resetSet(clock + lull);
      updateWaves(clock); updateSurfer(dt);
      if (ctl({ clock, board, wave: waveAt(board.x, board.y), keys, DIR, NRM, A, C, PEEL })) break;
    }
    return { clock, mode: board.mode, msg: board.msg, ride: board.ride && { ...board.ride, t: clock - board.ride.start }, top: board.topSpeed };
  } };
renderer.setAnimationLoop(() => {
  const nowMs = performance.now(); let dt = Math.min(0.05, (nowMs - last) / 1000);
  watchSpeed(nowMs - last); last = nowMs;
  if (replay) { haptics.update(0, { active: false }); return stepReplay(dt); }
  if (paused) dt = 0; else dt *= speed;
  clock += dt;
  common.uTime.value = clock;
  if (waves.every(b => b.off || U0 + C * (clock - setStart - b.t0) > U_END)) resetSet(clock + lull);
  const c0 = performance.now();
  updateWaves(clock); updatePuffs(clock);
  if (dt > 0) { updateSpray(dt); updateMist(dt); updateFoam(dt); }
  cpuMs = cpuMs * 0.95 + (performance.now() - c0) * 0.05;
  document.body.classList.toggle('immersed', view === 'eyes' && !replay && (board.mode === 'ride' || board.mode === 'wipe'));
  if (isPlay(view)) {
    if (dt > 0) { updateSurfer(dt); boardSpray(dt); }
    placeSurfer(Math.max(dt, 0.016));
    if (view === 'eyes') updateEyesCam(Math.max(dt, 0.016)); else updateSurfCam(Math.max(dt, 0.016));
    updateMotes(dt);
    rideHud();
  }
  if (!isPlay(view)) motes.visible = false;
  if (view === 'ride') updateRide(Math.max(dt, 0.016));
  if (view === 'lineup' || view === 'channel') {        // on a board or a boat: rise and fall with the swell
    const x = camera.position.x, y = -camera.position.z;
    const target = SEA + surface(x, y) + (view === 'lineup' ? 1.2 : 5);
    camera.position.y += (target - camera.position.y) * Math.min(1, 6 * Math.max(dt, 0.016));
  }
  if (view === 'free') controls.update();
  hud();
  if (dt > 0) listen(dt);
  haptics.update(dt, { active: isPlay(view), clock, mode: board.mode, h: board.h, speed: board.speed, steer: board.steer,
    pop: poseP, inBarrel: board.mode === 'ride' && board.inBarrel, wipeT: board.wipeT, impacts: lastImpacts });
  updateOcean(clock, dt);
  pipeline.render();
});
if (Q.auto) runBenchmark();
