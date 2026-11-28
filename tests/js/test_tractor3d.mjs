// Kinematics of the 3D tractor on the page Tractor (web/tractor3d.js): steering angle, wheels, heading.
import { section, test, eq, near, ok } from './harness.mjs';
import { DIM, groundSpeed, wheelSpeed, wheelRpm, wrap180, steerAngle, ackermann, hitchAngle, HeadingTracker } from '../../web/tractor3d.js';

const DEG = Math.PI / 180;

section('3D-tractor');
test('grondsnelheid met teken: achteruit is negatief, n.b. rijdt vooruit (zoals Sim.step)', () => {
  near(groundSpeed({ 'drive.speed': 36, 'drive.direction': 1 }), 10, 1e-9);
  near(groundSpeed({ 'drive.speed': 36, 'drive.direction': 0 }), -10, 1e-9);
  near(groundSpeed({ 'drive.speed': 36, 'drive.direction': 3 }), 10, 1e-9);
  eq(groundSpeed({}), 0);
});
test('wielsnelheid = grondsnelheid × (1 + slip), toerental = wielsnelheid / omtrek', () => {
  near(wheelSpeed({ 'drive.speed': 36, 'drive.direction': 1, 'drive.slip': 10 }), 11, 1e-9);
  near(wheelRpm(2 * Math.PI * DIM.rearR, DIM.rearR), 60, 1e-9);
});
test('stuurhoek uit het fietsmodel: δ = atan(L·ω / v)', () => {
  near(steerAngle(6, 8 / 3.6), Math.atan((DIM.wheelbase * 6 * DEG) / (8 / 3.6)), 1e-12);
  ok(steerAngle(6, 2) > 0, 'rechtsom draaien = rechts sturen');
  ok(steerAngle(-6, 2) < 0, 'linksom = links');
  ok(steerAngle(-6, -2) > 0, 'achteruit linksom draaien = rechts sturen');
  eq(steerAngle(6, 0), null, 'stilstand: onbepaald');
  near(steerAngle(20, 0.2), DIM.maxSteer, 1e-12, 'begrensd');
});
test('kopakker van de automatische piloot: halve cirkel met straal 12 m geeft atan(L / 12)', () => {
  const v = 20 / 3.6, rate = (v / 12) / DEG;
  near(steerAngle(rate, v), Math.atan(DIM.wheelbase / 12), 1e-12);
});
test('Ackermann: het binnenste voorwiel stuurt meer', () => {
  const [l, r] = ackermann(20 * DEG);
  ok(r > 20 * DEG && l < 20 * DEG && l > 0, `rechts sturen: links ${l / DEG}, rechts ${r / DEG}`);
  const [l2, r2] = ackermann(-20 * DEG);
  near(l2, -r, 1e-12);
  near(r2, -l, 1e-12);
  eq(ackermann(0), [0, 0]);
});
test('hefpositie naar hoek van de onderstangen', () => {
  near(hitchAngle(0, -0.4, 0.5), -0.4, 1e-12);
  near(hitchAngle(100, -0.4, 0.5), 0.5, 1e-12);
  near(hitchAngle(150, -0.4, 0.5), 0.5, 1e-12);
  near(hitchAngle(undefined, -0.4, 0.5), -0.4, 1e-12);
});
test('wrap180', () => {
  eq([wrap180(190), wrap180(-190), wrap180(359), wrap180(0)], [-170, 170, -1, 0]);
});
test('koersvolger: meet de draaisnelheid, ook over noord heen', () => {
  const t = new HeadingTracker();
  for (let i = 0; i <= 20; i++) t.push((350 + i * 0.3 * 5) % 360, i * 0.3); // 5 °/s
  near(t.rate, 5, 0.05);
  ok(t.busy, 'draait');
  let hd = 0;
  for (let i = 1; i <= 60; i++) hd = t.at(6 + i / 60, 1 / 60);
  near(wrap180(hd - ((350 + 6 * 5 + 5) % 360)), 0, 1.5, 'voorspelt tussen twee berichten');
});
test('koersvolger: een sprong (met de hand gezet) is geen draaisnelheid', () => {
  const t = new HeadingTracker();
  t.push(90, 0);
  t.push(90, 0.3);
  t.push(180, 0.6);
  eq(t.rate, 0);
  eq(t.at(0.7, 0.1), 180);
  t.push(180, 0.9);
  ok(!t.busy, 'staat stil');
});
