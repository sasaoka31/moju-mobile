import { AnimationClip, Euler, Quaternion, QuaternionKeyframeTrack, VectorKeyframeTrack, MathUtils } from 'three';
import { mannequinJoints } from './mannequin.mjs';
import { clampPose, DEFAULT_LIMITS, limitsFor } from './joint_limits.mjs';
import { MANNEQUIN75_LIMITS } from './limits_mannequin75.mjs';
import { normalizePolish, polishFrames } from './motion_polish.mjs';
import { retargetClips } from './motions.mjs';
import { applyFingerPose } from './skin.mjs';

export const CUSTOM_PREFIX = 'u/';
const MIN_DURATION = 0.2;
const MAX_DURATION = 10;
const MIN_KEY_GAP = 0.01;
const DEFAULT_EASE_STRENGTH = 0.5;
const spanEases = new Set(['linear', 'ease', 'in', 'out', 'anticipate', 'snap']);
const jointNames = new Set(mannequinJoints().filter(j => j.name !== 'Root').map(j => j.name));
const knownJoint = name => jointNames.has(name) || (/^(Left|Right)/.test(name) && !!limitsFor(name));
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const vector = value => Array.isArray(value) && value.length === 3 && value.every(Number.isFinite);
// 取り出した全身のポーズには Root も入る。体の種類は保存せず、どちらの体の範囲も通す。
const wholeBody = motion => Array.isArray(motion?.keys) && motion.keys.some(key => vector(key?.pose?.Root));
const fullLimits = { ...DEFAULT_LIMITS, ...Object.fromEntries(Object.entries(MANNEQUIN75_LIMITS).map(([name, extra]) =>
  [name, Object.fromEntries(Object.entries(limitsFor(name)).map(([axis, [min, max]]) =>
    [axis, extra[axis] ? [Math.min(min, extra[axis][0]), Math.max(max, extra[axis][1])] : [min, max]]))])) };
export const motionKeyGap = motion => wholeBody(motion) ? 0.001 : MIN_KEY_GAP;
const bound = (value, min, max) => Math.max(min, Math.min(max, value));
const cleanName = name => (typeof name === 'string' ? name.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64) : '') || 'CustomMotion';
const copyState = state => ({ pose: Object.fromEntries(Object.entries(state.pose).map(([name, angles]) => [name, [...angles]])),
  hips: [...state.hips] });
const positiveZero = value => value === 0 ? 0 : value;
const cleanState = (value, full) => {
  const pose = clampPose(Object.fromEntries(Object.entries(record(value?.pose) ? value.pose : {})
    .filter(([name, angles]) => (knownJoint(name) || (full && name === 'Root')) && vector(angles))
    .map(([name, angles]) => [name, [...angles]])), full ? fullLimits : DEFAULT_LIMITS);
  const hips = vector(value?.hips) ? [...value.hips] : [0, 0, 0];
  if (!full) return { pose, hips };
  // 回転の変換や範囲の端で生じる -0 を、JSON に保存したときと同じ 0 にそろえる。
  return { pose: Object.fromEntries(Object.entries(pose).map(([name, angles]) => [name, angles.map(positiveZero)])),
    hips: hips.map(positiveZero) };
};
const cleanSpanEase = ({ ease, easeStrength = DEFAULT_EASE_STRENGTH }) =>
  spanEases.has(ease) && Number.isFinite(easeStrength) && easeStrength >= 0 && easeStrength <= 1
    ? { ease, easeStrength } : {};

const smoothstep = alpha => alpha * alpha * (3 - 2 * alpha);
export function easeProgress(kind, strength, alpha) {
  const progress = bound(Number.isFinite(alpha) ? alpha : 0, 0, 1);
  const amount = Number.isFinite(strength) ? bound(strength, 0, 1) : DEFAULT_EASE_STRENGTH;
  if (progress === 0 || progress === 1 || amount === 0) return progress;
  switch (kind) {
    case 'ease': {
      const eased = smoothstep(progress);
      if (amount === DEFAULT_EASE_STRENGTH) return eased;
      return amount < DEFAULT_EASE_STRENGTH
        ? MathUtils.lerp(progress, eased, 2 * amount)
        : MathUtils.lerp(eased, smoothstep(eased), 2 * amount - 1);
    }
    case 'in': return progress ** (1 + 2 * amount);
    case 'out': return 1 - (1 - progress) ** (1 + 2 * amount);
    case 'anticipate': return progress ** (1 + 6 * amount);
    case 'snap': return 1 - (1 - progress) ** (1 + 6 * amount);
    default: return progress;
  }
}

export function defaultCustomMotion(name) {
  return { name: cleanName(name), label: '自分で作る動き', duration: 1, loop: false, ease: 'ease',
    polish: normalizePolish(),
    keys: [0, 1].map(t => ({ t, pose: {}, hips: [0, 0, 0] })) };
}

export function normalizeCustomMotion(value) {
  if (!record(value)) return defaultCustomMotion();
  const result = {
    name: cleanName(value.name),
    label: typeof value.label === 'string' && value.label.trim() ? value.label : '自分で作る動き',
    duration: Number.isFinite(value.duration) ? bound(value.duration, MIN_DURATION, MAX_DURATION) : 1,
    loop: value.loop === true, ease: value.ease === 'linear' ? 'linear' : 'ease',
    polish: normalizePolish(value.polish),
  };
  const full = wholeBody(value), gap = motionKeyGap(value);
  const keys = (Array.isArray(value.keys) ? value.keys : []).filter(key => record(key) && Number.isFinite(key.t))
    .map(key => ({ t: bound(key.t, 0, result.duration), ...cleanState(key, full), ...cleanSpanEase(key) }))
    .sort((a, b) => a.t - b.t);
  if (!keys.length) return { ...defaultCustomMotion(result.name), polish: result.polish };
  if (keys.length === 1) keys.push({ t: result.duration, ...copyState(keys[0]) });
  // 有限の時間内に収まるだけ中間を残し、両端の姿勢を必ず保つ。
  const middle = keys.slice(1, -1).slice(0, Math.floor(result.duration / gap + 1e-8) - 1);
  result.keys = [keys[0], ...middle, keys.at(-1)];
  result.keys[0].t = 0;
  result.keys.at(-1).t = result.duration;
  for (let i = 1; i < result.keys.length - 1; i++) {
    const latest = result.duration - (result.keys.length - 1 - i) * gap;
    result.keys[i].t = Math.round(bound(result.keys[i].t, result.keys[i - 1].t + gap, latest) * 1e9) / 1e9;
  }
  return result;
}

const rotation = angles => new Quaternion().setFromEuler(new Euler(...angles.map(MathUtils.degToRad), 'XYZ'));
function interpolate(motion, time) {
  const keys = motion.keys;
  const t = bound(Number.isFinite(time) ? time : 0, 0, motion.duration);
  let index = 0;
  while (index < keys.length - 2 && t > keys[index + 1].t) index++;
  const a = keys[index];
  // ループの終端は先頭の姿勢に戻し、戻りの速さは保存された最後のキーから取る。
  const closing = motion.loop && index + 1 === keys.length - 1;
  const b = closing ? { ...keys[0], t: motion.duration } : keys[index + 1];
  if (t === a.t) return copyState(a);
  if (t === b.t) return copyState(b);
  const span = closing ? keys.at(-1) : a;
  const alpha = easeProgress(span.ease ?? motion.ease, span.easeStrength, (t - a.t) / (b.t - a.t));
  const pose = {};
  for (const name of new Set([...Object.keys(a.pose), ...Object.keys(b.pose)])) {
    const from = a.pose[name] ?? [0, 0, 0], to = b.pose[name] ?? [0, 0, 0];
    // 指は曲げと開きを補間したときも、ねじりの角度を保つ。
    if (name !== 'Root' && !jointNames.has(name)) {
      pose[name] = from.map((value, index) => MathUtils.lerp(value, to[index], alpha));
      continue;
    }
    const q = rotation(from).slerp(rotation(to), alpha).normalize();
    const euler = new Euler().setFromQuaternion(q, 'XYZ');
    pose[name] = [euler.x, euler.y, euler.z].map(MathUtils.radToDeg);
  }
  return { pose, hips: a.hips.map((v, axis) => v + (b.hips[axis] - v) * alpha) };
}
export function stateAt(motion, t) {
  return interpolate(normalizeCustomMotion(motion), t);
}

function checkIndex(motion, index, middleOnly = false) {
  if (!Number.isInteger(index) || index < (middleOnly ? 1 : 0) || index >= motion.keys.length - (middleOnly ? 1 : 0)) {
    throw new Error(middleOnly ? '変更できるのは中間のキーだけです' : 'キーが見つかりません');
  }
}
export function addMiddleKey(motion, t) {
  const result = normalizeCustomMotion(motion);
  const gap = motionKeyGap(result);
  if (!Number.isFinite(t) || t <= 0.02 || t >= result.duration - 0.02 ||
      result.keys.some(key => Math.abs(key.t - t) < gap - 1e-9)) {
    throw new Error(`中間は最初・最後から0.02秒より離し、ほかのキーから${gap}秒以上離してください`);
  }
  result.keys.push({ t, ...interpolate(result, t) });
  result.keys.sort((a, b) => a.t - b.t);
  return result;
}
export function removeKey(motion, index) {
  const result = normalizeCustomMotion(motion);
  checkIndex(result, index, true);
  result.keys.splice(index, 1);
  return result;
}
export function moveKey(motion, index, t) {
  const result = normalizeCustomMotion(motion);
  checkIndex(result, index, true);
  if (!Number.isFinite(t)) throw new Error('時刻は有限の数にしてください');
  const gap = motionKeyGap(result);
  result.keys[index].t = bound(t, result.keys[index - 1].t + gap, result.keys[index + 1].t - gap);
  return result;
}
export function setSpanDuration(motion, index, seconds, { shiftLater = true } = {}) {
  const result = normalizeCustomMotion(motion);
  const { keys } = result;
  const gap = motionKeyGap(result);
  if (!Number.isInteger(index) || index < 0 || index >= keys.length - 1) {
    return { motion, error: '帯が見つかりません' };
  }
  if (!Number.isFinite(seconds) || seconds < gap) {
    return { motion, error: `帯は${gap}秒以上の有限の長さにしてください` };
  }
  const right = keys[index + 1], next = keys[index + 2];
  const time = keys[index].t + seconds;
  const delta = time - right.t;
  const duration = !next ? time : shiftLater ? time + (result.duration - right.t) : result.duration;
  const rounding = Number.EPSILON * MAX_DURATION;
  if (duration > MAX_DURATION + rounding || duration < MIN_DURATION - rounding) {
    return { motion, error: '動き全体の長さは0.2秒以上10秒以下にしてください' };
  }
  if (!shiftLater && next && time > next.t - gap + rounding) {
    return { motion, error: `次のキーから${gap}秒以上離してください` };
  }
  right.t = time;
  if (shiftLater) {
    for (let i = index + 2; i < keys.length - 1; i++) keys[i].t += delta;
  }
  result.duration = bound(duration, MIN_DURATION, MAX_DURATION);
  keys.at(-1).t = result.duration;
  return { motion: result };
}
export function setKeyState(motion, index, state) {
  const result = normalizeCustomMotion(motion);
  checkIndex(result, index);
  const full = wholeBody(result);
  const clean = cleanState(state, full);
  if (full) clean.pose.Root ??= [0, 0, 0];
  Object.assign(result.keys[index], clean);
  return result;
}

export function buildCustomClip(motion, body, { fps = 30 } = {}) {
  if (!Number.isFinite(fps) || fps <= 0) throw new Error('コマ数は正の有限数にしてください');
  const { joints, extraJoints, extraBones } = Array.isArray(body) ? { joints: body } : body;
  const normalized = normalizeCustomMotion(motion);
  const byName = new Map(joints.map(j => [j.name, j]));
  const names = ['Root', ...jointNames];
  for (const name of names) {
    if (!vector(byName.get(name)?.position)) throw new Error(`関節が足りないか位置が壊れています: ${name}`);
  }
  const duration = normalized.duration, end = Math.fround(duration), times = [0];
  for (let frame = 1; Math.fround(frame / fps) < end; frame++) {
    const time = Math.fround(frame / fps);
    if (time > times.at(-1)) times.push(time);
  }
  times.push(end);
  const keyTimes = new Map();
  const polishedMotion = Object.values(normalized.polish).some(value => value > 0);
  if (wholeBody(normalized) && !polishedMotion) {
    for (const { t } of normalized.keys) keyTimes.set(Math.fround(t), t);
    times.splice(0, times.length, ...[...new Set([...times, ...keyTimes.keys()])].sort((a, b) => a - b));
  }
  const extraNames = (extraJoints?.map(({ name }) => name) ?? Object.keys(extraBones ?? {})).filter(knownJoint);
  const fingerTargets = Object.fromEntries(extraNames.map(name => [name, { quaternion: new Quaternion() }]));
  const rotations = new Map([...names, ...extraNames].map(name => [name, []]));
  const positions = [];
  const hipsRest = byName.get('Hips').position.map((v, axis) => v - byName.get('Root').position[axis]);
  for (let i = 0; i < times.length; i++) {
    const state = interpolate(normalized, keyTimes.get(times[i]) ?? (i === times.length - 1 ? duration : times[i]));
    for (const name of names) {
      const output = rotations.get(name);
      rotation(state.pose[name] ?? [0, 0, 0]).toArray(output, output.length);
    }
    const fingerPose = Object.fromEntries(extraNames.filter(name => state.pose[name]).map(name => [name, state.pose[name]]));
    applyFingerPose(fingerTargets, fingerPose, extraJoints);
    for (const name of extraNames) {
      const output = rotations.get(name);
      fingerTargets[name].quaternion.toArray(output, output.length);
    }
    positions.push(...state.hips.map((v, axis) => v + hipsRest[axis]));
  }
  if (polishedMotion) {
    const frames = times.map((_, i) => ({
      rotations: new Map([...rotations].map(([name, values]) => [name, values.slice(i * 4, i * 4 + 4)])),
      hips: positions.slice(i * 3, i * 3 + 3),
    }));
    const polished = polishFrames(frames, joints, normalized.polish, { fps, loop: normalized.loop });
    for (const [name, values] of rotations) {
      values.length = 0;
      for (const frame of polished) values.push(...frame.rotations.get(name));
    }
    positions.length = 0;
    for (const frame of polished) positions.push(...frame.hips);
  }
  return new AnimationClip(`${CUSTOM_PREFIX}${normalized.name}`, duration, [
    ...[...rotations].map(([name, output]) => new QuaternionKeyframeTrack(`${name}.quaternion`, times, output)),
    new VectorKeyframeTrack('Hips.position', times, positions),
  ]);
}

export function retargetCustomClips(motions, source, joints, options) {
  const clips = motions.map(motion => buildCustomClip(motion, source));
  const adjusted = retargetClips({ scene: source.group, clips }, joints, options);
  // 23関節に接地や角度の調整を当て、同じ骨格で作った指の局所回転を戻す。
  const fingerTracks = new Set(Object.keys(source.extraBones ?? {}).map(name => `${name}.quaternion`));
  if (!fingerTracks.size) return adjusted;
  for (const [index, clip] of adjusted.entries()) {
    clip.tracks.push(...clips[index].tracks.filter(track => fingerTracks.has(track.name)));
  }
  return adjusted;
}
