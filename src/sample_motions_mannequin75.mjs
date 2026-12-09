import { Euler, MathUtils, Matrix4, Quaternion, Vector3 } from 'three';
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

export function buildMannequin75SampleMotions(joints) {
  const position = name => new Vector3().fromArray(joints.find(joint => joint.name === name).position);
  const thigh = position('RightLowerLeg').sub(position('RightUpperLeg'));
  const shin = position('RightFoot').sub(position('RightLowerLeg'));
  const restAnkle = thigh.clone().add(shin);
  const xAxis = new Vector3(1, 0, 0);

  // GLB のつま先は +Z 側。腰と背骨の +X、下向きの腕と股の -X が前へ曲がる。
  function groundedKey(t, pose, hip, knee) {
    const foot = -hip - knee;
    for (const side of ['Right', 'Left']) {
      pose[side + 'UpperLeg'] = [hip, 0, 0];
      pose[side + 'LowerLeg'] = [knee, 0, 0];
      pose[side + 'Foot'] = [foot, 0, 0];
    }
    // 足首のワールド回転を相殺し、脚を曲げた分だけ腰を動かして両足を床の同じ場所に置く。
    const ankle = thigh.clone().applyAxisAngle(xAxis, MathUtils.degToRad(hip))
      .add(shin.clone().applyAxisAngle(xAxis, MathUtils.degToRad(hip + knee)));
    return { t, pose: { ...attention, ...pose }, hips: [0, restAnkle.y - ankle.y, restAnkle.z - ankle.z] };
  }

  // 関節の角度から、ある関節に付いた点(その関節から見た、気をつけのときのずれ)の場所を出す。
  const byJoint = new Map(joints.map(joint => [joint.name, joint]));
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
    samplePunch(),
  ];

  // 右ストレート: 構え → ため(右肩を引く)→ 一気に打つ → 少し伸び切る → 構えに戻る。
  // 両手はグー。帯の速さ: ためはゆっくり、打つところは「一気に動いてから止まる」、戻りは「だんだん遅く」。
  function samplePunch() {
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
