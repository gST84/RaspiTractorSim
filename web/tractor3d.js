// 3D tractor on the page Tractor, just for fun: WebGL 1 without a library (the Pi often runs without internet and the
// online demo loads nothing from elsewhere). It shows live what the simulator does: the lights, front and rear hitch,
// steering angle, wheels and PTOs turning, direction of travel, heading and the stop switch.
//
// Model axes: x = left, y = up, z = forward (right-handed). The rear axle is at z = 0, the front axle at
// z = DIM.wheelbase. The tractor stays at the origin; the field slides and turns underneath it.
import { h, fmt } from './util.js';

// ---------- kinematics (pure, tested in tests/js/test_tractor3d.mjs)
export const DIM = { wheelbase: 2.8, rearTrack: 2.0, frontTrack: 1.9, rearR: 0.85, frontR: 0.6, maxSteer: 40 * Math.PI / 180 };
const RAD = Math.PI / 180;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** Signed ground speed in m/s, negative when driving backwards (drive.direction 0, as Sim.step). */
export function groundSpeed(V) {
  const v = Math.max(0, Number(V['drive.speed']) || 0) / 3.6;
  return V['drive.direction'] === 0 ? -v : v;
}

/** Speed of the tread in m/s: ground speed × (1 + slip), as Sim.wheel_speed. */
export const wheelSpeed = (V) => groundSpeed(V) * (1 + (Number(V['drive.slip']) || 0) / 100);

/** Revolutions per minute of a wheel with radius r (m) at tread speed v (m/s). */
export const wheelRpm = (v, r) => (v / (2 * Math.PI * r)) * 60;

/** Angle in degrees, brought to −180…180. */
export const wrap180 = (d) => ((((d + 180) % 360) + 360) % 360) - 180;

/** Steering angle in rad (+ = right) from the turn rate (°/s, + = clockwise) and the signed speed (m/s), bicycle model
 *  δ = atan(L·ω / v). null when standing still: the turn rate then says nothing about the steering. */
export function steerAngle(rate, v, L = DIM.wheelbase, max = DIM.maxSteer) {
  if (Math.abs(v) < 0.05) return null;
  return clamp(Math.atan((L * rate * RAD) / v), -max, max);
}

/** Angles of the left and right front wheel (Ackermann) for the steering angle δ of the bicycle model. */
export function ackermann(d, L = DIM.wheelbase, t = DIM.frontTrack) {
  if (Math.abs(d) < 1e-6) return [0, 0];
  const R = L / Math.tan(d); // signed, + = turning right: the left wheel is then on the outside
  return [Math.atan(L / (R + t / 2)), Math.atan(L / (R - t / 2))];
}

/** Angle of the lower links (rad, + = up) for a hitch position in %. */
export const hitchAngle = (pos, down, up) => down + ((up - down) * clamp(Number(pos) || 0, 0, 100)) / 100;

/** Follows the heading of the 'live' messages (about three a second) and draws it smoothly in between. Also
 *  measures the turn rate, so the autopilot of the task controller steers the wheels too. */
export class HeadingTracker {
  constructor() { this.reset(); }
  reset() { this.h = null; this.t = 0; this.rate = 0; this.shown = 0; }
  /** Heading h (°) from the simulator, received at time t (s). */
  push(h, t) {
    if (typeof h !== 'number' || !Number.isFinite(h)) return;
    if (this.h === null) { this.h = h; this.t = t; this.shown = h; return; }
    const dt = t - this.t;
    if (dt < 0.03) return; // two messages at once: measure over the next interval
    const r = wrap180(h - this.h) / dt;
    if (Math.abs(r) > 120 || dt > 3) { this.rate = 0; this.shown = h; } // set by hand, position reset or a long pause
    else this.rate += (r - this.rate) * Math.min(1, dt / 0.6);
    this.h = h;
    this.t = t;
  }
  /** Heading to draw at time t, dt after the previous frame. */
  at(t, dt) {
    if (this.h === null) return 0;
    const target = this.h + this.rate * clamp(t - this.t, 0, 1);
    this.shown = (this.shown + wrap180(target - this.shown) * Math.min(1, dt * 6) + 360) % 360;
    return this.shown;
  }
  get busy() { return this.h !== null && (Math.abs(this.rate) > 0.01 || Math.abs(wrap180(this.h - this.shown)) > 0.01); }
}

// ---------- 4×4 matrices (column-major, as WebGL wants them)
const M4 = () => { const m = new Float32Array(16); m[0] = m[5] = m[10] = m[15] = 1; return m; };
function mul(a, b) {
  const o = new Float32Array(16);
  for (let c = 0; c < 4; c++) {
    const b0 = b[c * 4], b1 = b[c * 4 + 1], b2 = b[c * 4 + 2], b3 = b[c * 4 + 3];
    for (let r = 0; r < 4; r++) o[c * 4 + r] = a[r] * b0 + a[4 + r] * b1 + a[8 + r] * b2 + a[12 + r] * b3;
  }
  return o;
}
const chain = (...ms) => ms.reduce(mul);
const tr = (x, y, z) => { const m = M4(); m[12] = x; m[13] = y; m[14] = z; return m; };
const sc = (x, y = x, z = x) => { const m = M4(); m[0] = x; m[5] = y; m[10] = z; return m; };
const rx = (a) => { const m = M4(), c = Math.cos(a), s = Math.sin(a); m[5] = c; m[6] = s; m[9] = -s; m[10] = c; return m; };
const ry = (a) => { const m = M4(), c = Math.cos(a), s = Math.sin(a); m[0] = c; m[2] = -s; m[8] = s; m[10] = c; return m; };
const rz = (a) => { const m = M4(), c = Math.cos(a), s = Math.sin(a); m[0] = c; m[1] = s; m[4] = -s; m[5] = c; return m; };
const ALONG_Z = ry(-Math.PI / 2); // turns the x axis of a cylinder into z
const ALONG_Y = rz(Math.PI / 2); // … into y
/** Unit box at centre (x, y, z) with size (w, hh, d). */
const bx = (x, y, z, w, hh, d) => chain(tr(x, y, z), sc(w, hh, d));
const apply = (m, p) => [m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12], m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13], m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14]];
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const lerp3 = (a, b, f) => [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const norm = (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const scale3 = (a, k) => [a[0] * k, a[1] * k, a[2] * k];

/** Matrix that puts the unit box or unit cylinder (axis x) between a and b, w × d across (cylinder: radius). */
function beam(a, b, w, d = w) {
  const v = sub(b, a), len = Math.hypot(v[0], v[1], v[2]) || 1e-6, X = scale3(v, 1 / len);
  let Y = cross(X, [1, 0, 0]);
  if (Math.hypot(Y[0], Y[1], Y[2]) < 1e-3) Y = cross(X, [0, 1, 0]);
  Y = norm(Y);
  const Z = cross(X, Y), m = M4();
  m.set([X[0] * len, X[1] * len, X[2] * len, 0, Y[0] * w, Y[1] * w, Y[2] * w, 0, Z[0] * d, Z[1] * d, Z[2] * d, 0,
    (a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2, 1]);
  return m;
}

function perspective(fovy, aspect, near, far) {
  const f = 1 / Math.tan(fovy / 2), m = new Float32Array(16);
  m[0] = f / aspect; m[5] = f; m[10] = (far + near) / (near - far); m[11] = -1; m[14] = (2 * far * near) / (near - far);
  return m;
}

function lookAt(eye, at, up) {
  const z = norm(sub(eye, at)), x = norm(cross(up, z)), y = cross(z, x), m = M4();
  m.set([x[0], y[0], z[0], 0, x[1], y[1], z[1], 0, x[2], y[2], z[2], 0, -dot(x, eye), -dot(y, eye), -dot(z, eye), 1]);
  return m;
}

// ---------- geometry: position, normal and colour per vertex, triangles
class Geo {
  constructor() { this.d = []; }
  v(m, p, n, c) {
    const q = apply(m, p);
    const k = norm([m[0] * n[0] + m[4] * n[1] + m[8] * n[2], m[1] * n[0] + m[5] * n[1] + m[9] * n[2], m[2] * n[0] + m[6] * n[1] + m[10] * n[2]]);
    this.d.push(q[0], q[1], q[2], k[0], k[1], k[2], c[0], c[1], c[2]);
  }
  /** Quad with one normal, or one per corner. */
  quad(m, P, N, c) {
    for (const i of [0, 1, 2, 0, 2, 3]) this.v(m, P[i], Array.isArray(N[0]) ? N[i] : N, c);
  }
  /** Unit box −0.5…0.5. */
  box(m, c) {
    for (let ax = 0; ax < 3; ax++) {
      for (const s of [-0.5, 0.5]) {
        const u = (ax + 1) % 3, w = (ax + 2) % 3, P = [];
        for (const [a, b] of [[-0.5, -0.5], [0.5, -0.5], [0.5, 0.5], [-0.5, 0.5]]) { const p = [0, 0, 0]; p[ax] = s; p[u] = a; p[w] = b; P.push(p); }
        const n = [0, 0, 0];
        n[ax] = Math.sign(s);
        this.quad(m, P, n, c);
      }
    }
    return this;
  }
  /** Cylinder along x (−0.5…0.5), radius 1. c may be a function of the side index; smooth = false: flat sides. */
  cyl(m, c, seg = 16, { caps = true, capColor = c, smooth = true } = {}) {
    for (let i = 0; i < seg; i++) {
      const a0 = (i / seg) * 2 * Math.PI, a1 = ((i + 1) / seg) * 2 * Math.PI, am = (a0 + a1) / 2;
      const c0 = Math.cos(a0), s0 = Math.sin(a0), c1 = Math.cos(a1), s1 = Math.sin(a1);
      const col = typeof c === 'function' ? c(i) : c;
      const N = smooth ? [[0, c0, s0], [0, c0, s0], [0, c1, s1], [0, c1, s1]] : [0, Math.cos(am), Math.sin(am)];
      this.quad(m, [[-0.5, c0, s0], [0.5, c0, s0], [0.5, c1, s1], [-0.5, c1, s1]], N, col);
      if (caps) {
        for (const x of [-0.5, 0.5]) {
          const n = [Math.sign(x), 0, 0], cc = typeof capColor === 'function' ? capColor(i) : capColor;
          this.v(m, [x, 0, 0], n, cc); this.v(m, [x, c0, s0], n, cc); this.v(m, [x, c1, s1], n, cc);
        }
      }
    }
    return this;
  }
  /** Shell around the x axis: radius R…R+t, width w, from angle a0 to a1 (0 = forward, π/2 = up). */
  arc(m, c, R, t, w, a0, a1, seg = 14) {
    const P = (a, r, x) => [x, r * Math.sin(a), r * Math.cos(a)];
    const N = (a, s) => [0, s * Math.sin(a), s * Math.cos(a)];
    for (let i = 0; i < seg; i++) {
      const b0 = a0 + ((a1 - a0) * i) / seg, b1 = a0 + ((a1 - a0) * (i + 1)) / seg;
      this.quad(m, [P(b0, R + t, -w / 2), P(b0, R + t, w / 2), P(b1, R + t, w / 2), P(b1, R + t, -w / 2)], [N(b0, 1), N(b0, 1), N(b1, 1), N(b1, 1)], c);
      this.quad(m, [P(b0, R, -w / 2), P(b0, R, w / 2), P(b1, R, w / 2), P(b1, R, -w / 2)], [N(b0, -1), N(b0, -1), N(b1, -1), N(b1, -1)], c);
      for (const x of [-w / 2, w / 2]) this.quad(m, [P(b0, R, x), P(b0, R + t, x), P(b1, R + t, x), P(b1, R, x)], [Math.sign(x), 0, 0], c);
    }
    for (const [a, s] of [[a0, -1], [a1, 1]]) {
      this.quad(m, [P(a, R, -w / 2), P(a, R, w / 2), P(a, R + t, w / 2), P(a, R + t, -w / 2)], [0, s * Math.cos(a), -s * Math.sin(a)], c);
    }
    return this;
  }
  /** Ring around the z axis: radius R, tube radius r. */
  torus(m, c, R, r, seg = 28, seg2 = 8) {
    const P = (a, b) => [(R + r * Math.cos(b)) * Math.cos(a), (R + r * Math.cos(b)) * Math.sin(a), r * Math.sin(b)];
    const N = (a, b) => [Math.cos(b) * Math.cos(a), Math.cos(b) * Math.sin(a), Math.sin(b)];
    for (let i = 0; i < seg; i++) {
      for (let j = 0; j < seg2; j++) {
        const a0 = (i / seg) * 2 * Math.PI, a1 = ((i + 1) / seg) * 2 * Math.PI, b0 = (j / seg2) * 2 * Math.PI, b1 = ((j + 1) / seg2) * 2 * Math.PI;
        this.quad(m, [P(a0, b0), P(a1, b0), P(a1, b1), P(a0, b1)], [N(a0, b0), N(a1, b0), N(a1, b1), N(a0, b1)], c);
      }
    }
    return this;
  }
}

// ---------- the tractor
const COL = {
  body: [0.24, 0.55, 0.29], dark: [0.17, 0.18, 0.17], frame: [0.11, 0.12, 0.11], roof: [0.86, 0.87, 0.84],
  rim: [0.76, 0.77, 0.72], tire: [0.07, 0.07, 0.07], lug: [0.11, 0.11, 0.11], metal: [0.62, 0.64, 0.62],
  seat: [0.22, 0.22, 0.25], grille: [0.07, 0.08, 0.07], yellow: [0.95, 0.75, 0.15], glass: [0.62, 0.78, 0.86],
};
const WHITE = [1, 1, 1], ZERO = [0, 0, 0];
const WARM = [1, 0.88, 0.66], COOL = [0.9, 0.95, 1], AMBER = [1, 0.5, 0.05], RED = [1, 0.08, 0.05];
const L = DIM.wheelbase;
const REAR_X = 1.0, FRONT_X = DIM.frontTrack / 2;
const CAB = { x: 0.6, zr: -0.72, zf: 0.92, y0: 1.42, y1: 2.85 };
const BEACON = [0.5, 3.165, -0.6];
const PTO_R = [0, 0.76, -0.95], PTO_F = [0, 0.78, 3.97];

function bodyGeo() {
  const g = new Geo(), B = (m, c) => g.box(m, c);
  // drive train: rear housing with axle, engine frame, front axle
  B(bx(0, 0.88, -0.05, 0.9, 0.75, 1.75), COL.dark);
  g.cyl(chain(tr(0, DIM.rearR, 0), sc(1.5, 0.14, 0.14)), COL.dark);
  B(bx(0, 0.8, 2.2, 0.7, 0.55, 2.7), COL.dark);
  g.cyl(chain(tr(0, DIM.frontR, L), sc(1.48, 0.075, 0.075)), COL.dark);
  B(bx(0, 0.62, L, 0.36, 0.18, 0.32), COL.dark);
  for (const s of [1, -1]) B(bx(s * 0.72, DIM.frontR, L, 0.06, 0.2, 0.16), COL.dark);
  // hood, grille, nose
  B(bx(0, 1.38, 2.25, 0.9, 0.66, 2.5), COL.body);
  B(bx(0, 1.745, 2.24, 0.74, 0.07, 2.46), COL.body);
  B(bx(0, 1.36, 3.505, 0.74, 0.5, 0.02), COL.grille);
  for (let i = 0; i < 4; i++) B(bx(0, 1.16 + i * 0.075, 3.517, 0.6, 0.018, 0.01), COL.dark);
  for (const s of [1, -1]) {
    B(bx(s * 0.27, 1.52, 3.515, 0.25, 0.12, 0.03), COL.frame); // headlight housing
    B(bx(s * 0.452, 1.4, 2.95, 0.01, 0.26, 0.7), COL.grille); // side vent
  }
  B(bx(0, 0.775, 3.72, 0.66, 0.55, 0.44), COL.frame);
  // cab
  B(bx(0, 1.32, 0.1, 1.26, 0.2, 1.7), COL.frame);
  for (const s of [1, -1]) {
    for (const z of [CAB.zr, CAB.zf]) B(bx(s * CAB.x, (CAB.y0 + CAB.y1) / 2, z, 0.07, CAB.y1 - CAB.y0, 0.07), COL.frame);
    B(bx(s * CAB.x, (CAB.y0 + CAB.y1) / 2, 0.2, 0.04, CAB.y1 - CAB.y0, 0.04), COL.frame);
    B(bx(s * CAB.x, 1.46, 0.1, 0.05, 0.08, 1.64), COL.frame);
  }
  B(bx(0, 2.93, 0.12, 1.5, 0.14, 2.0), COL.roof);
  B(bx(0, 3.02, 0.1, 1.36, 0.05, 1.8), COL.roof);
  B(bx(0, 2.85, 1.1, 1.42, 0.04, 0.1), COL.frame);
  B(bx(0, 1.65, 0.78, 1.0, 0.25, 0.25), COL.frame); // dashboard
  g.cyl(beam([0, 1.75, 0.84], [0, 1.98, 0.5], 0.03), COL.frame, 10);
  B(bx(0, 1.62, -0.2, 0.5, 0.12, 0.48), COL.seat);
  B(bx(0, 1.95, -0.47, 0.5, 0.55, 0.1), COL.seat);
  B(bx(0, 1.5, -0.2, 0.25, 0.16, 0.25), COL.frame);
  // mirrors, lamp housings on the roof, beacon foot
  for (const s of [1, -1]) {
    g.cyl(beam([s * 0.62, 2.62, 0.92], [s * 1.0, 2.58, 1.02], 0.015), COL.frame, 8);
    B(bx(s * 1.02, 2.42, 1.02, 0.05, 0.3, 0.18), COL.frame);
    for (const x of [0.25, 0.52]) {
      B(bx(s * x, 2.9, 1.14, 0.13, 0.09, 0.05), COL.frame);
      B(bx(s * x, 2.9, -0.92, 0.13, 0.09, 0.05), COL.frame);
    }
  }
  g.cyl(chain(tr(BEACON[0], 3.07, BEACON[2]), ALONG_Y, sc(0.05, 0.085, 0.085)), COL.frame, 14);
  // rear fenders with the light clusters
  for (const s of [1, -1]) {
    g.arc(tr(s * REAR_X, DIM.rearR, 0), COL.body, DIM.rearR + 0.12, 0.035, 0.68, 0.3, 2.75, 18);
    B(bx(s * 0.66, 1.55, -0.1, 0.12, 0.08, 0.7), COL.frame);
    B(bx(s * 1.08, 1.47, -0.84, 0.36, 0.13, 0.06), COL.frame);
    B(bx(s * 1.08, 1.58, -0.8, 0.06, 0.12, 0.05), COL.frame);
  }
  // steps (left), fuel tank and exhaust (right)
  for (const y of [0.55, 0.85, 1.15]) B(bx(0.76, y, 1.12, 0.22, 0.03, 0.26), COL.metal);
  for (const z of [0.99, 1.25]) B(bx(0.76, 0.85, z, 0.22, 0.66, 0.02), COL.frame);
  B(bx(-0.6, 0.98, 1.45, 0.28, 0.5, 0.8), COL.body);
  g.cyl(chain(tr(-0.4, 2.35, 1.25), ALONG_Y, sc(1.5, 0.055, 0.055)), COL.dark, 12);
  g.cyl(chain(tr(-0.4, 3.11, 1.25), ALONG_Y, sc(0.05, 0.065, 0.065)), COL.metal, 12);
  // three-point hitches: brackets, lift shaft, PTO flanges and shield
  for (const s of [1, -1]) {
    B(bx(s * 0.42, 0.52, -0.88, 0.08, 0.14, 0.14), COL.frame);
    B(bx(s * 0.3, 0.52, 3.95, 0.07, 0.12, 0.08), COL.frame);
  }
  B(bx(0, 1.3, -0.93, 0.16, 0.2, 0.08), COL.frame);
  B(bx(0, 1.0, 3.95, 0.12, 0.1, 0.06), COL.frame);
  g.cyl(chain(tr(0, 1.28, -0.55), sc(0.9, 0.06, 0.06)), COL.frame, 12);
  g.cyl(chain(tr(0, PTO_R[1], -0.935), ALONG_Z, sc(0.03, 0.075, 0.075)), COL.frame, 14);
  g.cyl(chain(tr(0, PTO_F[1], 3.955), ALONG_Z, sc(0.03, 0.07, 0.07)), COL.frame, 14);
  g.arc(chain(tr(0, PTO_R[1], -1.02), ry(Math.PI / 2)), COL.body, 0.11, 0.012, 0.16, 0, Math.PI, 10);
  return g;
}

/** Wheel for the left side: axle along x, the rim faces +x. */
function wheelGeo(r, w, lugs) {
  const g = new Geo(), lugH = r * 0.055, core = r - lugH, rim = r * 0.62, ox = w / 2;
  g.cyl(sc(w, core, core), COL.tire, 32);
  for (let i = 0; i < lugs; i++) {
    for (const s of [-1, 1]) {
      const a = ((i + (s > 0 ? 0.5 : 0)) / lugs) * 2 * Math.PI;
      g.box(chain(tr(s * w * 0.24, 0, 0), rx(a), tr(0, core + lugH / 2, 0), ry(s * 0.45), sc(w * 0.5, lugH, r * 0.075)), COL.lug);
    }
  }
  g.cyl(chain(tr(ox - 0.01, 0, 0), sc(0.04, rim, rim)), COL.rim, 28);
  g.cyl(chain(tr(-ox + 0.01, 0, 0), sc(0.03, rim * 0.9, rim * 0.9)), COL.rim, 20);
  for (let i = 0; i < 6; i++) g.box(chain(tr(ox + 0.012, 0, 0), rx((i / 6) * 2 * Math.PI), tr(0, rim * 0.64, 0), sc(0.01, rim * 0.2, rim * 0.28)), COL.frame);
  g.cyl(chain(tr(ox + 0.04, 0, 0), sc(0.06, rim * 0.32, rim * 0.32)), COL.dark, 16);
  for (let i = 0; i < 8; i++) g.box(chain(tr(ox + 0.075, 0, 0), rx((i / 8) * 2 * Math.PI), tr(0, rim * 0.22, 0), sc(0.03, 0.03, 0.03)), COL.metal);
  return g;
}

/** Front mudguard, turns with the wheel (left side). */
function fenderGeo() {
  const g = new Geo(), R = DIM.frontR + 0.09;
  g.arc(M4(), COL.body, R, 0.03, 0.5, 0.35, 2.45, 14);
  g.box(bx(-0.27, R / 2, -0.04, 0.04, R, 0.07), COL.frame);
  return g;
}

/** PTO stub along +z: splined shaft (one yellow side, so you see it turn) and a yoke. */
function ptoGeo() {
  const g = new Geo();
  g.cyl(chain(tr(0, 0, 0.08), ALONG_Z, sc(0.16, 0.035, 0.035)), (i) => (i === 0 ? COL.yellow : COL.metal), 6, { smooth: false, capColor: COL.metal });
  g.cyl(chain(tr(0, 0, 0.165), ALONG_Z, sc(0.02, 0.06, 0.06)), COL.dark, 12);
  for (const s of [-1, 1]) g.box(bx(s * 0.045, 0, 0.21, 0.02, 0.05, 0.08), COL.dark);
  g.cyl(chain(tr(0, 0, 0.225), sc(0.11, 0.014, 0.014)), COL.metal, 8);
  return g;
}

function steeringGeo() {
  const g = new Geo();
  g.torus(M4(), COL.frame, 0.19, 0.018);
  for (let i = 0; i < 3; i++) g.box(chain(rz((i * 2 * Math.PI) / 3 - Math.PI / 2), tr(0.095, 0, 0), sc(0.19, 0.025, 0.012)), COL.frame);
  g.cyl(chain(ALONG_Z, sc(0.05, 0.045, 0.045)), COL.dark, 12);
  return g;
}

// lamp lenses: where, colour, which way they shine (null: all around) and how big the glow is
const LENSES = [];
function lens(key, m, col, dir, size) { LENSES.push({ key, m, col, dir, size, pos: apply(m, [0, 0, 0]) }); }
for (const s of [1, -1]) {
  const turn = s > 0 ? 'leftTurn' : 'rightTurn', back = [0, 0, -1];
  lens('lowBeam', bx(s * 0.2, 1.52, 3.533, 0.09, 0.07, 0.01), WARM, [0, 0, 1], 0.5);
  lens('highBeam', bx(s * 0.335, 1.52, 3.533, 0.09, 0.07, 0.01), COOL, [0, 0, 1], 0.6);
  lens('marker', bx(s * 0.7, 2.93, 1.127, 0.06, 0.04, 0.01), WARM, [0, 0, 1], 0.22);
  lens(turn, bx(s * 0.9, 2.62, 1.0, 0.1, 0.07, 0.08), AMBER, null, 0.4);
  lens(turn, bx(s * 1.08, 1.47, -0.873, 0.09, 0.09, 0.01), AMBER, back, 0.38);
  lens('tail', bx(s * 1.2, 1.47, -0.873, 0.09, 0.09, 0.01), RED, back, 0.38);
  lens('reverse', bx(s * 0.96, 1.47, -0.873, 0.09, 0.09, 0.01), WHITE, back, 0.38);
  for (const x of [0.25, 0.52]) {
    lens('frontWork', bx(s * x, 2.9, 1.168, 0.11, 0.07, 0.01), COOL, norm([0, -0.5, 1]), 0.55);
    lens('rearWork', bx(s * x, 2.9, -0.948, 0.11, 0.07, 0.01), COOL, norm([0, -0.5, -1]), 0.55);
  }
}

/** Points of a three-point hitch for lower-link angle a. */
function hitchPoints(rear, a) {
  if (rear) {
    const len = 0.95, P = [0.42, 0.52, -0.8];
    const E = [0.42, P[1] + len * Math.sin(a), P[2] - len * Math.cos(a)];
    const T = [0, E[1] + 0.62, E[2] - 0.06];
    // lift arm: turn it until the lift rod has its length again
    const pivot = [0.38, 1.28, -0.55], mid = lerp3(P, E, 0.55), arm = (b) => [0.38, pivot[1] + 0.72 * Math.sin(b), pivot[2] - 0.72 * Math.cos(b)];
    let lo = -1.2, hi = 1.4;
    for (let i = 0; i < 24; i++) {
      const b = (lo + hi) / 2;
      if (Math.hypot(...sub(arm(b), [0.38, mid[1], mid[2]])) > 0.8) hi = b; else lo = b;
    }
    return { P, E, T, top: [0, 1.3, -0.9], pivot, A: arm((lo + hi) / 2), mid };
  }
  const len = 0.6, P = [0.3, 0.52, 3.94];
  const E = [0.3, P[1] + len * Math.sin(a), P[2] + len * Math.cos(a)];
  return { P, E, T: [0, E[1] + 0.45, E[2] + 0.04], top: [0, 1.0, 3.95], ram: [0.3, 1.0, 3.88], mid: lerp3(P, E, 0.5) };
}
const HITCH = { rear: [-0.42, 0.5], front: [-0.5, 0.55] };

// ---------- shaders
const VS_LIT = `
attribute vec3 aPos; attribute vec3 aNrm; attribute vec3 aCol;
uniform mat4 uVP; uniform mat4 uM;
varying vec3 vN; varying vec3 vC; varying vec3 vW;
void main() {
  vec4 w = uM * vec4(aPos, 1.0);
  vW = w.xyz; vN = (uM * vec4(aNrm, 0.0)).xyz; vC = aCol;
  gl_Position = uVP * w;
}`;
const FS_LIT = `
precision mediump float;
varying vec3 vN; varying vec3 vC; varying vec3 vW;
uniform vec3 uTint; uniform vec3 uEmis; uniform float uAlpha; uniform float uSpec;
uniform vec3 uSun; uniform vec3 uSunCol; uniform vec3 uSky; uniform vec3 uGnd; uniform vec3 uRim; uniform vec3 uEye;
void main() {
  vec3 n = normalize(vN);
  vec3 v = normalize(uEye - vW);
  vec3 amb = mix(uGnd, uSky, 0.5 + 0.5 * n.y);
  float d = max(dot(n, uSun), 0.0);
  float s = pow(max(dot(n, normalize(v + uSun)), 0.0), 48.0) * uSpec;
  float rim = pow(1.0 - max(dot(n, v), 0.0), 3.0);
  gl_FragColor = vec4(vC * uTint * (amb + uSunCol * d) + uSunCol * s + uRim * rim + uEmis, uAlpha);
}`;
const VS_GROUND = `
attribute vec3 aPos;
uniform mat4 uVP;
varying vec3 vW;
void main() { vW = aPos; gl_Position = uVP * vec4(aPos, 1.0); }`;
const FS_GROUND = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
#define NL 8
varying vec3 vW;
uniform vec2 uOff; uniform vec2 uHd;
uniform vec3 uAlb; uniform vec3 uLine; uniform vec3 uLight; uniform vec3 uFog; uniform vec3 uRing; uniform vec3 uNorth;
uniform vec3 uLPos[NL]; uniform vec3 uLDir[NL]; uniform vec3 uLCol[NL]; uniform vec2 uLCone[NL];
float hash(vec2 p) { p = mod(p, 16.0); return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x), f.y);
}
float lines(vec2 p, float period, float hw) {
  vec2 q = abs(fract(p / period + 0.5) - 0.5) * period;
  float d = min(q.x, q.y);
#ifdef DERIV
  vec2 fw = fwidth(p);
  float aa = max(fw.x, fw.y);
  return (1.0 - smoothstep(hw, hw + aa, d)) * (1.0 - smoothstep(0.08, 0.3, aa / period));
#else
  return 1.0 - smoothstep(hw, hw * 3.0, d);
#endif
}
void main() {
  // field coordinates (east, north), the offset wraps every 20 m (the grid and the noise repeat with that)
  vec2 w = uOff + vec2(vW.z * uHd.x - vW.x * uHd.y, vW.z * uHd.y + vW.x * uHd.x);
  vec3 alb = uAlb * (0.9 + 0.2 * noise(w * 0.8));
  alb = mix(alb, uLine, clamp(0.5 * lines(w, 2.0, 0.015) + 0.85 * lines(w, 10.0, 0.03), 0.0, 1.0));
  vec2 q = abs(vW.xz - vec2(0.0, 1.45)) - vec2(1.05, 2.35);
  float sd = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0);
  vec3 col = alb * uLight * (1.0 - 0.5 * (1.0 - smoothstep(-0.5, 0.9, sd)));
  for (int i = 0; i < NL; i++) {
    vec3 Lv = uLPos[i] - vW;
    float d = length(Lv);
    vec3 l = Lv / d;
    float sp = smoothstep(uLCone[i].x, uLCone[i].y, dot(-l, uLDir[i]));
    col += alb * uLCol[i] * sp * l.y / (1.0 + 0.02 * d * d);
  }
  // compass ring around the tractor with a red point to the north
  vec2 rc = vW.xz - vec2(0.0, 1.4);
  vec2 wr = vec2(rc.y * uHd.x - rc.x * uHd.y, rc.y * uHd.y + rc.x * uHd.x);
  float r = length(wr), a = atan(wr.x, wr.y);
  float ring = 1.0 - smoothstep(0.025, 0.06, abs(r - 7.0));
  float tk = mod(a + 0.2618, 0.5236) - 0.2618;
  ring = max(ring, (1.0 - smoothstep(0.025, 0.05, abs(tk * r))) * step(7.0, r) * step(r, 7.35));
  float tri = step(7.0, r) * step(r, 8.2) * (1.0 - smoothstep(-0.03, 0.03, abs(a) * r - 0.42 * (8.2 - r) / 1.2));
  col = mix(col, uRing, ring * 0.65);
  col = mix(col, uNorth, tri);
  col = col / (1.0 + 0.25 * max(max(col.r, col.g), col.b));
  gl_FragColor = vec4(mix(col, uFog, smoothstep(18.0, 60.0, length(rc))), 1.0);
}`;
const VS_GLOW = `
attribute vec3 aPos; attribute vec2 aQ; attribute vec4 aCol;
uniform mat4 uV; uniform mat4 uP;
varying vec2 vQ; varying vec3 vCol;
void main() {
  vec4 c = uV * vec4(aPos, 1.0);
  c.xyz += normalize(-c.xyz) * 0.15;
  c.xy += aQ * aCol.w;
  vQ = aQ; vCol = aCol.rgb;
  gl_Position = uP * c;
}`;
const FS_GLOW = `
precision mediump float;
varying vec2 vQ; varying vec3 vCol;
void main() {
  float r = dot(vQ, vQ);
  if (r > 1.0) discard;
  gl_FragColor = vec4(vCol * (exp(-r * 5.0) * 0.7 + exp(-r * 40.0) * 0.7) * (1.0 - r), 1.0);
}`;

// day and night: the scene picks one from the theme of the page, the moon button switches
const SKY = {
  day: { clear: [0.9, 0.925, 0.9], sky: [0.6, 0.64, 0.68], gnd: [0.3, 0.28, 0.24], sun: [0.8, 0.76, 0.68], rim: [0, 0, 0],
    alb: [0.58, 0.55, 0.42], line: [0.42, 0.4, 0.3], ring: [0.22, 0.28, 0.22], north: [0.85, 0.2, 0.14], spot: 0.3, glow: 0.55 },
  night: { clear: [0.035, 0.045, 0.06], sky: [0.2, 0.23, 0.31], gnd: [0.05, 0.05, 0.065], sun: [0.3, 0.34, 0.46], rim: [0.07, 0.09, 0.13],
    alb: [0.58, 0.55, 0.42], line: [0.4, 0.38, 0.3], ring: [0.36, 0.45, 0.4], north: [0.9, 0.25, 0.18], spot: 1, glow: 1 },
};
const SUN = norm([-0.45, 0.8, -0.4]); // (east, up, north): from the south-west

const ICONS = {
  plus: '<svg viewBox="0 0 16 16" width="16" height="16"><path d="M8 3v10M3 8h10" stroke="currentColor" stroke-width="1.6" fill="none" stroke-linecap="round"/></svg>',
  minus: '<svg viewBox="0 0 16 16" width="16" height="16"><path d="M3 8h10" stroke="currentColor" stroke-width="1.6" fill="none" stroke-linecap="round"/></svg>',
  reset: '<svg viewBox="0 0 16 16" width="16" height="16"><path d="M3.5 8a4.5 4.5 0 1 0 1.4-3.3M3.5 2.5v2.6h2.6" stroke="currentColor" stroke-width="1.5" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  moon: '<svg viewBox="0 0 16 16" width="16" height="16"><path d="M10.8 11.6A5 5 0 0 1 6.2 3a5 5 0 1 0 6.6 6.6 5 5 0 0 1-2 2z" fill="currentColor"/></svg>',
  sun: '<svg viewBox="0 0 16 16" width="16" height="16"><circle cx="8" cy="8" r="3" fill="currentColor"/><path d="M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2M3.4 3.4l1.4 1.4M11.2 11.2l1.4 1.4M3.4 12.6l1.4-1.4M11.2 4.8l1.4-1.4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>',
};
const COMPASS = ['N', 'NO', 'O', 'ZO', 'Z', 'ZW', 'W', 'NW'];

function store(key, value) {
  try {
    if (value === undefined) return localStorage.getItem(key);
    localStorage.setItem(key, value);
  } catch { /* no storage */ }
  return null;
}

/** The card with the 3D tractor. update() after every message of the simulator; setActive() when the page shows. */
export function createTractor3D() {
  const canvas = h('canvas', { tabindex: 0, 'aria-label': '3D-tractor: sleep om te draaien, scrol of knijp om te zoomen' });
  const hud = h('div', { class: 't3d-hud' });
  const touch = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
  const help = h('div', { class: 't3d-help' }, touch ? 'Sleep om te draaien, knijp om te zoomen' : 'Sleep om te draaien · klik en scrol om te zoomen');
  const tool = (icon, title, fn) => h('button', { type: 'button', title, 'aria-label': title, html: ICONS[icon], onclick: fn });
  const nightBtn = tool('moon', 'Nacht', () => setNight(!night, true));
  const tools = h('div', { class: 't3d-tools' },
    tool('plus', 'Inzoomen', () => zoom(0.8)), tool('minus', 'Uitzoomen', () => zoom(1.25)),
    tool('reset', 'Beeld terug', () => resetView()), nightBtn);
  const view = h('div', { class: 't3d-view' }, canvas, hud, tools, help);
  const hideBtn = h('button', { type: 'button', class: 'btn small ghost', onclick: () => setCollapsed(!collapsed) });
  const el = h('section', { class: 'card wide t3d' }, h('h3', null, '3D-tractor', h('span', { class: 'tools' }, hideBtn)), view);

  let V = {}, live = {};
  let gl = null, lost = false, prog = {}, mesh = {}, glowBuf = null;
  let active = false, inView = true, collapsed = store('raspiso.t3d.hidden') === '1', night = false, raf = 0, last = 0, hudAt = 0;
  const heading = new HeadingTracker();
  const st = { steer: 0, steerT: 0, rate: 0, spinR: [0, 0], spinF: [0, 0], ptoR: 0, ptoF: 0, beacon: 0, hitchR: null, hitchF: null, off: [0, 0], hd: 0 };
  const cam = { yaw: 1.2, pitch: 0.32, dist: 11, touched: false };

  // ----- GL resources
  function program(vs, fs, attrs) {
    const sh = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS) && !gl.isContextLost()) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const p = gl.createProgram();
    gl.attachShader(p, sh(gl.VERTEX_SHADER, vs));
    gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs));
    attrs.forEach((a, i) => gl.bindAttribLocation(p, i, a));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS) && !gl.isContextLost()) throw new Error(gl.getProgramInfoLog(p));
    const u = {};
    const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS) || 0;
    for (let i = 0; i < n; i++) {
      const name = gl.getActiveUniform(p, i).name.replace(/\[0\]$/, '');
      u[name] = gl.getUniformLocation(p, name);
    }
    return { p, u, n: attrs.length };
  }
  function upload(g) {
    const b = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, b);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(g.d), gl.STATIC_DRAW);
    return { b, n: g.d.length / 9 };
  }
  function init() {
    gl = canvas.getContext('webgl', { antialias: true, alpha: false, powerPreference: 'low-power' }) || canvas.getContext('experimental-webgl');
    if (!gl) return false;
    const deriv = gl.getExtension('OES_standard_derivatives') ? '#extension GL_OES_standard_derivatives : enable\n#define DERIV 1\n' : '';
    prog = {
      lit: program(VS_LIT, FS_LIT, ['aPos', 'aNrm', 'aCol']),
      ground: program(VS_GROUND, deriv + FS_GROUND, ['aPos']),
      glow: program(VS_GLOW, FS_GLOW, ['aPos', 'aQ', 'aCol']),
    };
    const s = 100, gb = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, gb);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-s, 0, -s, s, 0, -s, s, 0, s, -s, 0, -s, s, 0, s, -s, 0, s]), gl.STATIC_DRAW);
    mesh = {
      ground: { b: gb, n: 6 },
      body: upload(bodyGeo()),
      rear: upload(wheelGeo(DIM.rearR, 0.55, 22)),
      front: upload(wheelGeo(DIM.frontR, 0.42, 18)),
      fender: upload(fenderGeo()),
      pto: upload(ptoGeo()),
      steering: upload(steeringGeo()),
      box: upload(new Geo().box(M4(), WHITE)),
      cyl: upload(new Geo().cyl(M4(), WHITE, 12)),
      dome: upload(new Geo().cyl(chain(ALONG_Y, sc(1, 1, 1)), WHITE, 14)),
    };
    glowBuf = gl.createBuffer();
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    return true;
  }
  function attribs(n, stride, sizes) {
    let off = 0;
    for (let i = 0; i < 3; i++) {
      if (i < n) {
        gl.enableVertexAttribArray(i);
        gl.vertexAttribPointer(i, sizes[i], gl.FLOAT, false, stride, off);
        off += sizes[i] * 4;
      } else gl.disableVertexAttribArray(i);
    }
  }

  // ----- state from the simulator
  function update(values, liveValues) {
    V = values || V;
    if (liveValues && liveValues !== live) {
      live = liveValues;
      heading.push(live.heading, performance.now() / 1000);
    }
    kick();
  }

  /** Advances the animation by dt; true while something still moves. */
  function step(t, dt) {
    const v = groundSpeed(V), slip = 1 + (Number(V['drive.slip']) || 0) / 100;
    const hd = (st.hd = heading.at(t, dt));
    // measured turn rate; equal to the setting when they agree (no jitter from the message timing)
    const set = Number(V['gnss.turnRate']) || 0;
    st.rate = Math.abs(heading.rate - set) < 0.15 * Math.abs(set) + 0.4 ? set : heading.rate;
    const target = steerAngle(st.rate, v);
    if (target !== null) st.steerT = target;
    else if (Math.abs(st.rate) < 0.05) st.steerT = 0; // standing still and not turning: wheels straight
    st.steer += (st.steerT - st.steer) * Math.min(1, dt * 5);
    const moving = Math.abs(v) > 0.005;
    if (moving) {
      const w = st.rate * RAD, vf = Math.sign(v) * Math.hypot(v, w * L);
      for (const [i, s] of [[0, 1], [1, -1]]) {
        st.spinR[i] += (((v + s * w * (DIM.rearTrack / 2)) * slip) / DIM.rearR) * dt;
        st.spinF[i] += (((vf + s * w * (DIM.frontTrack / 2)) * slip) / DIM.frontR) * dt;
      }
      st.off[0] = (st.off[0] + v * dt * Math.sin(hd * RAD)) % 20;
      st.off[1] = (st.off[1] + v * dt * Math.cos(hd * RAD)) % 20;
    }
    // the PTOs turn 4× slower than real, otherwise a frame rate of 60/s shows them standing still or turning back
    const rpm = (k) => Number(live[k]) || 0;
    st.ptoR += ((rpm('rearPto') / 60) * 2 * Math.PI * 0.25) * dt;
    st.ptoF += ((rpm('frontPto') / 60) * 2 * Math.PI * 0.25) * dt;
    if (V['lights.beacon']) st.beacon += 2 * Math.PI * 1.3 * dt;
    const hr = hitchAngle(V['rearHitch.position'], ...HITCH.rear), hf = hitchAngle(V['frontHitch.position'], ...HITCH.front);
    const k = Math.min(1, dt * 8);
    st.hitchR = st.hitchR === null ? hr : st.hitchR + (hr - st.hitchR) * k;
    st.hitchF = st.hitchF === null ? hf : st.hitchF + (hf - st.hitchF) * k;
    return moving || rpm('rearPto') > 0.5 || rpm('frontPto') > 0.5 || !!V['lights.beacon'] || !!V['lights.leftTurn'] || !!V['lights.rightTurn']
      || heading.busy || Math.abs(st.steerT - st.steer) > 1e-3 || Math.abs(hr - st.hitchR) > 1e-3 || Math.abs(hf - st.hitchF) > 1e-3;
  }

  function lightLevels(t) {
    const on = (k) => (V[`lights.${k}`] ? 1 : 0);
    const blink = t % 0.7 < 0.38 ? 1 : 0;
    return {
      lowBeam: on('lowBeam'), highBeam: on('highBeam'), marker: on('marker'), frontWork: on('frontWork'), rearWork: on('rearWork'),
      implWork: on('implWork'), reverse: on('reverse'), beacon: on('beacon'), brake: on('brake'),
      leftTurn: on('leftTurn') * blink, rightTurn: on('rightTurn') * blink, tail: on('brake') ? 1 : on('marker') * 0.35,
    };
  }

  // ----- drawing
  function draw(t) {
    const W = canvas.width, H = canvas.height;
    const sky = night ? SKY.night : SKY.day;
    gl.viewport(0, 0, W, H);
    gl.clearColor(sky.clear[0], sky.clear[1], sky.clear[2], 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    const target = [0, 1.2, 1.3], cp = Math.cos(cam.pitch);
    const eye = add(target, [cam.dist * cp * Math.sin(cam.yaw), cam.dist * Math.sin(cam.pitch), cam.dist * cp * Math.cos(cam.yaw)]);
    const viewM = lookAt(eye, target, [0, 1, 0]), proj = perspective(40 * RAD, W / H, 0.1, 400), vp = mul(proj, viewM);
    const hr = st.hd * RAD, sh = Math.sin(hr), ch = Math.cos(hr);
    const sun = norm([-SUN[0] * ch + SUN[2] * sh, SUN[1], SUN[0] * sh + SUN[2] * ch]); // in tractor axes
    const lv = lightLevels(t);
    const rear = hitchPoints(true, st.hitchR), front = hitchPoints(false, st.hitchF);
    const implLamp = add(rear.T, [0, 0.07, -0.045]);

    // ground with the light of the lamps
    const spots = [];
    const spot = (level, pos, dir, col, k, outer, inner) => {
      if (level > 0) spots.push({ pos, dir: norm(dir), col: scale3(col, k * level * sky.spot), cone: [Math.cos(outer * RAD), Math.cos(inner * RAD)] });
    };
    spot(lv.lowBeam, [0, 1.52, 3.6], [0, -0.13, 1], WARM, 5, 34, 16);
    spot(lv.highBeam, [0, 1.52, 3.6], [0, -0.06, 1], COOL, 9, 18, 6);
    spot(lv.frontWork, [0, 2.9, 1.2], [0, -0.6, 1], COOL, 4.5, 65, 35);
    spot(lv.rearWork, [0, 2.9, -0.95], [0, -0.6, -1], COOL, 4.5, 65, 35);
    spot(lv.implWork, implLamp, [0, -0.8, -1], COOL, 3.5, 55, 28);
    spot(lv.reverse, [0, 1.47, -0.9], [0, -0.35, -1], WHITE, 1.6, 45, 20);
    spot(lv.brake, [0, 1.47, -0.9], [0, -0.5, -1], RED, 1, 55, 20);
    spot(lv.beacon, BEACON, [Math.sin(st.beacon), -0.3, Math.cos(st.beacon)], AMBER, 3, 22, 8);
    const G = prog.ground;
    gl.useProgram(G.p);
    gl.uniformMatrix4fv(G.u.uVP, false, vp);
    gl.uniform2f(G.u.uOff, st.off[0], st.off[1]);
    gl.uniform2f(G.u.uHd, sh, ch);
    gl.uniform3fv(G.u.uAlb, sky.alb);
    gl.uniform3fv(G.u.uLine, sky.line);
    gl.uniform3fv(G.u.uLight, add(sky.sky, scale3(sky.sun, Math.max(0, sun[1]))));
    gl.uniform3fv(G.u.uFog, sky.clear);
    gl.uniform3fv(G.u.uRing, sky.ring);
    gl.uniform3fv(G.u.uNorth, sky.north);
    const lp = new Float32Array(24), ld = new Float32Array(24), lc = new Float32Array(24), lk = new Float32Array(16);
    spots.slice(0, 8).forEach((s, i) => { lp.set(s.pos, i * 3); ld.set(s.dir, i * 3); lc.set(s.col, i * 3); lk.set(s.cone, i * 2); });
    gl.uniform3fv(G.u.uLPos, lp);
    gl.uniform3fv(G.u.uLDir, ld);
    gl.uniform3fv(G.u.uLCol, lc);
    gl.uniform2fv(G.u.uLCone, lk);
    gl.bindBuffer(gl.ARRAY_BUFFER, mesh.ground.b);
    attribs(1, 12, [3]);
    gl.drawArrays(gl.TRIANGLES, 0, mesh.ground.n);

    // the tractor
    const P = prog.lit;
    gl.useProgram(P.p);
    gl.uniformMatrix4fv(P.u.uVP, false, vp);
    gl.uniform3fv(P.u.uSun, sun);
    gl.uniform3fv(P.u.uSunCol, sky.sun);
    gl.uniform3fv(P.u.uSky, sky.sky);
    gl.uniform3fv(P.u.uGnd, sky.gnd);
    gl.uniform3fv(P.u.uRim, sky.rim);
    gl.uniform3fv(P.u.uEye, eye);
    let bound = null;
    const D = (ms, m, tint = WHITE, emis = ZERO, alpha = 1, spec = 0.3) => {
      if (bound !== ms) {
        gl.bindBuffer(gl.ARRAY_BUFFER, ms.b);
        attribs(3, 36, [3, 3, 3]);
        bound = ms;
      }
      gl.uniformMatrix4fv(P.u.uM, false, m);
      gl.uniform3fv(P.u.uTint, tint);
      gl.uniform3fv(P.u.uEmis, emis);
      gl.uniform1f(P.u.uAlpha, alpha);
      gl.uniform1f(P.u.uSpec, spec);
      gl.drawArrays(gl.TRIANGLES, 0, ms.n);
    };
    const rod = (a, b, r, c) => D(mesh.cyl, beam(a, b, r), c);
    const bar = (a, b, w, d, c) => D(mesh.box, beam(a, b, w, d), c);
    const mirror = (p) => [-p[0], p[1], p[2]];
    D(mesh.body, M4());
    // wheels: the left one as built, the right one turned around; front wheels steer (Ackermann)
    const [dl, dr] = ackermann(st.steer);
    for (const [i, s] of [[0, 1], [1, -1]]) {
      const flip = s > 0 ? M4() : ry(Math.PI);
      D(mesh.rear, chain(tr(s * REAR_X, DIM.rearR, 0), rx(st.spinR[i]), flip), WHITE, ZERO, 1, 0.12);
      const steer = ry(-(s > 0 ? dl : dr)), pivot = tr(s * FRONT_X, DIM.frontR, L);
      D(mesh.front, chain(pivot, steer, rx(st.spinF[i]), flip), WHITE, ZERO, 1, 0.12);
      D(mesh.fender, chain(pivot, steer, flip));
    }
    D(mesh.steering, chain(tr(0, 2.0, 0.47), rx(0.52), rz(st.steer * 14)));
    // rear hitch: lower links, lift arms and rods, top link, quick coupler with the implement lamp
    for (const s of [1, -1]) {
      const m = (p) => (s > 0 ? p : mirror(p));
      bar(m(rear.P), m(rear.E), 0.12, 0.05, COL.frame);
      bar(m(rear.pivot), m(rear.A), 0.09, 0.07, COL.frame);
      rod(m(rear.A), m([0.38, rear.mid[1], rear.mid[2]]), 0.025, COL.metal);
      rod(m(rear.E), rear.T, 0.03, COL.dark);
      bar(m(front.P), m(front.E), 0.1, 0.045, COL.frame);
      rod(m(front.E), front.T, 0.028, COL.dark);
      const ramDir = norm(sub(m(front.mid), m(front.ram)));
      rod(m(front.ram), add(m(front.ram), scale3(ramDir, 0.26)), 0.04, COL.dark);
      rod(m(front.ram), m(front.mid), 0.02, COL.metal);
    }
    rod(rear.E, mirror(rear.E), 0.035, COL.dark);
    rod(rear.top, rear.T, 0.04, COL.metal);
    rod(rear.top, lerp3(rear.top, rear.T, 0.45), 0.055, COL.body);
    D(mesh.box, bx(0, rear.T[1] + 0.07, rear.T[2], 0.16, 0.09, 0.08), COL.frame);
    rod(front.E, mirror(front.E), 0.03, COL.dark);
    rod(front.top, front.T, 0.035, COL.metal);
    // PTOs: the rear one turns clockwise seen from behind
    D(mesh.pto, chain(tr(...PTO_R), rz(st.ptoR), ry(Math.PI)), WHITE, ZERO, 1, 0.5);
    D(mesh.pto, chain(tr(...PTO_F), rz(-st.ptoF)), WHITE, ZERO, 1, 0.5);
    // lamp lenses: dim glass when off, glowing when on
    const lenses = LENSES.map((l) => ({ ...l, level: lv[l.key] || 0 }));
    lenses.push({ key: 'implWork', m: bx(implLamp[0], implLamp[1], implLamp[2], 0.13, 0.065, 0.01), col: COOL, dir: norm([0, -0.6, -1]), size: 0.5, pos: implLamp, level: lv.implWork });
    for (const l of lenses) D(mesh.box, l.m, scale3(l.col, 0.35), scale3(l.col, l.level * 1.1), 1, 0.8);
    const bm = chain(tr(...BEACON), ry(st.beacon), sc(0.1, 0.07, 0.015));
    D(mesh.box, bm, [0.8, 0.8, 0.8], lv.beacon ? scale3(AMBER, 0.9) : ZERO, 1, 0.8);

    // see-through: cab glass and the beacon dome
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.depthMask(false);
    const yc = (CAB.y0 + CAB.y1) / 2, hy = CAB.y1 - CAB.y0, glassTint = scale3(COL.glass, 0.7);
    D(mesh.box, bx(0, yc, CAB.zf, 2 * CAB.x - 0.06, hy, 0.015), glassTint, ZERO, 0.28, 1);
    D(mesh.box, bx(0, yc, CAB.zr, 2 * CAB.x - 0.06, hy, 0.015), glassTint, ZERO, 0.28, 1);
    for (const s of [1, -1]) D(mesh.box, bx(s * CAB.x, yc, (CAB.zf + CAB.zr) / 2, 0.015, hy, CAB.zf - CAB.zr - 0.06), glassTint, ZERO, 0.28, 1);
    const toEye = norm(sub(eye, BEACON)), beam3 = [Math.sin(st.beacon), 0, Math.cos(st.beacon)];
    const flash = lv.beacon ? 0.25 + 0.75 * Math.max(0, dot(beam3, norm([toEye[0], 0, toEye[2]]))) ** 4 : 0;
    D(mesh.dome, chain(tr(...BEACON), sc(0.072, 0.14, 0.072)), scale3(AMBER, 0.7), scale3(AMBER, lv.beacon ? 0.2 + 0.6 * flash : 0.03), 0.6, 1);

    // glow of the lamps that are on
    const glows = [];
    for (const l of lenses) {
      if (!(l.level > 0)) continue;
      const face = l.dir ? Math.max(0, dot(l.dir, norm(sub(eye, l.pos)))) : 1;
      const k = l.level * sky.glow * (0.15 + 0.85 * face ** 1.5);
      if (k > 0.02) glows.push([l.pos, scale3(l.col, k), l.size * (0.6 + 0.4 * l.level)]);
    }
    if (flash > 0) glows.push([BEACON, scale3(AMBER, flash * sky.glow), 0.9]);
    if (glows.length) {
      const data = new Float32Array(glows.length * 6 * 9);
      let o = 0;
      for (const [p, c, size] of glows) {
        for (const [qx, qy] of [[-1, -1], [1, -1], [1, 1], [-1, -1], [1, 1], [-1, 1]]) {
          data.set([p[0], p[1], p[2], qx, qy, c[0], c[1], c[2], size], o);
          o += 9;
        }
      }
      const Gl = prog.glow;
      gl.useProgram(Gl.p);
      gl.uniformMatrix4fv(Gl.u.uV, false, viewM);
      gl.uniformMatrix4fv(Gl.u.uP, false, proj);
      gl.bindBuffer(gl.ARRAY_BUFFER, glowBuf);
      gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW);
      attribs(3, 36, [3, 2, 4]);
      gl.blendFunc(gl.ONE, gl.ONE);
      gl.drawArrays(gl.TRIANGLES, 0, glows.length * 6);
    }
    gl.depthMask(true);
    gl.disable(gl.BLEND);
  }

  function renderHud() {
    const kmh = Math.max(0, Number(V['drive.speed']) || 0);
    const deg = st.steerT / RAD, hd = Math.round(st.hd) % 360;
    const rows = [
      ['', kmh < 0.05 ? 'stilstand' : `${fmt(kmh, 0.1)} km/h ${V['drive.direction'] === 0 ? 'achteruit' : 'vooruit'}`],
      ['Stuurhoek', Math.abs(deg) < 0.5 ? '0°' : `${fmt(Math.abs(deg))}° ${deg > 0 ? 'rechts' : 'links'}`],
      ['Koers', `${fmt(hd)}° ${COMPASS[Math.round(hd / 45) % 8]}`],
      ['Wielen', `${fmt(Math.abs(wheelRpm(wheelSpeed(V), DIM.rearR)))} rpm achter`, 'minor'],
    ];
    const pto = [['achter', live.rearPto], ['voor', live.frontPto]].filter(([, r]) => (Number(r) || 0) >= 0.5);
    if (pto.length) rows.push(['Aftakas', pto.map(([w, r]) => `${fmt(r)} rpm ${w}`).join(' · '), 'minor']);
    const stop = V['sys.stop'] === 0;
    hud.replaceChildren(...(stop ? [h('div', { class: 't3d-stop' }, 'STOP werktuigen')] : []),
      ...rows.map(([k, v, cls]) => h('div', { class: cls }, k ? h('span', null, k) : null, h('b', null, v))));
  }

  // ----- loop: only while the page is shown, the card is on screen and the browser tab is visible
  const running = () => gl && !lost && active && inView && !collapsed && !document.hidden;
  function kick() {
    if (running()) { if (!raf) raf = requestAnimationFrame(frame); return; }
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    last = 0;
  }
  function frame(ms) {
    raf = 0;
    if (!running()) { last = 0; return; }
    const t = ms / 1000, dt = last ? Math.min(0.1, Math.max(0, t - last)) : 0;
    last = t;
    resize();
    const busy = step(t, dt);
    draw(t);
    if (!busy || t - hudAt > 0.25) { hudAt = t; renderHud(); }
    if (busy || pointers.size) raf = requestAnimationFrame(frame);
    else last = 0;
  }
  function resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.round(canvas.clientWidth * dpr)), hh = Math.max(1, Math.round(canvas.clientHeight * dpr));
    if (canvas.width !== w || canvas.height !== hh) {
      canvas.width = w;
      canvas.height = hh;
      if (!cam.touched) fit();
    }
  }

  // ----- camera: drag to turn, wheel or pinch to zoom
  function fit() {
    const aspect = canvas.clientWidth / Math.max(1, canvas.clientHeight), tv = Math.tan(20 * RAD);
    cam.dist = clamp(Math.max(3.8 / (tv * aspect), 2.3 / tv) + 2.2, 7, 22);
  }
  function resetView() {
    Object.assign(cam, { yaw: 1.2, pitch: 0.32, touched: false });
    fit();
    kick();
  }
  function zoom(f) {
    cam.dist = clamp(cam.dist * f, 4, 30);
    cam.touched = true;
    kick();
  }
  const pointers = new Map();
  let engaged = false;
  const gone = () => help.classList.add('gone');
  canvas.addEventListener('pointerdown', (e) => {
    canvas.setPointerCapture?.(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    engaged = true;
    gone();
  });
  canvas.addEventListener('pointermove', (e) => {
    const p = pointers.get(e.pointerId);
    if (!p) return;
    if (pointers.size === 1) {
      cam.yaw -= (e.clientX - p.x) * 0.008;
      cam.pitch = clamp(cam.pitch + (e.clientY - p.y) * 0.006, 0.04, 1.45);
    } else {
      const [a, b] = [...pointers.values()];
      const before = Math.hypot(a.x - b.x, a.y - b.y);
      p.x = e.clientX;
      p.y = e.clientY;
      const after = Math.hypot(a.x - b.x, a.y - b.y);
      if (before > 10 && after > 10) cam.dist = clamp(cam.dist * (before / after), 4, 30);
    }
    p.x = e.clientX;
    p.y = e.clientY;
    cam.touched = true;
    kick();
  });
  const up = (e) => { pointers.delete(e.pointerId); };
  canvas.addEventListener('pointerup', up);
  canvas.addEventListener('pointercancel', up);
  canvas.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') engaged = false; });
  canvas.addEventListener('dblclick', resetView);
  // the wheel zooms after a click in the view (otherwise it scrolls the page); a trackpad pinch (ctrl) always zooms
  canvas.addEventListener('wheel', (e) => {
    if (!engaged && !e.ctrlKey) return;
    e.preventDefault();
    const d = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
    zoom(Math.exp(d * (e.ctrlKey ? 0.01 : 0.0015)));
    gone();
  }, { passive: false });
  canvas.addEventListener('keydown', (e) => {
    const k = { ArrowLeft: () => { cam.yaw += 0.1; }, ArrowRight: () => { cam.yaw -= 0.1; }, ArrowUp: () => { cam.pitch = clamp(cam.pitch + 0.06, 0.04, 1.45); },
      ArrowDown: () => { cam.pitch = clamp(cam.pitch - 0.06, 0.04, 1.45); }, '+': () => zoom(0.85), '=': () => zoom(0.85), '-': () => zoom(1.18), 0: resetView }[e.key];
    if (!k) return;
    e.preventDefault();
    k();
    cam.touched = true;
    kick();
  });

  // ----- day/night, folding away, visibility
  function themeDark() {
    const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
    const m = /^#([0-9a-f]{6})$/i.exec(bg);
    if (!m) return typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches;
    const n = parseInt(m[1], 16);
    return 0.2126 * (n >> 16) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255) < 100;
  }
  function setNight(on, remember) {
    night = on;
    if (remember) store('raspiso.t3d.night', on ? '1' : '0');
    el.classList.toggle('night', on);
    nightBtn.innerHTML = on ? ICONS.sun : ICONS.moon;
    nightBtn.title = on ? 'Dag' : 'Nacht';
    nightBtn.setAttribute('aria-label', nightBtn.title);
    kick();
  }
  const followTheme = () => { const s = store('raspiso.t3d.night'); setNight(s === null ? themeDark() : s === '1', false); };
  if (typeof matchMedia === 'function') matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', followTheme);
  new MutationObserver(followTheme).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  function setCollapsed(on) {
    collapsed = on;
    store('raspiso.t3d.hidden', on ? '1' : '0');
    view.hidden = on;
    hideBtn.textContent = on ? 'Tonen' : 'Verbergen';
    el.classList.toggle('folded', on);
    kick();
  }
  if (typeof IntersectionObserver === 'function') new IntersectionObserver((es) => { inView = es[es.length - 1].isIntersecting; kick(); }).observe(view);
  document.addEventListener('visibilitychange', kick);
  canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); lost = true; cancelAnimationFrame(raf); raf = 0; });
  canvas.addEventListener('webglcontextrestored', () => { lost = false; init(); kick(); });

  let ok = false;
  try { ok = init(); } catch (err) { console.error('3D-tractor', err); }
  if (!ok) {
    view.replaceChildren(h('p', { class: 'muted t3d-msg' }, 'Deze browser kan geen 3D tonen (geen WebGL).'));
    gl = null;
  }
  setCollapsed(collapsed);
  followTheme();

  return {
    el,
    update,
    /** After a new 'hello': start again from the values of the simulator. */
    reset(values, liveValues) { heading.reset(); st.hitchR = st.hitchF = null; live = {}; update(values, liveValues); },
    setActive(on) { active = on; kick(); },
  };
}
