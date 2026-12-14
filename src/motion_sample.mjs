import { Euler, MathUtils, Matrix4, Quaternion, Vector3 } from 'three';
import { normalizeCustomMotion } from './custom_motion.mjs';
import { limitsFor } from './joint_limits.mjs';
import { MANNEQUIN75_LIMITS } from './limits_mannequin75.mjs';
import { buildMannequin75CompareClip, nearestInLimits } from './sample_motions_mannequin75.mjs';

/** 下書きに指定した時刻を優先し、コマの数を変えたときはその並びを伸び縮みさせる。 */
export function motionSampleTimes(duration, count, marks = [0, duration]) {
  const last = marks.length - 1;
  return Array.from({ length: count }, (_, index) => {
    if (index === count - 1) return duration;
    const point = last * index / (count - 1);
    const left = Math.floor(point);
    return duration * MathUtils.lerp(marks[left], marks[left + 1], point - left) / marks[last];
  });
}

function fingerReader(frame) {
  const euler = new Euler();
  if (!frame) return rotation => euler.setFromQuaternion(rotation, 'XYZ').toArray().slice(0, 3);
  const bend = new Vector3(...frame.bend), twist = new Vector3(...frame.twist), spread = new Vector3(...frame.spread);
  const x = new Vector3().crossVectors(twist, spread);
  const bendSign = Math.sign(x.dot(bend));
  const basis = new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(x, twist, spread));
  const inverse = basis.clone().invert(), local = new Quaternion();
  return rotation => {
    // applyFingerPose の曲げ・ねじり・開きを、指ごとの座標系で読み戻す。
    euler.setFromQuaternion(local.copy(inverse).multiply(rotation).multiply(basis), 'XYZ');
    return [bendSign * euler.x, euler.y, euler.z];
  };
}

export function sampleDraftMotion({ body, ref, height, ...options }) {
  const clip = buildMannequin75CompareClip(body, ref.set, ref.key, height);
  return clip ? sampleMotion({ ...options, body, clip, marks: ref.times }) : null;
}

/** 再生用に整えたクリップから局所回転と、立ち姿からの腰の移動を読む。表示中の骨には触れない。 */
export function sampleMotion({ body, clip, name, label, duration, count, loop, marks }) {
  const sourceDuration = clip?.duration ?? duration;
  const times = motionSampleTimes(sourceDuration, count, marks);
  const tracks = new Map(clip?.tracks.map(track => [track.name, track.createInterpolant()]));
  const mannequin75 = !!body.poseJoints;
  const rotation = new Quaternion();
  const joints = [...body.joints.map(joint => ({ joint, finger: false })),
    ...(body.extraJoints ?? []).map(joint => ({ joint, finger: true }))].flatMap(({ joint, finger }) => {
    const { name, rotationLocked, frame } = joint;
    const track = tracks.get(`${name}.quaternion`);
    if (!track || rotationLocked) return [];
    const limits = { ...limitsFor(name), ...(mannequin75 && MANNEQUIN75_LIMITS[name]) };
    const readFinger = finger ? fingerReader(frame) : null;
    return [{ name, read(time) {
      rotation.fromArray(track.evaluate(time)).normalize();
      if (readFinger) return readFinger(rotation).map((angle, axis) =>
        MathUtils.clamp(MathUtils.radToDeg(angle), ...limits[['x', 'y', 'z'][axis]]));
      const angles = [];
      nearestInLimits(rotation, limits, angles);
      return angles.map(MathUtils.radToDeg);
    } }];
  });
  const hipsTrack = tracks.get('Hips.position');
  const hipsRest = body.joints.find(joint => joint.name === 'Hips').position;
  const rootRest = body.joints.find(joint => joint.name === 'Root').position;
  return normalizeCustomMotion({ name, label, duration, loop, ease: 'linear', keys: times.map((time, index) => ({
    t: index === count - 1 ? duration : duration * time / sourceDuration,
    pose: { Root: [0, 0, 0], ...Object.fromEntries(joints.map(joint => [joint.name, joint.read(time)])) },
    hips: hipsTrack ? Array.from(hipsTrack.evaluate(time), (value, axis) => value - (hipsRest[axis] - rootRest[axis])) : [0, 0, 0],
  })) });
}
