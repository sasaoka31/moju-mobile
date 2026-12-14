import { Euler, MathUtils, Matrix4, Quaternion, QuaternionKeyframeTrack, Vector3, VectorKeyframeTrack } from 'three';
import { buildCustomClip } from './custom_motion.mjs';
import { DEFAULT_LIMITS, limitsFor } from './joint_limits.mjs';
import { MANNEQUIN75_LIMITS } from './limits_mannequin75.mjs';

// 見本の動きを作るときに使う、デッサン人形の曲がる範囲(初期値に決めた範囲を重ねる)。
const SAMPLE_LIMITS = Object.fromEntries(Object.keys({ ...DEFAULT_LIMITS, ...MANNEQUIN75_LIMITS })
  .map(name => [name, { ...limitsFor(name), ...(MANNEQUIN75_LIMITS[name] ?? {}) }]));
import { handShape } from './joint_presets.mjs';

const attention = {
  RightUpperArm: [0, 0, -3], LeftUpperArm: [0, 0, 3],
  RightThumb1: [3, 0, 0], LeftThumb1: [3, 0, 0],
  RightThumb2: [0, 0, -2], LeftThumb2: [0, 0, -2],
};

const xAxis = new Vector3(1, 0, 0);
function legSegments(joints, side) {
  const position = name => new Vector3().fromArray(joints.find(joint => joint.name === side + name).position);
  return {
    thigh: position('LowerLeg').sub(position('UpperLeg')),
    shin: position('Foot').sub(position('LowerLeg')),
  };
}
function bentAnkle({ thigh, shin }, hip, knee) {
  return thigh.clone().applyAxisAngle(xAxis, MathUtils.degToRad(hip))
    .add(shin.clone().applyAxisAngle(xAxis, MathUtils.degToRad(hip + knee)));
}
function groundLegs(joints) {
  const rightLeg = legSegments(joints, 'Right');
  const { thigh, shin } = rightLeg;
  const restAnkle = thigh.clone().add(shin);

  // GLB のつま先は +Z 側。腰と背骨の +X、下向きの腕と股の -X が前へ曲がる。
  return (t, pose, hip, knee) => {
    const foot = -hip - knee;
    for (const side of ['Right', 'Left']) {
      pose[side + 'UpperLeg'] = [hip, 0, 0];
      pose[side + 'LowerLeg'] = [knee, 0, 0];
      pose[side + 'Foot'] = [foot, 0, 0];
    }
    // 足首のワールド回転を相殺し、脚を曲げた分だけ腰を動かして両足を床の同じ場所に置く。
    const ankle = bentAnkle(rightLeg, hip, knee);
    return { t, pose: { ...attention, ...pose }, hips: [0, restAnkle.y - ankle.y, restAnkle.z - ankle.z] };
  };
}

export function buildMannequin75SampleMotions(joints) {
  const groundedKey = groundLegs(joints);
  // 関節の角度から、ある関節に付いた点(その関節から見た、気をつけのときのずれ)の場所を出す。
  const byJoint = new Map(joints.map(joint => [joint.name, joint]));
  const position = name => new Vector3().fromArray(byJoint.get(name).position);
  function pointOn(pose, name, local = [0, 0, 0]) {
    const chain = [];
    for (let joint = byJoint.get(name); joint; joint = joint.parent ? byJoint.get(joint.parent) : null) chain.unshift(joint);
    const matrix = new Matrix4();
    let previous = null;
    for (const joint of chain) {
      const offset = new Vector3().fromArray(joint.position);
      if (previous) offset.sub(new Vector3().fromArray(previous.position));
      const angles = pose[joint.name] ?? [0, 0, 0];
      matrix.multiply(new Matrix4().compose(offset,
        new Quaternion().setFromEuler(new Euler(...angles.map(MathUtils.degToRad), 'XYZ')), new Vector3(1, 1, 1)));
      previous = joint;
    }
    return new Vector3().fromArray(local).applyMatrix4(matrix);
  }
  // 肩の前後・横とひじの曲げだけを、曲がる範囲の中で少しずつ動かして、手首を target に近づける(腕はねじらない)。
  function reachHand(side, start, target) {
    const free = [[side + 'UpperArm', 0], [side + 'UpperArm', 2], [side + 'LowerArm', 0]];
    let pose = { ...start, [side + 'UpperArm']: [...(start[side + 'UpperArm'] ?? [0, 0, 0])],
      [side + 'LowerArm']: [...(start[side + 'LowerArm'] ?? [0, 0, 0])] };
    let best = pointOn(pose, side + 'Hand').distanceTo(target);
    for (let step = 16; step >= 0.1; step /= 2) {
      for (let improved = true; improved;) {
        improved = false;
        for (const [name, axis] of free) {
          const [min, max] = SAMPLE_LIMITS[name][['x', 'y', 'z'][axis]];
          for (const direction of [1, -1]) {
            const value = Math.round(MathUtils.clamp(pose[name][axis] + direction * step, min, max) * 10) / 10;
            if (value === pose[name][axis]) continue;
            const trial = { ...pose, [name]: [...pose[name]] };
            trial[name][axis] = value;
            const distance = pointOn(trial, side + 'Hand').distanceTo(target);
            if (distance < best - 1e-7) { pose = trial; best = distance; improved = true; }
          }
        }
      }
    }
    return pose;
  }
  // おじぎ(決まり帳): 両手は太ももの横に付けたまま、腰と背骨に合わせて腕も曲げる。
  // 気をつけの手首の場所を太ももに付いた点として覚え、深く曲げるほど太ももに沿って 8cm まで下へ滑らせ、そこへ手首を届かせる。
  function bowKey(t, bend, upper, hip, knee) {
    let pose = { ...attention, ...upper };
    for (const side of ['Right', 'Left']) {
      pose[side + 'UpperLeg'] = [hip, 0, 0];
      pose[side + 'LowerLeg'] = [knee, 0, 0];
    }
    for (const side of ['Right', 'Left']) {
      const leg = position(side + 'UpperLeg');
      const down = position(side + 'LowerLeg').sub(leg).normalize();
      const local = pointOn(attention, side + 'Hand').sub(leg).addScaledVector(down, 0.08 * bend);
      pose = reachHand(side, pose, pointOn(pose, side + 'UpperLeg', local.toArray()));
    }
    return groundedKey(t, pose, hip, knee);
  }

  return [
    {
      name: 'SampleBow', label: '見本: おじぎ', duration: 2.5, loop: false, ease: 'ease',
      keys: [[0, 0], [1, 1], [1.2, 1], [2.5, 0]].map(([t, bend]) => bowKey(t, bend, {
        Spine: [30 * bend, 0, 0], Chest: [30 * bend, 0, 0],
        Neck: [6 * bend, 0, 0], Head: [4 * bend, 0, 0],
        // 腕は bowKey が、手首を太ももの横に付けたまま決める。
      }, -8 * bend, 0)),
    },
    {
      name: 'SampleWave', label: '見本: 手をふる', duration: 3, loop: true, ease: 'ease',
      keys: [[0, 0], [0.25, 28], [0.75, -28], [1.25, 28], [1.75, -28], [2.25, 28], [2.75, -28], [3, 0]]
        .map(([t, wrist]) => ({ t, hips: [0, 0, 0], pose: {
          ...attention, RightUpperArm: [-70, 0, -90], RightLowerArm: [-105, 0, 0],
          RightHand: [wrist, 0, 0], Neck: [0, 0, 10],
        } })),
    },
    {
      name: 'SampleSquat', label: '見本: しゃがんで立つ', duration: 3, loop: false, ease: 'linear',
      // 中間にも接地したキーを置き、角度と腰の高さを補間するときの足裏のずれを抑える。
      keys: [[0, 0], [0.37, 0.16], [0.68, 0.42], [1, 0.72], [1.38, 1],
        [1.62, 1], [1.97, 0.72], [2.32, 0.42], [2.66, 0.16], [3, 0]]
        .map(([t, bend]) => groundedKey(t, {
          Spine: [13 * bend, 0, 0], Chest: [9 * bend, 0, 0], Head: [-7 * bend, 0, 0],
          RightUpperArm: [-64 * bend, 0, -3], LeftUpperArm: [-64 * bend, 0, 3],
          RightLowerArm: [-12 * bend, 0, 0], LeftLowerArm: [-12 * bend, 0, 0],
        }, -76 * bend, 104 * bend)),
    },
    samplePunch(joints, groundedKey),
  ];
}

// 右ストレート: 構え → ため(右肩を引く)→ 一気に打つ → 少し伸び切る → 構えに戻る。
// 両手はグー。帯の速さ: ためはゆっくり、打つところは「一気に動いてから止まる」、戻りは「だんだん遅く」。
function samplePunch(joints, groundedKey) {
  const fists = { ...handShape('fist', 'Right'), ...handShape('fist', 'Left') };
  const guard = {
    RightUpperArm: [-45, 0, -10], RightLowerArm: [-125, 0, 0],
    LeftUpperArm: [-55, 0, 12], LeftLowerArm: [-115, 0, 0],
    Spine: [4, 0, 0], Chest: [4, 0, 0],
  };
  // 決まり帳: 打たない方の手は顔の前に残す。胸と腰をひねっても左手首が構えの場所から動かないように、
  // 左腕(肩・ひじ)の角度を、曲がる範囲の中で少しずつ動かして探す。
  const byName = new Map(joints.map(joint => [joint.name, joint]));
  const handPosition = pose => {
    const chain = [];
    for (let joint = byName.get('LeftHand'); joint; joint = joint.parent ? byName.get(joint.parent) : null) chain.unshift(joint);
    const matrix = new Matrix4();
    let previous = null;
    for (const joint of chain) {
      const offset = new Vector3().fromArray(joint.position);
      if (previous) offset.sub(new Vector3().fromArray(previous.position));
      const angles = pose[joint.name] ?? [0, 0, 0];
      matrix.multiply(new Matrix4().compose(offset,
        new Quaternion().setFromEuler(new Euler(...angles.map(MathUtils.degToRad), 'XYZ')), new Vector3(1, 1, 1)));
      previous = joint;
    }
    return new Vector3().setFromMatrixPosition(matrix);
  };
  const free = [['LeftUpperArm', 0], ['LeftUpperArm', 1], ['LeftUpperArm', 2], ['LeftLowerArm', 0], ['LeftLowerArm', 1]];
  const holdLeftHand = (start, target) => {
    let pose = { ...start, LeftUpperArm: [...start.LeftUpperArm], LeftLowerArm: [...start.LeftLowerArm] };
    let best = handPosition(pose).distanceTo(target);
    for (let step = 16; step >= 0.1; step /= 2) {
      for (let improved = true; improved;) {
        improved = false;
        for (const [name, axis] of free) {
          const [min, max] = SAMPLE_LIMITS[name][['x', 'y', 'z'][axis]];
          for (const direction of [1, -1]) {
            const value = Math.round(MathUtils.clamp(pose[name][axis] + direction * step, min, max) * 10) / 10;
            if (value === pose[name][axis]) continue;
            const trial = { ...pose, [name]: [...pose[name]] };
            trial[name][axis] = value;
            const distance = handPosition(trial).distanceTo(target);
            if (distance < best - 1e-7) { pose = trial; best = distance; improved = true; }
          }
        }
      }
    }
    return pose;
  };
  const guardHand = handPosition({ ...fists, ...guard });
  const stance = (t, upper, band = {}) => {
    let pose = { ...fists, ...guard, ...upper };
    if (!upper.LeftUpperArm) pose = holdLeftHand(pose, guardHand);
    return { ...groundedKey(t, pose, -18, 30), ...band };
  };
  return {
    name: 'SamplePunch', label: '見本: 右ストレート', duration: 1.4, loop: false, ease: 'ease',
    keys: [
      stance(0, {}, { ease: 'ease', easeStrength: 0.5 }),
      stance(0.45, { Spine: [5, -6, 0], Chest: [5, -12, 0], Head: [0, 8, 0],
        RightUpperArm: [-38, 0, -12], RightLowerArm: [-132, 0, 0] }, { ease: 'snap', easeStrength: 0.8 }),
      stance(0.57, { Spine: [6, 10, 0], Chest: [8, 22, 0], Head: [0, -14, 0],
        RightUpperArm: [-88, 0, -3], RightLowerArm: [-6, 0, 0] }, { ease: 'linear' }),
      stance(0.7, { Spine: [6, 12, 0], Chest: [8, 24, 0], Head: [0, -16, 0],
        RightUpperArm: [-90, 0, -3], RightLowerArm: [-2, 0, 0] }, { ease: 'out', easeStrength: 0.6 }),
      stance(1.1, {}),
      stance(1.4, {}),
    ],
  };
}

// 比べる間だけ右手に出す棒。手首の骨の +Z 向きに、手のひらの中心から後ろへ butt、先へ tip(合わせて 70cm)。
export const COMPARE_STICK = Object.freeze({ bone: 'RightHand', butt: 0.15, tip: 0.55 });
// 腕と棒が胴と頭に入り込まない距離(胴は腰から首までの線、頭は頭の少し上の点からの半径)。
export const SMASH_CLEARANCE = Object.freeze({ torso: 0.13, head: 0.09, headLift: 0.09, margin: 0.03 });

const DEG = Math.PI / 180;
const ARM_FREE = [['RightUpperArm', 0], ['RightUpperArm', 1], ['RightUpperArm', 2],
  ['RightLowerArm', 0], ['RightLowerArm', 1], ['RightHand', 0], ['RightHand', 1], ['RightHand', 2]];
const ARM_STARTS = [
  { RightUpperArm: [-150, 0, -20], RightLowerArm: [-100, 0, 0], RightHand: [0, 0, 0] },
  { RightUpperArm: [-90, 40, -60], RightLowerArm: [-60, 0, 0], RightHand: [0, 0, 0] },
  { RightUpperArm: [-60, 70, -90], RightLowerArm: [-40, 0, 0], RightHand: [0, 0, 0] },
  { RightUpperArm: [-30, 0, -10], RightLowerArm: [-40, 0, 0], RightHand: [0, 0, 0] },
];

// 右腕(肩・ひじ・手首)の角度を、曲がる範囲の中で少しずつ動かし、手首と棒の先を決めた場所へ近づける。
// 腕と棒が胴・頭に入り込む分は罰点にして避ける。
function smashSolver(joints) {
  const byName = new Map(joints.map(joint => [joint.name, joint]));
  const at = name => new Vector3().fromArray(byName.get(name).position);
  const chainOf = name => {
    const chain = [];
    for (let joint = byName.get(name); joint; joint = joint.parent ? byName.get(joint.parent) : null) chain.unshift(joint);
    return chain;
  };
  const offsetsOf = chain => chain.map((joint, index) => {
    const offset = new Vector3().fromArray(joint.position);
    return index ? offset.sub(new Vector3().fromArray(chain[index - 1].position)) : offset;
  });
  const unit = new Vector3(1, 1, 1);
  const zero = [0, 0, 0];
  const local = (offset, angles) => new Matrix4().compose(offset,
    new Quaternion().setFromEuler(new Euler(angles[0] * DEG, angles[1] * DEG, angles[2] * DEG, 'XYZ')), unit);
  const handChain = chainOf('RightHand'), handOffsets = offsetsOf(handChain);
  const first = handChain.findIndex(joint => joint.name.startsWith('Right'));
  const shoulder = at('RightUpperArm');
  const armLength = at('RightLowerArm').distanceTo(shoulder) + at('RightHand').distanceTo(at('RightLowerArm'));
  const placed = (pose, name, point = [0, 0, 0]) => {
    const chain = chainOf(name), offsets = offsetsOf(chain), matrix = new Matrix4();
    chain.forEach((joint, index) => matrix.multiply(local(offsets[index], pose[joint.name] ?? zero)));
    return new Vector3().fromArray(point).applyMatrix4(matrix);
  };
  const ab = new Vector3(), ap = new Vector3(), closest = new Vector3();
  const segmentDistance = (point, a, b) => {
    ab.subVectors(b, a); ap.subVectors(point, a);
    const along = MathUtils.clamp(ap.dot(ab) / ab.lengthSq(), 0, 1);
    return point.distanceTo(closest.copy(a).addScaledVector(ab, along));
  };
  function reach(base, arm) {
    const matrix = base.clone();
    let upper, elbow;
    for (let index = first; index < handChain.length; index++) {
      const name = handChain[index].name;
      matrix.multiply(local(handOffsets[index], arm[name] ?? zero));
      if (name === 'RightUpperArm') upper = new Vector3().setFromMatrixPosition(matrix);
      if (name === 'RightLowerArm') elbow = new Vector3().setFromMatrixPosition(matrix);
    }
    return {
      upper, elbow, hand: new Vector3().setFromMatrixPosition(matrix),
      tip: new Vector3(0, 0, COMPARE_STICK.tip).applyMatrix4(matrix),
      butt: new Vector3(0, 0, -COMPARE_STICK.butt).applyMatrix4(matrix),
    };
  }
  function solve(bodyPose, spec, starts) {
    const base = new Matrix4();
    for (let index = 0; index < first; index++) base.multiply(local(handOffsets[index], bodyPose[handChain[index].name] ?? zero));
    const torsoA = at('Hips');
    const torsoB = placed(bodyPose, 'Neck');
    const headCenter = placed(bodyPose, 'Head', [0, SMASH_CLEARANCE.headLift, 0]);
    const torso = SMASH_CLEARANCE.torso + SMASH_CLEARANCE.margin, head = SMASH_CLEARANCE.head + SMASH_CLEARANCE.margin;
    const wantHand = shoulder.clone().add(new Vector3(...spec.hand).multiplyScalar(armLength));
    const wantTip = wantHand.clone().addScaledVector(new Vector3(...spec.dir).normalize(), COMPARE_STICK.tip);
    const cost = arm => {
      const found = reach(base, arm);
      let penalty = 0;
      const check = point => {
        penalty += Math.max(0, torso - segmentDistance(point, torsoA, torsoB)) + Math.max(0, head - point.distanceTo(headCenter));
      };
      for (const along of [0.5, 1]) check(found.upper.clone().lerp(found.elbow, along));
      for (const along of [0.25, 0.5, 0.75, 1]) check(found.elbow.clone().lerp(found.hand, along));
      for (let along = 0; along <= 1.0001; along += 0.125) check(found.butt.clone().lerp(found.tip, along));
      return found.hand.distanceTo(wantHand) + 0.6 * found.tip.distanceTo(wantTip) + 3 * penalty;
    };
    let best = null;
    for (const start of starts) {
      let arm = Object.fromEntries(['RightUpperArm', 'RightLowerArm', 'RightHand'].map(name => [name, [...(start[name] ?? zero)]]));
      let score = cost(arm);
      for (let step = 16; step >= 0.25; step /= 2) {
        for (let improved = true; improved;) {
          improved = false;
          for (const [name, axis] of ARM_FREE) {
            const [min, max] = SAMPLE_LIMITS[name][['x', 'y', 'z'][axis]];
            for (const direction of [1, -1]) {
              const value = Math.round(MathUtils.clamp(arm[name][axis] + direction * step, min, max) * 10) / 10;
              if (value === arm[name][axis]) continue;
              const trial = { ...arm, [name]: [...arm[name]] };
              trial[name][axis] = value;
              const next = cost(trial);
              if (next < score - 1e-7) { arm = trial; score = next; improved = true; }
            }
          }
        }
      }
      if (!best || score < best.score) best = { arm, score };
    }
    return best.arm;
  }
  return { solve, shoulder, armLength };
}

// 叩く(通常攻撃): 重い棒を右手で持ち、構え → ため(振り上げて体を引く)→ 一気に振る → 当たって止まる → 振り抜いて沈む → 構え。
// 手の場所は右肩からの向きと腕の長さの倍数、棒の向きは世界の向き(x: 左が +、y: 上が +、z: 前が +)。
const SMASH_GUARD = { hand: [0.15, -0.3, 0.5], dir: [0.1, 0.85, 0.5], Spine: [4, 0, 0], Chest: [4, 0, 0],
  left: [[-35, 0, 12], [-80, 0, 0]] };
const SMASH_STAGES = {
  A: { bulge: 0,
    wind: { hand: [-0.1, 0.5, -0.05], dir: [-0.1, 0.92, -0.38], Spine: [-4, -3, 0], Chest: [-10, -5, 0], left: [[-50, 0, 14], [-90, 0, 0]] },
    hit: { hand: [0.1, -0.35, 0.8], dir: [0, -0.78, 0.62], Spine: [10, 3, 0], Chest: [16, 5, 0], left: [[-30, 0, 20], [-70, 0, 0]] },
    follow: { hand: [0.1, -0.6, 0.55], dir: [0, -0.95, 0.3], Spine: [18, 5, 0], Chest: [22, 8, 0], left: [[-18, 0, 26], [-55, 0, 0]] } },
  B: { bulge: 0.25,
    wind: { hand: [-0.05, 0.45, -0.05], dir: [-0.55, 0.75, -0.37], Spine: [-3, -10, 3], Chest: [-9, -16, 4], left: [[-50, 0, 14], [-90, 0, 0]] },
    hit: { hand: [0.4, -0.45, 0.6], dir: [0.65, -0.65, 0.4], Spine: [9, 10, -4], Chest: [14, 20, -6], left: [[-30, 0, 20], [-70, 0, 0]] },
    follow: { hand: [0.45, -0.65, 0.45], dir: [0.7, -0.7, 0.1], Spine: [16, 14, -5], Chest: [20, 26, -8], left: [[-18, 0, 26], [-55, 0, 0]] } },
  C: { bulge: 0.35,
    wind: { hand: [-0.3, 0.1, -0.35], dir: [-0.75, 0.1, -0.65], Spine: [-2, -16, 4], Chest: [-6, -26, 6], left: [[-50, 0, 14], [-90, 0, 0]] },
    hit: { hand: [0.45, -0.45, 0.6], dir: [0.95, 0, 0.3], Spine: [6, 14, -5], Chest: [8, 30, -8], left: [[-30, 0, 20], [-70, 0, 0]] },
    follow: { hand: [0.65, -0.45, 0.35], dir: [0.98, -0.1, 0.1], Spine: [10, 18, -6], Chest: [12, 30, -10], left: [[-18, 0, 26], [-55, 0, 0]] } },
};
// [時刻, 前の形, 次の形, 手首の進み, 棒の向きの進み, 腰(Spine)の進み, 背骨(Chest)の進み]
// 腰が先、背骨、肩と手首、棒の向きの順に少しずつ遅れる。0.5 と 0.6 は同じ形(当たって止まる)。
const SMASH_ROWS = [
  [0, 'guard', 'guard', 0, 0, 0, 0],
  [0.18, 'guard', 'wind', 0.5, 0.5, 0.5, 0.5],
  [0.35, 'wind', 'wind', 0, 0, 0, 0],
  [0.4, 'wind', 'hit', 0.2, 0.1, 0.55, 0.4],
  [0.45, 'wind', 'hit', 0.6, 0.45, 0.95, 0.85],
  [0.5, 'hit', 'hit', 0, 0, 0, 0],
  [0.6, 'hit', 'hit', 0, 0, 0, 0],
  [0.75, 'follow', 'follow', 0, 0, 0, 0],
  [0.975, 'follow', 'guard', 0.5, 0.5, 0.5, 0.5],
  [1.2, 'guard', 'guard', 0, 0, 0, 0],
];
const SMASH_DURATION = 1.2;
// 体が沈む量(0 = 構え、1 = いちばん沈む)。
const SMASH_SINK = [[0, 0], [0.35, 0.3], [0.5, 0.6], [0.6, 0.7], [0.75, 1], [1.2, 0]];
const SMASH_STANCE = Object.freeze({ hip: -10, knee: 34, stagger: 0.2 });

const smashCache = new WeakMap();
function smashMotion(joints, key) {
  let motions = smashCache.get(joints);
  if (!motions) smashCache.set(joints, motions = new Map());
  if (!motions.has(key)) motions.set(key, buildSmash(joints, key));
  return structuredClone(motions.get(key));
}

function buildSmash(joints, key) {
  const groundedKey = groundLegs(joints);
  const solver = smashSolver(joints);
  const fists = handShape('fist', 'Right');
  const variant = SMASH_STAGES[key];
  const stage = name => name === 'guard' ? SMASH_GUARD : variant[name];
  const mix = (a, b, p) => a.map((value, index) => value + (b[index] - value) * p);
  const solved = new Map();
  let previous = null;
  const keys = [];
  for (const [t, fromName, toName, pHand, pDir, pSpine, pChest] of SMASH_ROWS) {
    const from = stage(fromName), to = stage(toName);
    const swing = fromName === 'wind' && toName === 'hit';
    const hand = mix(from.hand, to.hand, pHand);
    if (swing) hand[2] += variant.bulge * 4 * pHand * (1 - pHand);
    const dir = mix(from.dir, to.dir, pDir);
    const Spine = mix(from.Spine, to.Spine, pSpine), Chest = mix(from.Chest, to.Chest, pChest);
    const pose = {
      ...fists, Spine, Chest, Head: [-0.4 * (Spine[0] + Chest[0]), -0.5 * (Spine[1] + Chest[1]), 0],
      LeftUpperArm: mix(from.left[0], to.left[0], pSpine), LeftLowerArm: mix(from.left[1], to.left[1], pSpine),
    };
    // 0.6 は 0.5 と、最後は最初と、まったく同じ腕にする。
    const same = t === 0.6 ? 0.5 : t === SMASH_DURATION ? 0 : null;
    if (same !== null) Object.assign(pose, solved.get(same).arm);
    else {
      const starts = [previous ?? ARM_STARTS[3]];
      if (t === 0 || t === 0.35 || t === 0.5) starts.push(...ARM_STARTS);
      Object.assign(pose, solver.solve(pose, { hand, dir }, starts));
    }
    const arm = { RightUpperArm: pose.RightUpperArm, RightLowerArm: pose.RightLowerArm, RightHand: pose.RightHand };
    solved.set(t, { arm });
    previous = arm;
    keys.push(groundedKey(t, pose, SMASH_STANCE.hip, SMASH_STANCE.knee));
  }
  return { name: 'SampleSmash', label: '比べる: 叩く', duration: SMASH_DURATION, loop: false, ease: 'ease', keys };
}

function smashSink(t) {
  for (let index = 1; index < SMASH_SINK.length; index++) {
    const [end, to] = SMASH_SINK[index], [begin, from] = SMASH_SINK[index - 1];
    if (t <= end) return from + (to - from) * MathUtils.smoothstep(t, begin, end);
  }
  return SMASH_SINK.at(-1)[1];
}

const smashFollow = t => smooth01((t - 0.6) / 0.15) * (1 - smooth01((t - 0.75) / 0.45));

function smashClip(body, option, height) {
  return bakeSmash(body, option.name, option.key, height);
}

// 体の沈みに合わせて、腰の位置と、足を床に保つための曲げを細かく焼く。左足が前。
function bakeSmash(body, name, direction, height, { hipShift = 0, deep = false } = {}) {
  const { joints, rig } = body;
  const motion = smashMotion(joints, direction);
  motion.name = name;
  const base = buildCustomClip(rig?.prepareCustomMotion(motion) ?? motion, body);
  const right = legSegments(joints, 'Right'), left = legSegments(joints, 'Left');
  const { hip: baseHip, knee: baseKnee } = SMASH_STANCE;
  const size = Math.min(1, height / 1.7);
  const stagger = SMASH_STANCE.stagger * size;
  const rightAnkle = bentAnkle(right, baseHip, baseKnee);
  const leftAnkle = bentAnkle(left, baseHip, baseKnee);
  const front = leftAnkle.clone().add(new Vector3(0, 0, stagger));
  const at = name => new Vector3().fromArray(joints.find(joint => joint.name === name).position);
  const ball = hipShift ? rightAnkle.clone().add(at('RightToes').sub(at('RightFoot'))) : null;
  const hips = base.tracks.find(track => track.name === 'Hips.position');
  const start = new Vector3().fromArray(hips.values);
  const legs = new Map(['Right', 'Left'].flatMap(side => legJointNames.map(name => [side + name, []])));
  const toes = hipShift ? [] : null;
  const times = [], positions = [], rotation = new Quaternion();
  const frames = Math.round(SMASH_DURATION * 300);
  for (let frame = 0; frame <= frames; frame++) {
    const t = SMASH_DURATION * frame / frames;
    // 深い振り抜きでは、腰をさらに落とす(上体の前傾は smashAfterClip で足す)。
    const sink = smashSink(t) + (deep ? 1.1 * smashFollow(t) : 0);
    // 右足首を基準にして沈み、左足首も構えと同じ場所に保つ。
    const rearHip = baseHip - 14 * sink, rearKnee = baseKnee + 20 * sink;
    const shift = rightAnkle.clone().sub(bentAnkle(right, rearHip, rearKnee));
    let angles = { Right: [rearHip, rearKnee, -rearHip - rearKnee] };
    if (ball) {
      const settle = 1 - smooth01((t - 0.75) / 0.45);
      const push = smooth01((t - 0.34) / 0.13) * settle;
      const heel = (8 + 100 * hipShift) * smooth01((t - 0.32) / 0.13) * settle;
      const rear = ankleAtHeelLift(rightAnkle, ball, heel * DEG);
      shift.z = MathUtils.lerp(shift.z, hipShift * size, push);
      shift.y = Math.min(shift.y + 0.1 * hipShift * size * push,
        hipReachHeight(rear, right, shift.z, 0.99), hipReachHeight(front, left, shift.z, 0.99));
      angles = {
        Right: plantedLegAngles('Right', right, rear.clone().sub(shift), heel),
        Left: plantedLegAngles('Left', left, front.clone().sub(shift)),
      };
      // かかとを上げても、つま先から先は床と平行のまま。
      rotation.setFromAxisAngle(xAxis, -heel * DEG).toArray(toes, toes.length);
    } else {
      const [frontHip, frontKnee] = anglesForAnkle(left, front.clone().sub(shift));
      angles.Left = [frontHip, frontKnee, -frontHip - frontKnee];
    }
    start.clone().add(shift).toArray(positions, positions.length);
    for (const side of ['Right', 'Left']) {
      for (const [index, angle] of angles[side].entries()) {
        const values = legs.get(side + legJointNames[index]);
        rotation.setFromAxisAngle(xAxis, MathUtils.degToRad(angle)).toArray(values, values.length);
      }
    }
    times.push(t);
  }
  if (toes) legs.set('RightToes', toes);
  base.tracks = base.tracks.filter(track => track !== hips && !legs.has(track.name.replace(/\.quaternion$/, '')));
  base.tracks.push(new VectorKeyframeTrack(hips.name, times, positions),
    ...[...legs].map(([name, values]) => new QuaternionKeyframeTrack(`${name}.quaternion`, times, values)));
  base.name = name;
  return rig?.prepareClip(base) ?? base;
}

// 指の回転は、人形ごとの指の向きに直したあとの値で、曲がる範囲と同じ物差しでは測れない。握りは元のまま使う。
const FINGER_TRACK = /(Thumb|Index|Middle|Ring|Little)\d\.quaternion$/;

// 曲がる範囲の中で、元の向きに一番近い角度(ラジアン)を探す。
// x・y・z を別々に切りそろえると、ひじが 90 度ねじれた所で向きが急に飛ぶので、1 つずつ何度か合わせ直す。
export function nearestInLimits(target, limits, outputAngles) {
  const axes = ['x', 'y', 'z'];
  const start = new Euler().setFromQuaternion(target, 'XYZ');
  const range = axes.map(axis => limits[axis].map(value => value * DEG));
  const angles = axes.map((axis, index) => MathUtils.clamp(start[axis], ...range[index]));
  if (axes.every((axis, index) => Math.abs(start[axis] - angles[index]) <= 1e-6)) {
    outputAngles?.push(...angles);
    return null;
  }
  const trial = new Quaternion(), euler = new Euler();
  const dot = (index, value) => {
    const next = [...angles];
    next[index] = value;
    return trial.setFromEuler(euler.set(...next, 'XYZ')).dot(target);
  };
  for (let round = 0; round < 40; round++) {
    for (const index of [0, 1, 2]) {
      const [min, max] = range[index];
      if (min === max) continue;
      // 1 つの角度だけを動かすと、近さは cos(角度/2) と sin(角度/2) の足し算になる。
      const cos = dot(index, 0), sin = dot(index, Math.PI);
      const sign = Math.sign(dot(index, angles[index])) || 1;
      const best = 2 * Math.atan2(sign * sin, sign * cos);
      if (best >= min && best <= max) angles[index] = best;
      else angles[index] = Math.abs(dot(index, min)) >= Math.abs(dot(index, max)) ? min : max;
    }
  }
  outputAngles?.push(...angles);
  return new Quaternion().setFromEuler(new Euler(...angles, 'XYZ'));
}

function bakeLimitedSmash(body, option, height, stance) {
  const clip = bakeSmash(body, option.name, 'A', height, stance);
  // 補間の途中でひじなどが曲がる範囲を外れるので、再生用のキーを細かく置いて角度を収める。
  const frames = Math.round(clip.duration * 960);
  const times = Array.from({ length: frames + 1 }, (_, frame) => frame * clip.duration / frames);
  const rotation = new Quaternion();
  clip.tracks = clip.tracks.map(track => {
    const limits = SAMPLE_LIMITS[track.name.replace(/\.quaternion$/, '')];
    if (!limits || FINGER_TRACK.test(track.name)) return track;
    const sample = track.createInterpolant();
    const values = [];
    let corrected = false;
    for (const time of times) {
      rotation.fromArray(sample.evaluate(time)).normalize();
      const inside = nearestInLimits(rotation, limits);
      if (inside) corrected = true;
      (inside ?? rotation).toArray(values, values.length);
    }
    return corrected ? new QuaternionKeyframeTrack(track.name, times, values) : track;
  });
  return clip;
}

// 同じ姿勢を別の時刻に置く。区間の端にもキーを置くので、止めた所からなめらかに続けられる。
function retimeSmash(clip, spans) {
  clip.tracks = clip.tracks.map(track => {
    const times = [], values = [], sample = track.createInterpolant();
    const add = (time, source) => {
      times.push(time);
      values.push(...sample.evaluate(source));
    };
    add(0, spans[0][0]);
    for (const [from, to, start, end] of spans) {
      const low = Math.fround(Math.min(from, to)), high = Math.fround(Math.max(from, to));
      const inside = track.times.filter(t => t > low && t < high);
      if (from > to) inside.reverse();
      for (const t of inside) add(start + (end - start) * (t - from) / (to - from), t);
      add(end, to);
    }
    return new track.constructor(track.name, times, values, track.getInterpolation());
  });
  clip.duration = spans.at(-1)[3];
  return clip;
}

function smashWindClip(body, option, height) {
  const clip = bakeLimitedSmash(body, option, height);
  const wind = { A: 0.2, B: 0.35, C: 0.65 }[option.key];
  if (wind === 0.35) return clip;
  const lift = Math.min(wind, 0.35);
  const spans = [[0, 0.35, 0, lift]];
  if (wind > lift) spans.push([0.35, 0.35, lift, wind]);
  spans.push([0.35, SMASH_DURATION, wind, wind + (SMASH_DURATION - 0.35)]);
  return retimeSmash(clip, spans);
}

function smashHipClip(body, option, height) {
  return bakeLimitedSmash(body, option, height, { hipShift: { A: 0, B: 0.08, C: 0.18 }[option.key] });
}

// 脚と腰の場所は床に合わせて焼いてあるので、上半身だけを替える。
const LOWER_TRACK = /^(Hips\.position|(Left|Right)(UpperLeg|LowerLeg|Foot|Toes|Toe\d)\.quaternion)$/;

// 上半身の向きを、始まりの時刻から細かいキーで置き直す(曲がる範囲の中に収める)。
function rewriteUpper(clip, begin, turnAt) {
  const steps = Math.round((clip.duration - begin) * 480);
  clip.tracks = clip.tracks.map(track => {
    if (LOWER_TRACK.test(track.name) || !track.name.endsWith('.quaternion')) return track;
    const name = track.name.replace(/\.quaternion$/, '');
    const limits = FINGER_TRACK.test(track.name) ? null : SAMPLE_LIMITS[name];
    const sample = track.createInterpolant();
    const read = t => new Quaternion().fromArray(sample.evaluate(t)).normalize();
    const turn = turnAt(name, read);
    if (!turn) return track;
    const start = Math.fround(begin), times = [], values = [];
    track.times.forEach((t, index) => {
      if (t < start - 1e-6) { times.push(t); values.push(...track.values.slice(index * 4, index * 4 + 4)); }
    });
    for (let step = 0; step <= steps; step++) {
      const t = begin + (clip.duration - begin) * step / steps;
      const rotation = turn(t);
      times.push(t);
      values.push(...((limits && nearestInLimits(rotation, limits)) ?? rotation).toArray());
    }
    return new QuaternionKeyframeTrack(track.name, times, values);
  });
  return clip;
}

// 下まで振り抜くときに、上体をさらに前へ倒す角度(度)。頭は少し起こして前を見る。
const SMASH_DEEP_LEAN = Object.freeze({ Spine: 12, Chest: 10, Head: -10 });

function smashAfterClip(body, option, height) {
  const clip = bakeLimitedSmash(body, option, height, { deep: option.key === 'C' });
  if (option.key === 'A') {
    // 当たった姿勢で止まり、振り上げ直さずに、そのまま構えへ戻る。
    const back = 0.74, end = 1.29;
    retimeSmash(clip, [[0, 0.5, 0, 0.5], [0.5, 0.5, 0.5, back], [0.5, 0, back, end]]);
    return rewriteUpper(clip, back, (name, read) => {
      const hit = read(0.6), guard = read(0);
      return t => hit.clone().slerp(guard, smooth01((t - back) / (end - back)));
    });
  }
  if (option.key === 'C') {
    return rewriteUpper(clip, 0.6, (name, read) => {
      const lean = SMASH_DEEP_LEAN[name];
      return lean && (t => new Quaternion().setFromAxisAngle(xAxis, lean * DEG * smashFollow(t)).multiply(read(t)));
    });
  }
  return clip;
}

// 一覧の並びは punch-step が先(今ある確かめがそう読む)。画面では pinned の組を先に出す。
const compareDefinitions = [
  {
    id: 'punch-step', title: '右ストレートの踏み込み', question: 'どの踏み込みが近いですか？',
    made: '2026-12-13', buildClip: punchStepClip,
    options: Object.freeze([
      Object.freeze({ key: 'A', label: 'なし', name: 'ComparePunchNoStep', note: '左足を動かさない。' }),
      Object.freeze({ key: 'B', label: '小さく', name: 'ComparePunchSmallStep', note: '左足を約15cm前に出す。' }),
      Object.freeze({ key: 'C', label: '大きく', name: 'ComparePunchLargeStep', note: '左足を約35cm前に出す。' }),
    ]),
  },
  {
    id: 'smash-direction', title: '叩く(通常攻撃)の振り方', question: 'どの振り方が近いですか？',
    made: '2026-12-13', pinned: true,
    note: '重い棒を右手で持って叩く動きで、違うのは振る向きだけです(足の形・長さ・時刻は同じ)。',
    hold: Object.freeze({ ...COMPARE_STICK }), buildClip: smashClip,
    options: Object.freeze([
      Object.freeze({ key: 'A', label: 'まっすぐ', name: 'CompareSmashStraight', note: '頭の上から真下へ振り下ろす。' }),
      Object.freeze({ key: 'B', label: 'ななめ', name: 'CompareSmashDiagonal', note: '右肩の上から左下へ振り下ろす。' }),
      Object.freeze({ key: 'C', label: 'よこ', name: 'CompareSmashSide', note: '右の横から左へ、胸〜腰の高さで振る。' }),
    ]),
  },
  // 殴る 1〜5: 前足を動かさず、後ろ足で地面を蹴って腰から右ストレートを打つ。B が土台で、1 組につき 1 つのことだけを変える。
  // 数字の表は PUNCH_BASE / PUNCH_VARIANTS(下)にある。
  {
    id: 'punch-hip', title: '殴る 1: 腰の出し方', question: 'どの腰の出し方が近いですか？',
    made: '2026-12-13', pinned: true, buildClip: punchClip,
    note: '足を前後に開いて、後ろ足で地面を蹴って右ストレートを打つ動きです。違うのは腰を前へ出す大きさだけです(かかとの上がりと後ろひざの伸びも、腰に合わせて増えます)。',
    options: Object.freeze([
      Object.freeze({ key: 'A', label: '小さく 8cm', name: 'ComparePunchHipSmall', note: '腰を約8cm前へ出す。' }),
      Object.freeze({ key: 'B', label: '中くらい 16cm', name: 'ComparePunchHipMid', note: '腰を約16cm前へ出す。' }),
      Object.freeze({ key: 'C', label: '大きく 24cm', name: 'ComparePunchHipLarge', note: '腰を約24cm前へ出す。' }),
    ]),
  },
  {
    id: 'punch-twist', title: '殴る 2: 体のひねり', question: 'どの体のひねりが近いですか？',
    made: '2026-12-13', pinned: true, buildClip: punchClip,
    note: '右ストレートを打つ動きで、違うのは腰・背骨・胸の回りの大きさだけです(曲がる範囲の中で動かします)。',
    options: Object.freeze([
      Object.freeze({ key: 'A', label: '小さく', name: 'ComparePunchTwistSmall', note: '胸の向きを、ためから当たるまでに約16度回す。' }),
      Object.freeze({ key: 'B', label: '中くらい', name: 'ComparePunchTwistMid', note: '胸の向きを、ためから当たるまでに約34度回す。' }),
      Object.freeze({ key: 'C', label: '大きく', name: 'ComparePunchTwistLarge', note: '胸の向きを、ためから当たるまでに約50度回す。' }),
    ]),
  },
  {
    id: 'punch-wind', title: '殴る 3: ための長さ', question: 'どのための長さが近いですか？',
    made: '2026-12-13', pinned: true, buildClip: punchClip,
    note: '右ストレートを打つ動きで、違うのは打つ前の「ため」の長さだけです(ための深さ・打つ速さ・止まる・戻る時間は同じ)。',
    options: Object.freeze([
      Object.freeze({ key: 'A', label: '短い 0.12秒', name: 'ComparePunchWindShort', note: 'ためが 0.12 秒。すぐ打つ。' }),
      Object.freeze({ key: 'B', label: 'ふつう 0.3秒', name: 'ComparePunchWindNormal', note: 'ためが 0.3 秒。' }),
      Object.freeze({ key: 'C', label: '長い 0.55秒', name: 'ComparePunchWindLong', note: 'ためが 0.55 秒。じっくり引いてから打つ。' }),
    ]),
  },
  {
    id: 'punch-after', title: '殴る 4: 当たった後', question: 'どの当たった後の動きが近いですか？',
    made: '2026-12-13', pinned: true, buildClip: punchClip,
    note: '右ストレートを打つ動きで、違うのは当たった後の動きだけです。',
    options: Object.freeze([
      Object.freeze({ key: 'A', label: 'すぐ引く', name: 'ComparePunchAfterCut', note: '当たったら止まらずにすぐ引く。' }),
      Object.freeze({ key: 'B', label: '少し止まる 0.1秒', name: 'ComparePunchAfterHold', note: '当たった所で 0.1 秒止まってから引く。' }),
      Object.freeze({ key: 'C', label: '押し込む', name: 'ComparePunchAfterPush', note: '0.2 秒かけて腰と肩をさらに前へ押してから引く。' }),
    ]),
  },
  {
    id: 'punch-guard', title: '殴る 5: 構えの手の高さ', question: 'どの構えの手の高さが近いですか？',
    made: '2026-12-13', pinned: true, buildClip: punchClip,
    note: '右ストレートを打つ動きで、違うのは構えの両手(グー)の高さだけです。',
    options: Object.freeze([
      Object.freeze({ key: 'A', label: '低い(胸の前)', name: 'ComparePunchGuardLow', note: '両手を胸の前に構える。' }),
      Object.freeze({ key: 'B', label: 'あごの前', name: 'ComparePunchGuardChin', note: '両手をあごの前に構える。' }),
      Object.freeze({ key: 'C', label: '高い(ほお・目の横)', name: 'ComparePunchGuardHigh', note: '両手をほおや目の横に構える。' }),
    ]),
  },
  {
    id: 'smash-wind', title: '叩く 1: ための長さ', question: 'どのための長さが近いですか？',
    made: '2026-12-13', pinned: true, hold: COMPARE_STICK, buildClip: smashWindClip,
    note: '頭の上からまっすぐ叩きます。違うのは振り始めるまでの長さだけです。',
    options: Object.freeze([
      Object.freeze({ key: 'A', label: '短い 0.2秒', name: 'CompareSmashWindShort', note: 'すばやく振り上げて叩く。' }),
      Object.freeze({ key: 'B', label: 'ふつう 0.35秒', name: 'CompareSmashWindNormal', note: '振り上げてから、そのまま叩く。' }),
      Object.freeze({ key: 'C', label: '長い 0.65秒', name: 'CompareSmashWindLong', note: '振り上げた所で少し待ってから叩く。' }),
    ]),
  },
  {
    id: 'smash-hip', title: '叩く 2: 腰と後ろ足の使い方', question: 'どの腰と後ろ足の使い方が近いですか？',
    made: '2026-12-13', pinned: true, hold: COMPARE_STICK, buildClip: smashHipClip,
    note: '頭の上からまっすぐ叩きます。違うのは腰と後ろ足の使い方だけです。',
    options: Object.freeze([
      Object.freeze({ key: 'A', label: '使わない', name: 'CompareSmashHipNone', note: '足で蹴らず、その場で沈む。' }),
      Object.freeze({ key: 'B', label: '少し', name: 'CompareSmashHipSmall', note: '後ろ足で床を蹴り、腰を約8cm前へ出す。' }),
      Object.freeze({ key: 'C', label: '大きく', name: 'CompareSmashHipLarge', note: '後ろ足で床を強く蹴り、腰を約18cm前へ出す。' }),
    ]),
  },
  {
    id: 'smash-after', title: '叩く 3: 当たった後', question: 'どの当たった後の動きが近いですか？',
    made: '2026-12-13', pinned: true, hold: COMPARE_STICK, buildClip: smashAfterClip,
    note: '頭の上からまっすぐ叩きます。違うのは当たった後の動きだけです。',
    options: Object.freeze([
      Object.freeze({ key: 'A', label: 'ぴたっと止まる', name: 'CompareSmashAfterStop', note: '当たった所で長めに止まり、それから戻す。' }),
      Object.freeze({ key: 'B', label: '少し沈む', name: 'CompareSmashAfterSink', note: '棒を少し振り抜き、体も少し沈む。' }),
      Object.freeze({ key: 'C', label: '下まで振り抜く', name: 'CompareSmashAfterLow', note: 'すねの高さまで棒を振り抜き、体も深く沈む。' }),
    ]),
  },
];
export const COMPARE_SETS = Object.freeze(compareDefinitions.map(({ buildClip, ...set }) => Object.freeze(set)));

const punchDistances = { A: 0, B: 0.15, C: 0.35 };
const legJointNames = ['UpperLeg', 'LowerLeg', 'Foot'];

// 脚の横幅は変えず、横から見た股・ひざ・足首の三角形を解く。
function anglesForAnkle({ thigh, shin }, ankle) {
  const a = Math.hypot(thigh.y, thigh.z), b = Math.hypot(shin.y, shin.z);
  const bend = Math.acos(MathUtils.clamp((ankle.y ** 2 + ankle.z ** 2 - a ** 2 - b ** 2) / (2 * a * b), -1, 1));
  const angle = point => Math.atan2(-point.z, -point.y);
  const hip = angle(ankle) - Math.atan2(b * Math.sin(bend), a + b * Math.cos(bend)) - angle(thigh);
  const knee = bend - (angle(shin) - angle(thigh));
  return [hip, knee].map(MathUtils.radToDeg);
}

function ankleAtHeelLift(ankle, ball, heel) {
  return ball.clone().add(ankle.clone().sub(ball).applyAxisAngle(xAxis, heel));
}

function legLengths({ thigh, shin }) {
  return [Math.hypot(thigh.y, thigh.z), Math.hypot(shin.y, shin.z)];
}

function hipReachHeight(ankle, leg, hipsZ, reach) {
  const [thigh, shin] = legLengths(leg);
  const limit = reach * (thigh + shin), across = ankle.z - hipsZ;
  return ankle.y + Math.sqrt(Math.max(0, limit ** 2 - across ** 2));
}

function plantedLegAngles(side, leg, ankle, heel = 0) {
  const [hip, knee] = anglesForAnkle(leg, ankle);
  return [hip, knee, heel - hip - knee].map((angle, index) =>
    MathUtils.clamp(angle, ...SAMPLE_LIMITS[side + legJointNames[index]].x));
}

function punchStepClip(body, option, height) {
  const { joints, rig } = body;
  const motion = samplePunch(joints, groundLegs(joints));
  motion.name = option.name;
  const base = buildCustomClip(rig?.prepareCustomMotion(motion) ?? motion, body);
  const size = height / 1.7;
  // 短い脚でも関節の曲がりを保てるよう、標準より小さい体では歩幅も縮める。
  const distance = punchDistances[option.key] * Math.min(1, size);
  if (distance) {
    const right = legSegments(joints, 'Right'), left = legSegments(joints, 'Left');
    const stance = motion.keys[0];
    const [baseHip] = stance.pose.RightUpperLeg, [baseKnee] = stance.pose.RightLowerLeg;
    const rightAnkle = bentAnkle(right, baseHip, baseKnee);
    const leftAnkle = bentAnkle(left, baseHip, baseKnee);
    const hips = base.tracks.find(track => track.name === 'Hips.position');
    const start = new Vector3().fromArray(hips.values);
    const legs = new Map(['Right', 'Left'].flatMap(side => legJointNames.map(name => [side + name, []])));
    const times = [], positions = [], rotation = new Quaternion();
    const [lift, land, release, settle] = motion.keys.slice(1, 5).map(key => key.t);
    // 接地を保った姿勢を細かく焼き、再生時の補間でも足裏のずれを抑える。
    const frames = Math.round(motion.duration * 300);
    for (let frame = 0; frame <= frames; frame++) {
      const t = motion.duration * frame / frames;
      const outgoing = t <= land;
      const phase = outgoing ? MathUtils.smoothstep(t, lift, land) : MathUtils.smoothstep(t, release, settle);
      const step = outgoing ? phase : 1 - phase;
      const rise = 4 * phase * (1 - phase) * distance * 0.13;
      const rearHip = baseHip + 18 * step * distance / (0.35 * size);
      const shift = rightAnkle.clone().sub(bentAnkle(right, rearHip, baseKnee));
      start.clone().add(shift).toArray(positions, positions.length);
      const target = leftAnkle.clone().add(new Vector3(0, rise, step * distance)).sub(shift);
      const [frontHip, frontKnee] = step ? anglesForAnkle(left, target) : [baseHip, baseKnee];
      for (const [side, hip, knee] of [['Right', rearHip, baseKnee], ['Left', frontHip, frontKnee]]) {
        for (const [index, angle] of [hip, knee, -hip - knee].entries()) {
          const values = legs.get(side + legJointNames[index]);
          rotation.setFromAxisAngle(xAxis, MathUtils.degToRad(angle)).toArray(values, values.length);
        }
      }
      times.push(t);
    }
    base.tracks = base.tracks.filter(track => track !== hips && !legs.has(track.name.replace(/\.quaternion$/, '')));
    base.tracks.push(new VectorKeyframeTrack(hips.name, times, positions),
      ...[...legs].map(([name, values]) => new QuaternionKeyframeTrack(`${name}.quaternion`, times, values)));
  }
  base.name = option.name;
  return rig?.prepareClip(base) ?? base;
}

// ---- 殴る: 後ろ足で地面を蹴り、腰から右ストレートを打つ(前足は床に置いたまま踏み出さない) ----
// 初めに決めた値。組ごとに変える所だけを PUNCH_VARIANTS に書く(option.name ごと)。
const PUNCH_BASE = Object.freeze({
  gap: 0.30,        // 前後の足の開き(m。身長 1.7m のとき)
  hipShift: 0.16,   // 腰の前への移動(m)。かかとの上がりも、この大きさに合わせて増える
  twist: 'mid',     // 胸の向きの回り(ためから当たるまで): small / mid / large
  windTime: 0.3,    // ための長さ(秒)
  strike: 0.14,     // 打つ時間(秒)
  hold: 0.1,        // 当たってから止まる時間(秒)
  pushTime: 0,      // 当たってから押し込む時間(秒)
  pushAmount: 0,    // 押し込む量(0 = 押し込まない、1 = 腰と肩をさらに前へ押す)
  recover: 0.5,     // 構えに戻る時間(秒)
  aimX: 0,          // 当たる拳の左右の場所(m。0 = 体の真ん中、- は右)
  guard: 'chin',    // 構えの拳の高さ: low(胸の前)/ chin(あご)/ high(ほお・目の横)
});
// 腰(Spine)と背骨(Chest)の左右の回り(度)。wind = ため、hit = 当たる時。
const PUNCH_TWIST = Object.freeze({
  small: { wind: [-3, -6], hit: [5, 10] },
  mid: { wind: [-6, -12], hit: [10, 22] },
  large: { wind: [-10, -22], hit: [16, 28] },
});
// 構え(あごの高さ)から拳をずらす高さ(m)。
const PUNCH_GUARD = Object.freeze({ low: -0.22, chin: 0, high: 0.1 });
const PUNCH_VARIANTS = Object.freeze({
  ComparePunchHipSmall: { hipShift: 0.08 }, ComparePunchHipMid: {}, ComparePunchHipLarge: { hipShift: 0.24 },
  ComparePunchTwistSmall: { twist: 'small' }, ComparePunchTwistMid: {}, ComparePunchTwistLarge: { twist: 'large' },
  ComparePunchWindShort: { windTime: 0.12 }, ComparePunchWindNormal: {}, ComparePunchWindLong: { windTime: 0.55 },
  ComparePunchAfterCut: { hold: 0 }, ComparePunchAfterHold: {}, ComparePunchAfterPush: { hold: 0, pushTime: 0.2, pushAmount: 1 },
  ComparePunchGuardLow: { guard: 'low' }, ComparePunchGuardChin: {}, ComparePunchGuardHigh: { guard: 'high' },
});
/** 殴るの組の option.name から、その動きに使う数字の表(初めに決めた値 + 組ごとの上書き)を返す。 */
export function punchParams(name) {
  return { ...PUNCH_BASE, ...PUNCH_VARIANTS[name] };
}

const smooth01 = value => { const alpha = MathUtils.clamp(value, 0, 1); return alpha * alpha * (3 - 2 * alpha); };

// 関節の角度から、ある関節の場所を出す(根から鎖をたどる)。目の場所へ手首を近づける探索も行う。
function handSolver(joints) {
  const byName = new Map(joints.map(joint => [joint.name, joint]));
  const chains = new Map();
  const chainOf = name => {
    if (!chains.has(name)) {
      const list = [];
      for (let joint = byName.get(name); joint; joint = joint.parent ? byName.get(joint.parent) : null) list.unshift(joint);
      chains.set(name, list.map((joint, index) => ({
        name: joint.name,
        offset: new Vector3().fromArray(joint.position).sub(index ? new Vector3().fromArray(list[index - 1].position) : new Vector3()),
      })));
    }
    return chains.get(name);
  };
  const matrix = new Matrix4(), local = new Matrix4(), turn = new Quaternion(), euler = new Euler(), unit = new Vector3(1, 1, 1);
  function place(pose, name) {
    matrix.identity();
    for (const { name: joint, offset } of chainOf(name)) {
      const [x, y, z] = pose[joint] ?? [0, 0, 0];
      euler.set(x * DEG, y * DEG, z * DEG, 'XYZ');
      matrix.multiply(local.compose(offset, turn.setFromEuler(euler), unit));
    }
    return new Vector3().setFromMatrixPosition(matrix);
  }
  // free の関節の角度を、曲がる範囲の中で少しずつ動かして、手首を target に近づける。動かした関節の角度だけを返す。
  function reach(start, hand, target, free) {
    let pose = { ...start };
    for (const [name] of free) pose[name] = [...(start[name] ?? [0, 0, 0])];
    let best = place(pose, hand).distanceTo(target);
    for (let step = 16; step >= 0.1; step /= 2) {
      for (let improved = true; improved;) {
        improved = false;
        for (const [name, axis] of free) {
          const [min, max] = SAMPLE_LIMITS[name][['x', 'y', 'z'][axis]];
          for (const direction of [1, -1]) {
            const value = Math.round(MathUtils.clamp(pose[name][axis] + direction * step, min, max) * 10) / 10;
            if (value === pose[name][axis]) continue;
            const trial = { ...pose, [name]: [...pose[name]] };
            trial[name][axis] = value;
            const distance = place(trial, hand).distanceTo(target);
            if (distance < best - 1e-7) { pose = trial; best = distance; improved = true; }
          }
        }
      }
    }
    return Object.fromEntries([...new Set(free.map(([name]) => name))].map(name => [name, pose[name]]));
  }
  return { place, reach };
}

// 殴るの動きの設計。poseAt(t) は上半身の角度、legsAt(t) は腰の場所と両脚の角度を返す。
function punchPlan(joints, P, size) {
  const solver = handSolver(joints);
  const at = name => new Vector3().fromArray(joints.find(joint => joint.name === name).position);
  const fists = { ...handShape('fist', 'Right'), ...handShape('fist', 'Left') };
  const { windTime: W, strike: S, hold, pushTime, recover: R } = P;
  const duration = W + S + hold + pushTime + R;
  const tw = PUNCH_TWIST[P.twist];

  // 打つ間の順番: 0 後ろ足 → 1 腰 → 2 背骨 → 3 肩 → 4 ひじ(拳は最後に伸び切る)。少しずつ遅らせ、ひじが打つ時間いっぱいで伸び切る。
  const span = S * 0.6, lag = (S - span) / 4;
  const stage = (index, tau) => smooth01((tau - lag * index) / span);
  // 時刻 → ため w(0〜1)/ 打つ途中 tau(0〜S)/ 押し込み push(0〜1)。戻りは、来た道(打つ動きの逆)をたどってから構えへ。
  const t1 = W + S, t2 = t1 + hold, t3 = t2 + pushTime, back = 0.4;
  const phaseAt = t => {
    if (t <= W) return { w: smooth01(t / W), tau: 0, push: 0 };
    if (t <= t1) return { w: 1, tau: t - W, push: 0 };
    if (t <= t2) return { w: 1, tau: S, push: 0 };
    if (t <= t3) return { w: 1, tau: S, push: smooth01((t - t2) / pushTime) };
    const u = (t - t3) / R, k = smooth01(u / back);
    return { w: 1 - smooth01((u - back) / (1 - back)), tau: S * (1 - k), push: pushTime ? 1 - k : 0 };
  };

  const torso = (w, spine, chest, push) => {
    const spineY = tw.wind[0] * w + (tw.hit[0] - tw.wind[0]) * spine + 3 * push * P.pushAmount;
    const chestY = tw.wind[1] * w + (tw.hit[1] - tw.wind[1]) * chest + 4 * push * P.pushAmount;
    // 胸を回しても顔は前を向いたまま(首から上で回りを打ち消す)。
    return { Spine: [4 + w + spine, spineY, 0], Chest: [4 + w + 3 * chest, chestY, 0], Head: [0, -(spineY + chestY), 0] };
  };
  const rightFree = [['RightUpperArm', 0], ['RightUpperArm', 2], ['RightLowerArm', 0]];
  const leftFree = [['LeftUpperArm', 0], ['LeftUpperArm', 1], ['LeftUpperArm', 2], ['LeftLowerArm', 0], ['LeftLowerArm', 1]];

  // 構え: 両手はグーであごの前(今の見本と同じ角度)。高さを変える時は、両手首を上下にずらした場所へ近づける。
  let stance = {
    ...fists, ...torso(0, 0, 0, 0),
    RightUpperArm: [-45, 0, -10], RightLowerArm: [-125, 0, 0], LeftUpperArm: [-55, 0, 12], LeftLowerArm: [-115, 0, 0],
  };
  const lift = PUNCH_GUARD[P.guard];
  if (lift) {
    const up = new Vector3(0, lift, 0);
    stance = { ...stance,
      ...solver.reach(stance, 'RightHand', solver.place(stance, 'RightHand').add(up), rightFree),
      ...solver.reach(stance, 'LeftHand', solver.place(stance, 'LeftHand').add(up), leftFree) };
  }
  // 左手は打つ間もあごの前(構えの手首の場所)に残す。胸と腰の回りに合わせて左腕を探す。
  const holdTarget = solver.place(stance, 'LeftHand');
  const holdLeft = (start, pose) => solver.reach({ ...start, ...pose }, 'LeftHand', holdTarget, leftFree);
  const leftWind = holdLeft(stance, torso(1, 0, 0, 0));
  const leftHit = holdLeft({ ...stance, ...leftWind }, torso(1, 1, 1, 0));
  const leftPush = P.pushAmount ? holdLeft({ ...stance, ...leftHit }, torso(1, 1, 1, 1)) : leftHit;
  const leftStages = [stance, { ...stance, ...leftWind }, { ...stance, ...leftHit }, { ...stance, ...leftPush }];

  // 右腕: 当たる時は肩の高さで、体の真ん中へ向けて前へ(ほぼ伸び切る)。
  const armLength = at('RightLowerArm').distanceTo(at('RightUpperArm')) + at('RightHand').distanceTo(at('RightLowerArm'));
  const reachRight = pose => {
    const start = { ...stance, ...pose, RightUpperArm: [-88, 0, -3], RightLowerArm: [-6, 0, 0] };
    const shoulder = solver.place(start, 'RightUpperArm');
    // 拳は肩の正面でなく、体の真ん中(aimX)へ届かせる。腕の伸び方は変えない。
    const length = armLength * 0.997, side = P.aimX * size - shoulder.x;
    const forward = Math.sqrt(length ** 2 - side ** 2);
    return solver.reach(start, 'RightHand', shoulder.add(new Vector3(side, 0, forward)), rightFree);
  };
  const rightHit = reachRight(torso(1, 1, 1, 0));
  const rightPush = P.pushAmount ? reachRight(torso(1, 1, 1, 1)) : rightHit;

  const path = (list, name, ...weights) => list[0][name].map((value, index) => {
    let result = value;
    weights.forEach((weight, step) => { result += (list[step + 1][name][index] - list[step][name][index]) * weight; });
    return result;
  });
  function poseAt(t) {
    const { w, tau, push } = phaseAt(t);
    const s = index => stage(index, tau);
    const rightUpper = [stance, { ...stance, ...rightHit }, { ...stance, ...rightPush }];
    return {
      ...fists, ...torso(w, s(1), s(2), push),
      RightUpperArm: path(rightUpper, 'RightUpperArm', s(3), push),
      RightLowerArm: path(rightUpper, 'RightLowerArm', s(4), push),
      LeftUpperArm: path(leftStages, 'LeftUpperArm', w, (s(1) + s(2)) / 2, push),
      LeftLowerArm: path(leftStages, 'LeftLowerArm', w, (s(1) + s(2)) / 2, push),
    };
  }

  // 脚: 横から見た股・ひざ・足首の三角形を解く。前足(左)は床の同じ場所に置いたまま、後ろ足(右)はつま先の付け根を床に付けたままかかとだけ上げる。
  const rightLeg = legSegments(joints, 'Right'), leftLeg = legSegments(joints, 'Left');
  const restRight = rightLeg.thigh.clone().add(rightLeg.shin), restLeft = leftLeg.thigh.clone().add(leftLeg.shin);
  const ball = at('RightToes').sub(at('RightUpperLeg'));
  const gap = P.gap * size;
  const [thighR, shinR] = legLengths(rightLeg);
  // 構えの腰: 両足の真ん中、ひざを約 32 度曲げた高さ。
  const hz0 = restRight.z + gap / 2;
  const reach0 = Math.sqrt(thighR ** 2 + shinR ** 2 + 2 * thighR * shinR * Math.cos(MathUtils.degToRad(32)));
  const hy0 = restRight.y + Math.sqrt(Math.max(0, reach0 ** 2 - (gap / 2) ** 2));
  const heelDegrees = 8 + 100 * P.hipShift;
  function legsAt(t) {
    const { w, tau, push } = phaseAt(t);
    const heel = MathUtils.degToRad(heelDegrees * stage(0, tau));
    const hips = stage(1, tau);
    const rear = ankleAtHeelLift(restRight, ball, heel);
    const front = restLeft.clone().add(new Vector3(0, 0, gap));
    const hz = hz0 - 0.03 * size * w + (P.hipShift * size + 0.03 * size) * hips + 0.06 * size * P.pushAmount * push;
    let hy = hy0 - 0.025 * size * w * (1 - hips) - 0.015 * size * hips;
    // 脚がいっぱいに伸びて足首が届かなくならないよう、腰の高さを抑える。
    hy = Math.min(hy, hipReachHeight(rear, rightLeg, hz, 0.965), hipReachHeight(front, leftLeg, hz, 0.965));
    return {
      hips: [0, hy, hz],
      Right: plantedLegAngles('Right', rightLeg, new Vector3(0, rear.y - hy, rear.z - hz), MathUtils.radToDeg(heel)),
      Left: plantedLegAngles('Left', leftLeg, new Vector3(0, front.y - hy, front.z - hz)),
    };
  }
  return { duration, poseAt, legsAt };
}

function punchClip(body, option, height) {
  const { joints, rig } = body;
  const plan = punchPlan(joints, punchParams(option.name), height / 1.7);
  const { duration } = plan;
  // 上半身は細かいキーで作る(キーの間は 0.01 秒以上あける)。脚と腰は下で細かく焼き直す。
  const count = Math.ceil(duration * 80);
  const motion = { name: option.name, label: '比べる: 殴る', duration, loop: false, ease: 'linear',
    keys: Array.from({ length: count + 1 }, (_, index) => {
      const t = duration * index / count;
      return { t, pose: plan.poseAt(t), hips: [0, 0, 0], ease: 'linear' };
    }) };
  const base = buildCustomClip(rig?.prepareCustomMotion(motion) ?? motion, body, { fps: 120 });
  const hips = base.tracks.find(track => track.name === 'Hips.position');
  const start = new Vector3().fromArray(hips.values);
  const legs = new Map(['Right', 'Left'].flatMap(side => legJointNames.map(name => [side + name, []])));
  const times = [], positions = [], rotation = new Quaternion();
  const frames = Math.round(duration * 300);
  for (let frame = 0; frame <= frames; frame++) {
    const t = duration * frame / frames;
    const state = plan.legsAt(t);
    start.clone().add(new Vector3().fromArray(state.hips)).toArray(positions, positions.length);
    for (const side of ['Right', 'Left']) {
      for (const [index, angle] of state[side].entries()) {
        const values = legs.get(side + legJointNames[index]);
        rotation.setFromAxisAngle(xAxis, MathUtils.degToRad(angle)).toArray(values, values.length);
      }
    }
    times.push(t);
  }
  base.tracks = base.tracks.filter(track => track !== hips && !legs.has(track.name.replace(/\.quaternion$/, '')));
  base.tracks.push(new VectorKeyframeTrack(hips.name, times, positions),
    ...[...legs].map(([name, values]) => new QuaternionKeyframeTrack(`${name}.quaternion`, times, values)));
  base.name = option.name;
  return rig?.prepareClip(base) ?? base;
}

export function buildMannequin75CompareClip(body, setId, key, height = 1.7) {
  const set = compareDefinitions.find(({ id }) => id === setId);
  const option = set?.options.find(item => item.key === key);
  return option ? set.buildClip(body, option, height) : null;
}

/** 見本を足した印を読む。前の版の '1' は、最初の 3 つを足した印として読む。 */
export function parseAddedSamples(text, legacy = ['SampleBow', 'SampleWave', 'SampleSquat']) {
  if (text === '1') return [...legacy];
  try {
    const value = JSON.parse(text);
    return Array.isArray(value) ? value.filter(name => typeof name === 'string') : [];
  } catch { return []; }
}

/** Claude が作った動きの下書きの説明(スマホ版の「猛獣便」に出す)。made は作った日、check は Claude が気になっている所。
 *  withdrawn は Claude が取り下げた日(答えを受け取った下書きは取り下げ、猛獣便のカードを消す。作り直したら withdrawn を消し made を新しくする)。 */
export const SAMPLE_NOTES = Object.freeze({
  SamplePunch: Object.freeze({ label: '見本: 右ストレート', made: '2026-12-08', withdrawn: '2026-12-09',
    note: '構え → ため(右肩を引く) → 一気に打つ → 伸び切る → 構えに戻る。1.4 秒。両手はグー。12/08 直し: 打つときも左手は顔の前に残す。',
    check: Object.freeze(['足が両足そろった立ち方のままで、踏み込みがありません', '構えの拳が少し高いかもしれません']) }),
  SampleSquat: Object.freeze({ label: '見本: しゃがんで立つ', made: '2026-12-05',
    note: '気をつけ → 股・ひざ・足首を曲げてしゃがむ(上体を少し前に倒し、腕を前に出す) → 立ち上がる。3 秒。',
    check: Object.freeze([]) }),
  SampleWave: Object.freeze({ label: '見本: 手をふる', made: '2026-12-05',
    note: '右腕を肩より上に上げ、ひじを曲げて手首を左右に 3 回ふる。3 秒でくり返す。',
    check: Object.freeze([]) }),
  SampleBow: Object.freeze({ label: '見本: おじぎ', made: '2026-12-09',
    note: '気をつけ → 腰と背骨を曲げて深くおじぎ → ゆっくり気をつけに戻る。2.5 秒。12/09 直し: 両手を太ももの横に付けたまま、腰と背骨に合わせて腕も曲げる(手は太ももに沿って少し下へ滑る)。手を前で重ねる形がよければ教えてください。',
    check: Object.freeze([]) }),
});

/** 見本の版の印(作った日と説明)。Claude が作り直すと変わる。 */
export function sampleStamp(name) {
  const info = SAMPLE_NOTES[name];
  return info ? `${info.made}|${info.note}` : '';
}

/** 入っている見本のうち、Claude が作り直したもの(覚えた印と違うもの)を新しい見本に入れ替える。消した見本は戻さない。 */
export function refreshSamples(custom, samples, versions = {}) {
  const next = { ...versions };
  let replaced = 0;
  const list = custom.map(motion => {
    const sample = samples.find(item => item.name === motion.name);
    if (!sample || next[motion.name] === sampleStamp(motion.name)) return motion;
    replaced++;
    return sample;
  });
  for (const sample of samples) next[sample.name] = sampleStamp(sample.name);
  return { custom: list, versions: next, replaced };
}
