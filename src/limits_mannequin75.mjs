const CENTER_LIMITS = {
  Spine: { x: [-30, 59], z: [-20, 20] },
  Chest: { x: [-57, 51], z: [-20, 20] },
  Neck: { x: [-40, 40], z: [-30, 30] },
  Head: { x: [-40, 40], z: [-30, 30] },
};

const LEFT_LIMITS = {
  LeftUpperArm: { x: [-154, 39], z: [3, 98] },
  LeftLowerArm: { x: [-152, 7], z: [0, 0] },
  LeftHand: { x: [-70, 32], z: [-30, 30] },
  LeftUpperLeg: { x: [-87, 46], z: [-45, 45] },
  LeftLowerLeg: { x: [0, 150], z: [-6, 12] },
  LeftFoot: { x: [-35, 57], z: [-30, 29] },
  LeftShoulder: { x: [-34, 12], z: [-20, 25] },
  LeftThumb1: { x: [3, 19], z: [-3, 20] },
  LeftThumb2: { x: [-30, 27], z: [-20, -2] },
  LeftThumb3: { x: [-10, 14], z: [-20, 75] },
  LeftIndex1: { x: [-10, 73], z: [-20, 8] },
  LeftIndex2: { x: [-10, 82], z: [-20, 20] },
  LeftIndex3: { x: [-10, 105], z: [-20, 20] },
  LeftMiddle1: { x: [-10, 100], z: [-20, 20] },
  LeftMiddle2: { x: [-10, 87], z: [-20, 20] },
  LeftMiddle3: { x: [-10, 106], z: [-20, 20] },
  LeftRing1: { x: [-10, 75], z: [-20, 20] },
  LeftRing2: { x: [-10, 69], z: [-20, 20] },
  LeftRing3: { x: [-10, 86], z: [-20, 20] },
  LeftLittle1: { x: [-10, 70], z: [-20, 20] },
  LeftLittle2: { x: [-10, 64], z: [-20, 20] },
  LeftLittle3: { x: [-10, 76], z: [-20, 20] },
  LeftToe1: { x: [-37, 30], z: [-20, 20] },
  LeftToe2: { x: [-31, 100], z: [-20, 20] },
  LeftToe3: { x: [-34, 41], z: [-20, 20] },
  LeftToe4: { x: [-27, 46], z: [-20, 20] },
  LeftToe5: { x: [-34, 39], z: [-20, 10] },
};

const FINGER_JOINT = /^(Left|Right)(Thumb|Index|Middle|Ring|Little|Toe)\d$/;

// 手足の指は、曲げ・開きの向きが左右で鏡写しの枠で決まっているので、開き(z)はそのまま、ねじり(y)だけ反対に写す。
export function mirrorLimitRange(axis, [min, max], name = '') {
  if (FINGER_JOINT.test(name) && axis !== 'y') return [min, max];
  return axis === 'x' ? [min, max] : [-max || 0, -min || 0];
}

const RIGHT_LIMITS = Object.fromEntries(
  Object.entries(LEFT_LIMITS).map(([name, { x, z }]) =>
    [name.replace('Left', 'Right'), { x: mirrorLimitRange('x', x, name), z: mirrorLimitRange('z', z, name) }]),
);

// ねじり(y)の範囲は共通の初期値を使う。
export const MANNEQUIN75_LIMITS = Object.freeze({ ...CENTER_LIMITS, ...LEFT_LIMITS, ...RIGHT_LIMITS });
