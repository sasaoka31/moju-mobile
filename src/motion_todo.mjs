const game = name => ({ kind: 'game', name });
const library = name => ({ kind: 'library', name });
const draft = (set, times) => ({ kind: 'draft', set, key: 'A', times });

const makeRows = (group, rows) => rows.map(([id, name, label, hint, duration, loop = false, refs = []]) =>
  ({ id, name: `Lig_${name}`, label, group, hint, duration, loop, refs }));

export const MOTION_TODO = [
  ...makeRows('先に作る', [
    ['idle', 'Idle', '立つ', '足をその場に置き、息をするように体を小さく動かします。', 2, true, [game('Idle')]],
    ['walk', 'Walk', '歩く', '左右の足を交互に前へ出し、腕を軽く振ります。', 1, true, [game('Walk')]],
    ['run', 'Run', '走る', '体を少し前へ倒し、歩くときより大きく足と腕を動かします。', 0.7, true, [game('Run')]],
    ['ready', 'WeaponReady', '武器を持って構える', '武器を前に出し、ひざを少し曲げて待ちます。', 2, true, [game('q1/Sword_Idle')]],
    ['smash-1', 'Smash1', '通常攻撃：叩く 1 発目', '武器をすばやく頭の上へ上げ、前に振り下ろします。', 1.05, false,
      [game('q2/Sword_Regular_A'), draft('smash-wind', [0, 0.1, 0.2, 0.25, 0.3, 0.35, 0.45, 0.6, 0.825, 1.05])]],
    ['smash-2', 'Smash2', '通常攻撃：叩く 2 発目', '1 発目を振り下ろした姿勢から、反対の側へ続けて振ります。', 0.95, false, [library('q2/Sword_Regular_B'), game('q2/Sword_Regular_A')]],
    ['smash-3', 'Smash3', '通常攻撃：叩く 3 発目', 'もう一度大きく振り下ろし、足を止めて構えに戻ります。', 1.2, false, [library('q2/Sword_Regular_C'), game('q2/Sword_Regular_A')]],
    ['heavy-smash', 'HeavySmash', '強攻撃：叩く', '武器を上げたところで少し止まり、体ごと重く振り下ろします。', 1.6, false, [game('q2/Sword_Regular_A'), library('q2/Sword_Heavy_Combo')]],
    ['roll', 'Roll', 'ローリング', '体を丸めて前へ転がり、足を着いて起き上がります。', 0.8, false, [game('q1/Roll')]],
    ['guard', 'Guard', 'ガード', '顔や胸の前に武器を上げて、身を守ります。', 0.6, false, [game('q2/Sword_Block')]],
    ['hit', 'Hit', '攻撃を受ける', '胸に当たった勢いで体が後ろへ引け、足を踏ん張ります。', 0.5, false, [game('q1/Hit_Chest')]],
  ]),
  ...makeRows('次に作る', [
    ['thrust', 'Thrust', '通常攻撃：突く', '武器を体のそばからまっすぐ前へ出し、すぐに引き戻します。', 0.9],
    ['heavy-thrust', 'HeavyThrust', '強攻撃：突く', '武器を後ろへ引いて力をため、前へ大きく踏み込みながら突きます。', 1.5],
    ['throw', 'Throw', '投げる', '投げる手を後ろへ引き、頭の上から前へ振ります。', 1.1, false, [game('q2/OverhandThrow')]],
    ['punch', 'Punch', '素手で殴る', '後ろ足で地面を蹴り、腰をひねってこぶしを伸ばします。反対の手はあごの前に残します。', 1.04, false,
      [game('q1/Punch_Jab'), draft('punch-hip', [0, 0.15, 0.3, 0.36, 0.4, 0.44, 0.54, 0.75, 1.04])]],
    ['draw', 'DrawWeapon', '背中から武器を出す', '背中へ手を回して武器をつかみ、体の前に持ってきます。', 1.25],
    ['jump', 'Jump', 'ジャンプ', 'ひざを曲げて地面を蹴り、着地でひざを曲げます。', 0.9, false, [game('Jump')]],
    ['death', 'Death', '死ぬ', '力が抜けて地面に倒れ、そのまま止まります。', 2, false, [game('q1/Death01')]],
  ]),
  ...makeRows('敵', [
    ['enemy-melee', 'EnemyMelee', '敵の近接攻撃', '相手に向けて踏み込み、腕を大きく振ります。', 1.2, false, [game('q1/Punch_Cross')]],
    ['enemy-spore', 'EnemySpore', '敵の遠距離：胞子を放つ', '体を縮めてから、前へ開いて胞子を放ちます。', 1.4, false, [game('q1/Spell_Simple_Shoot')]],
    ['boss-strike', 'BossStrike', 'ボスの大きい一撃', '大きく振りかぶって長く待ち、一気に振り下ろします。', 2.5],
  ]),
  ...makeRows('あとでよい', [
    ['escape', 'UseEscapeDevice', '脱出装置を操作する', '装置の前に手を伸ばして操作し、手を引きます。', 1.8, false, [library('q1/Interact')]],
    ['pickup', 'PickUp', '物を拾う', 'ひざを曲げて手を伸ばし、物を持って立ち上がります。', 1.3, false, [library('q1/PickUp_Table')]],
    ['limp', 'Limp', '片脚が壊れた時の歩き', '動く脚に体重をかけ、もう片方の脚をかばいながら進みます。', 1.4, true],
    ['crawl', 'Crawl', '両脚が壊れて這う', '体を低くして、左右の腕で順に体を前へ引きます。', 1.8, true],
    ['unfreeze', 'Unfreeze', '固まった状態から動き出す', '小さく体をゆらし、少しずつ手足を動かして起き直ります。', 1.6, false, [library('q2/LayToIdle')]],
  ]),
];

export function motionTodoRefs(task, names, mannequin75) {
  return task.refs.filter(ref => ref.kind === 'draft' ? mannequin75 : names.includes(ref.name));
}

export function motionTodoStatus(task, custom, progress) {
  const saved = progress[task.id];
  const name = saved?.name ?? task.name;
  if (custom.some(motion => motion.name === name)) return { name, status: saved?.done === true ? 'done' : 'working' };
  if (name !== task.name && custom.some(motion => motion.name === task.name)) return { name: task.name, status: 'working' };
  return { name: task.name, status: 'pending' };
}

export function reconcileMotionTodo(custom, progress) {
  return Object.fromEntries(MOTION_TODO.flatMap(task => {
    const saved = progress[task.id];
    return typeof saved?.name === 'string' && custom.some(motion => motion.name === saved.name) ? [[task.id, saved]] : [];
  }));
}
