import { Box3, MathUtils, Vector3 } from 'three';
import { POSE_JOINTS, POSE_AXES, createPoseSession, createRangeTask, angleRange,
  createMoveGesture, rotateJoint, upperJoint, mirrorState, jointPosition } from './pose_editor.mjs';
import { defaultCustomMotion, normalizeCustomMotion, addMiddleKey, removeKey,
  moveKey, setKeyState, stateAt } from './custom_motion.mjs';
import { POLISH_INFO, DEFAULT_POLISH, RECOMMENDED_POLISH, normalizePolish } from './motion_polish.mjs';
import { LIMIT_INFO } from './joint_limits.mjs';
import { DEFAULT_CHEST_BEND } from './import_body.mjs';

const copy = value => JSON.parse(JSON.stringify(value));
const standing = () => ({ pose: {}, hips: [0, 0, 0] });
const limbJoint = name => /^(Left|Right)(Hand|Toes)$/.test(name) ? name
  : /^(Left|Right)Foot$/.test(name) ? name.replace(/Foot$/, 'Toes') : null;
const node = (tag, text, className) => {
  const result = document.createElement(tag);
  if (text !== undefined) result.textContent = text;
  if (className) result.className = className;
  return result;
};

export function createChestBendControls(getRig, onChange) {
  const element = node('div');
  Object.assign(element.style, { flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem 1rem' });
  const enabled = node('input');
  enabled.type = 'checkbox';
  const toggle = node('label');
  toggle.append(enabled, '胸の部品もやわらかく曲げる');
  const softness = node('input');
  Object.assign(softness, { type: 'range', min: 0, max: 1, step: 0.01 });
  const range = node('label', 'やわらかさ');
  range.append(softness);
  for (const label of [toggle, range]) {
    Object.assign(label.style, { display: 'inline-flex', alignItems: 'center', gap: '0.4rem' });
  }
  const reset = node('button', '初期値に戻す');
  reset.type = 'button';
  element.append(toggle, range, reset);
  function sync() {
    const settings = getRig()?.chestBend;
    element.hidden = !settings;
    element.style.display = settings ? 'flex' : 'none';
    if (!settings) return;
    enabled.checked = settings.enabled;
    softness.value = settings.softness;
    softness.disabled = !settings.enabled;
  }
  function update(settings) {
    getRig()?.setChestBend?.(settings);
    sync();
    onChange();
  }
  const read = () => ({ enabled: enabled.checked, softness: softness.valueAsNumber });
  enabled.addEventListener('change', () => update(read()));
  softness.addEventListener('input', () => update(read()));
  reset.addEventListener('click', () => update(DEFAULT_CHEST_BEND));
  sync();
  return { element, sync };
}

/** 操作と表示だけを担当し、姿勢・可動範囲・補間は共通の計算部品に任せる。 */
export function createMakePanel({
  panel, viewer, camera, controls, getState, getBody, getRig = () => null,
  onPose, onChange, onChestBend = () => {}, preview, guard, prepareMotion = motion => motion,
}) {
  panel.classList.add('make-panel');
  const hasOverlay = !!viewer && !!camera;
  let active = false, selectedName = null, keyIndex = 0, joint = 'Hips';
  let mode = 'position', bodyMode = mode, axis = 'x', chain = 'auto', pinFeet = true, upper = 0;
  let session = null, bodyKey = null, formMode = null;
  let fingerRig = null, fingerJoints = [], fingerDots = [];
  let bodyJoints = POSE_JOINTS, jointLines = [];
  let closeUp = null;
  let rangeInput, rangeOutput, rangeLimits, rangeHint, undoButton;
  let gesture = null, pendingValue = null, frame = null;
  let rangeTask = null, rangeTimer = null, rangeReady = true;
  let menuOpen = false, settingsOpen = false, polishOpen = false, viewingTime = null;
  let showJoints = true, showFingerJoints = true;
  try { showJoints = localStorage.getItem('moju.mobile.showJoints') !== 'false'; } catch {}
  try { showFingerJoints = localStorage.getItem('moju.make.showFingerJoints') !== 'false'; } catch {}
  const histories = new Map();
  const motion = () => getState().custom.find(item => item.name === selectedName);
  const history = () => {
    if (!histories.has(selectedName)) histories.set(selectedName, []);
    return histories.get(selectedName);
  };
  const keyState = () => motion()?.keys[keyIndex];
  const selectedFinger = () => fingerJoints.find(item => item.name === joint);
  const selectedLimb = () => selectedFinger()?.limb ?? limbJoint(joint);
  const waist = () => fingerRig?.poseJoints ? 'Spine' : 'Hips';
  const targetJoint = () => mode === 'angle' ? upperJoint(joint, upper, bodyJoints) ?? joint : joint;
  const options = () => ({ joint: targetJoint(), axis, chain, pinFeet });
  function ensureSession() {
    const rig = getRig();
    const params = getState().params;
    const nextKey = rig ?? JSON.stringify(params);
    if (!session || bodyKey !== nextKey) {
      cancelRangeTask();
      session?.dispose();
      session = null;
      session = createPoseSession(rig ?? params);
      bodyKey = nextKey;
    }
    return session;
  }
  function showPose() {
    if (!active) return;
    viewingTime = null;
    if (!motion()) { restoreView(); onPose(null, null); return; }
    ensureSession().apply(keyState());
    onPose(session.body, motion(), keyState().t, keyState());
  }
  function seek(value) {
    if (!active || !motion()) return;
    if (gesture || pendingValue !== null) finishGesture();
    viewingTime = Math.max(0, Math.min(motion().duration, value));
    const state = stateAt(motion(), viewingTime);
    ensureSession().apply(state);
    onPose(session.body, motion(), viewingTime, state);
  }
  function restoreKey() {
    if (viewingTime !== null) { showPose(); refreshRange(); }
  }
  function notify(catalog = false) { onChange(catalog); }
  function pushUndo(snapshot = { motion: copy(motion()), keyIndex }) {
    const entries = history();
    entries.push(snapshot);
    if (entries.length > 20) entries.shift();
    if (undoButton) undoButton.disabled = false;
  }
  function replaceMotion(next) {
    const state = getState();
    next = prepareMotion(next);
    state.custom = state.custom.map(item => item.name === selectedName ? next : item);
    keyIndex = Math.min(keyIndex, next.keys.length - 1);
  }
  function edit(next, index = keyIndex) {
    finishGesture();
    pushUndo();
    replaceMotion(next);
    keyIndex = Math.min(index, motion().keys.length - 1);
    notify(); showPose(); render();
  }
  function cancelRangeTask() {
    if (rangeTimer !== null) { clearTimeout(rangeTimer); rangeTimer = null; }
    rangeTask = null;
  }
  function refreshRange() {
    cancelRangeTask();
    if (!rangeInput || !motion() || !active) return;
    const currentSession = ensureSession(), state = keyState(), currentOptions = options();
    const factor = mode === 'position' ? 100 : 1;
    const unit = mode === 'position' ? 'cm' : '度';
    const display = value => `${(value * factor).toFixed(1)} ${unit}`;
    const value = mode === 'position'
      ? jointPosition(currentSession, state, currentOptions.joint)[['x', 'y', 'z'].indexOf(axis)]
      : null;
    const limit = joint === waist() ? 0.5 : 0.8;
    const range = mode === 'position' ? { min: value - limit, max: value + limit, value }
      : angleRange(currentSession, state, currentOptions);
    rangeInput.min = String(range.min);
    rangeInput.max = String(range.max);
    rangeInput.value = String(range.value);
    rangeInput.disabled = Math.abs(range.max - range.min) < 1e-8;
    rangeInput.setAttribute('aria-valuetext', display(range.value));
    rangeOutput.value = display(range.value);
    rangeLimits.replaceChildren(node('span', display(range.min)), node('span', display(range.max)));
    rangeHint.hidden = !rangeInput.disabled;
    rangeReady = mode === 'angle';
    if (rangeReady) return;
    rangeLimits.replaceChildren(node('span', '計算中…'));
    const task = createRangeTask(currentSession, state, currentOptions);
    rangeTask = task;
    function advanceRange() {
      rangeTimer = null;
      if (rangeTask !== task) return;
      const result = task.run(8);
      if (!result) {
        rangeTimer = setTimeout(() => guard(advanceRange), 0);
        return;
      }
      rangeTask = null;
      rangeReady = true;
      rangeInput.min = String(result.min);
      rangeInput.max = String(result.max);
      rangeInput.disabled = Math.abs(result.max - result.min) < 1e-8;
      rangeLimits.replaceChildren(node('span', display(result.min)), node('span', display(result.max)));
      rangeHint.hidden = !rangeInput.disabled;
    }
    rangeTimer = setTimeout(() => guard(advanceRange), 0);
  }
  function applyPending() {
    frame = null;
    if (pendingValue === null || !motion()) return;
    const value = pendingValue;
    pendingValue = null;
    if (!gesture) {
      cancelRangeTask();
      gesture = { motion: copy(motion()), keyIndex, options: options() };
    }
    const base = gesture.motion.keys[gesture.keyIndex];
    const currentSession = ensureSession();
    if (mode === 'position' && (!gesture.move || gesture.session !== currentSession)) {
      gesture.move = createMoveGesture(currentSession, base, gesture.options);
      gesture.session = currentSession;
    }
    const result = mode === 'position' ? gesture.move.moveTo(value)
      : rotateJoint(currentSession, base, { ...gesture.options, value });
    replaceMotion(setKeyState(motion(), keyIndex, result));
    showPose();
    const actual = mode === 'position' ? jointPosition(session, result, joint)[['x', 'y', 'z'].indexOf(axis)]
      : result.pose[targetJoint()]?.[['x', 'y', 'z'].indexOf(axis)] ?? 0;
    rangeOutput.value = `${(actual * (mode === 'position' ? 100 : 1)).toFixed(1)} ${mode === 'position' ? 'cm' : '度'}`;
    rangeInput.setAttribute('aria-valuetext', rangeOutput.value);
  }
  function finishGesture() {
    if (frame !== null) { cancelAnimationFrame(frame); frame = null; }
    applyPending();
    if (!gesture) return;
    if (JSON.stringify(gesture.motion) !== JSON.stringify(motion())) {
      pushUndo({ motion: gesture.motion, keyIndex: gesture.keyIndex });
      notify();
    }
    gesture = null;
    refreshRange();
  }
  function button(parent, text, action, pressed) {
    const result = node('button', text);
    result.type = 'button';
    if (pressed !== undefined) result.setAttribute('aria-pressed', String(pressed));
    result.addEventListener('click', () => guard(action));
    parent.append(result);
    return result;
  }
  function select(parent, label, values, value, change, id) {
    const title = node('label', label);
    const input = node('select');
    input.id = id; title.htmlFor = id;
    const groups = new Map();
    for (const [key, text, group] of values) {
      if (group && !groups.has(group)) {
        const options = node('optgroup'); options.label = group;
        groups.set(group, options); input.append(options);
      }
      const option = node('option', text); option.value = String(key);
      (groups.get(group) ?? input).append(option);
    }
    input.value = String(value);
    input.addEventListener('change', () => guard(() => { finishGesture(); change(input.value); }));
    parent.append(title, input);
    return input;
  }
  function check(parent, label, checked, change) {
    const title = node('label', undefined, 'make-check');
    const input = node('input'); input.type = 'checkbox'; input.checked = checked;
    input.addEventListener('change', () => guard(() => { finishGesture(); change(input.checked); }));
    title.append(input, node('span', label)); parent.append(title);
  }
  function section(title) {
    const result = node('section', undefined, 'make-section');
    result.append(node('h3', title)); panel.append(result); return result;
  }
  function controlsChanged() { showPose(); render(); }
  function selectKey(index) {
    finishGesture(); keyIndex = index; showPose(); render();
    panel.parentElement.scrollTop = 0;
  }
  function selectJoint(name) {
    const finger = fingerJoints.some(item => item.name === name);
    if (!finger && !bodyJoints.some(item => item.name === name)) return;
    finishGesture(); joint = name; mode = finger ? 'angle' : bodyMode; upper = 0;
    if (closeUp && closeUp.limb !== selectedLimb()) restoreView();
    controlsChanged(); updateOverlay();
  }
  function renderNameForm(parent) {
    if (!formMode) return;
    const form = node('form');
    const label = node('label', '動きの名前'); label.htmlFor = 'make-name';
    const input = node('input');
    Object.assign(input, { id: 'make-name', type: 'text', required: true, maxLength: 80,
      value: formMode === 'rename' ? motion().label : '', placeholder: '例：手を振る' });
    const actions = node('div', undefined, 'make-actions');
    const submit = node('button', 'この名前にする'); submit.type = 'submit'; actions.append(submit);
    button(actions, 'やめる', () => { formMode = null; render(); });
    form.append(label, input, actions); parent.append(form);
    form.addEventListener('submit', event => {
      event.preventDefault();
      guard(() => {
        const labelText = input.value.trim();
        if (!labelText) { input.setCustomValidity('動きの名前を入れてください'); input.reportValidity(); return; }
        finishGesture();
        if (formMode === 'new') {
          const state = getState();
          if (state.custom.length >= 50) return;
          let number = 1;
          while (state.custom.some(item => item.name === `motion${number}`)) number++;
          selectedName = `motion${number}`; keyIndex = 0;
          const created = defaultCustomMotion(selectedName); created.label = labelText;
          state.custom.push(created);
          state.included.push(`u/${selectedName}`);
        } else {
          pushUndo(); replaceMotion({ ...motion(), label: labelText });
        }
        formMode = null; notify(true); showPose(); render();
      });
    });
    input.addEventListener('input', () => input.setCustomValidity(''));
    input.focus();
  }
  function render() {
    cancelRangeTask();
    panel.replaceChildren(node('h2', '作る', 'make-visually-hidden'));
    rangeInput = null;
    const current = motion();
    const main = panel.closest('main');
    if (hasOverlay && main) main.dataset.makeMiddle = String(!!current && keyIndex > 0 && keyIndex < current.keys.length - 1);
    const first = node('section', undefined, 'make-section make-motion'); panel.append(first);
    const motionRow = node('div', undefined, 'make-motion-row'); first.append(motionRow);
    if (getState().custom.length) {
      select(motionRow, '自分で作った動き', getState().custom.map(item => [item.name, item.label]), selectedName,
        name => { selectedName = name; keyIndex = 0; formMode = null; menuOpen = false; controlsChanged(); }, 'make-motion');
      const more = button(motionRow, '…', () => { menuOpen = !menuOpen; render(); });
      more.setAttribute('aria-label', '動きの操作'); more.setAttribute('aria-expanded', String(menuOpen));
      more.setAttribute('aria-controls', 'make-motion-menu');
    }
    const menu = node('div', undefined, 'make-actions make-motion-menu'); menu.id = 'make-motion-menu';
    menu.hidden = !!current && !menuOpen; first.append(menu);
    const create = button(menu, '新しく作る', () => { formMode = 'new'; menuOpen = false; render(); });
    create.className = 'make-new make-primary'; create.disabled = getState().custom.length >= 50;
    if (create.disabled) first.append(node('p', '作れる動きは50個までです。'));
    if (!current) first.append(node('p', '最初と最後のポーズを作ると、その間を自動でつないで動きにします。中間のポーズも足せます'));
    if (current) {
      button(menu, '名前を変える', () => { formMode = 'rename'; menuOpen = false; render(); });
      button(menu, 'この動きを消す', () => {
        if (!window.confirm(`「${motion().label}」を消しますか？`)) return;
        finishGesture();
        const state = getState(), removed = `u/${selectedName}`;
        state.custom = state.custom.filter(item => item.name !== selectedName);
        state.included = state.included.filter(name => name !== removed);
        delete state.tuning.offsets[removed]; histories.delete(selectedName);
        selectedName = state.custom[0]?.name ?? null; keyIndex = 0; formMode = null;
        if (state.selectedMotion === removed) state.selectedMotion = selectedName ? `u/${selectedName}` : 'Idle';
        notify(true); showPose(); render();
      });
    }
    renderNameForm(first);
    if (getRig()?.chestBend) {
      const chest = createChestBendControls(getRig, () => {
        getBody()?.syncChestBend?.();
        onChestBend();
      });
      first.append(chest.element);
    }
    if (!current) return;

    const keys = node('section', undefined, 'make-section make-key-section'); panel.append(keys);
    const keyToolbar = node('div', undefined, 'make-key-toolbar'); keys.append(keyToolbar);
    const keyRow = node('div', undefined, 'make-keys'); keyToolbar.append(keyRow);
    const previewButton = button(keyToolbar, '再生する', () => { finishGesture(); return preview(`u/${selectedName}`); });
    previewButton.className = 'make-preview';
    current.keys.forEach((key, index) => button(keyRow,
      index === 0 ? '最初' : index === current.keys.length - 1 ? '最後' : `中間 ${key.t.toFixed(2)}秒`,
      () => selectKey(index), index === keyIndex));
    const neighbor = keyIndex === current.keys.length - 1 ? keyIndex - 1 : keyIndex + 1;
    const middleTime = (current.keys[keyIndex].t + current.keys[neighbor].t) / 2;
    const add = button(keyRow, '中間を足す', () => {
      const next = addMiddleKey(motion(), middleTime);
      edit(next, next.keys.findIndex(key => Math.abs(key.t - middleTime) < 1e-8));
    });
    add.disabled = middleTime <= 0.02 || middleTime >= current.duration - 0.02
      || current.keys.some(key => Math.abs(key.t - middleTime) < 0.01 - 1e-9);
    if (keyIndex > 0 && keyIndex < current.keys.length - 1) {
      const timeRow = node('div', undefined, 'make-key-time'); keys.append(timeRow);
      const label = node('label', 'このコマの時刻'); label.htmlFor = 'make-key-time';
      const input = node('input');
      Object.assign(input, { id: 'make-key-time', type: 'range', min: current.keys[keyIndex - 1].t + 0.01,
        max: current.keys[keyIndex + 1].t - 0.01, step: '0.001', value: current.keys[keyIndex].t });
      const output = node('output', `${current.keys[keyIndex].t.toFixed(2)} 秒`); output.htmlFor = input.id;
      input.addEventListener('input', () => { output.value = `${Number(input.value).toFixed(2)} 秒`; });
      input.addEventListener('change', () => guard(() => edit(moveKey(motion(), keyIndex, Number(input.value)))));
      timeRow.append(label, output, input);
      button(timeRow, 'この中間を消す', () => edit(removeKey(motion(), keyIndex), keyIndex - 1));
    }

    const pose = section('ポーズを直す');
    const finger = selectedFinger();
    const heading = node('div', undefined, 'make-pose-heading');
    heading.append(pose.firstChild); pose.append(heading);
    if (hasOverlay) check(heading, fingerJoints.length ? '体の関節の丸を出す' : '関節の丸を出す', showJoints, value => {
      showJoints = value;
      try { localStorage.setItem('moju.mobile.showJoints', String(value)); } catch {}
      updateOverlay();
    });
    if (hasOverlay && fingerJoints.length) check(pose, '指の玉を出す', showFingerJoints, value => {
      showFingerJoints = value;
      try { localStorage.setItem('moju.make.showFingerJoints', String(value)); } catch {}
      updateOverlay();
    });
    pose.addEventListener('pointerdown', restoreKey, true);
    pose.addEventListener('focusin', restoreKey);
    const row1 = node('div', undefined, 'make-pose-row'); pose.append(row1);
    const joints = node('div', undefined, 'make-field'); row1.append(joints);
    select(joints, '関節', [...bodyJoints, ...fingerJoints].map(({ name, label, group }) => [name, label, group]),
      joint, selectJoint, 'make-joint');
    if (finger) row1.style.gridTemplateColumns = 'minmax(0, 1fr) auto';
    if (closeUp || (finger && hasOverlay && controls)) {
      button(finger ? row1 : pose, closeUp ? '全身を映す' : `${finger.kind}に寄る`, () => {
        if (closeUp) restoreView();
        else focusLimb(finger.limb);
        render(); updateOverlay();
      });
    }
    if (!finger) {
      const modes = node('div', undefined, 'make-modes'); row1.append(modes);
      modes.setAttribute('role', 'group'); modes.setAttribute('aria-label', '動かし方');
      modes.append(node('span', '動かし方'));
      for (const [value, label] of [['position', '位置'], ['angle', '角度']]) {
        button(modes, label, () => { finishGesture(); mode = bodyMode = value; upper = 0; controlsChanged(); }, mode === value);
      }
    }
    const row2 = node('div', undefined, 'make-pose-row'); pose.append(row2);
    const direction = node('div', undefined, 'make-field'); row2.append(direction);
    select(direction, '向き', POSE_AXES[mode].map(item => [item.key, item.label]), axis,
      value => { axis = value; controlsChanged(); }, 'make-axis');
    const followers = node('div', undefined, 'make-field'); row2.append(followers);
    if (mode === 'angle' && !finger) {
      const targets = [0, 1, 2].flatMap(steps => {
        const name = upperJoint(joint, steps, bodyJoints);
        const label = bodyJoints.find(item => item.name === name)?.label;
        return name ? [[steps, steps === 0 ? '選んだ関節' : `${steps} 個上（${label}）`]] : [];
      });
      select(followers, '回す関節', targets, upper, value => { upper = Number(value); controlsChanged(); }, 'make-upper');
    }
    if (mode === 'position') {
      if (joint === waist()) check(followers, '足を床に付けたまま', pinFeet, value => { pinFeet = value; controlsChanged(); });
      else select(followers, '付いてくる関節', [['auto', '自動(順に上へ)'], ...[1, 2, 3].map(value => [value, `${value} 個上まで`])], chain,
        value => { chain = value === 'auto' ? value : Number(value); controlsChanged(); }, 'make-chain');
    }
    const sliderLabel = node('label', 'いまの数字', 'make-visually-hidden'); sliderLabel.htmlFor = 'make-pose-value';
    rangeOutput = node('output'); rangeOutput.htmlFor = 'make-pose-value';
    rangeLimits = node('div', undefined, 'make-limits');
    rangeInput = node('input');
    Object.assign(rangeInput, { id: 'make-pose-value', type: 'range', step: 'any' });
    if (finger) rangeInput.setAttribute('aria-label', `${finger.label} を${POSE_AXES.angle.find(item => item.key === axis).label}`);
    rangeInput.addEventListener('input', () => {
      cancelRangeTask();
      pendingValue = Number(rangeInput.value);
      if (frame === null) frame = requestAnimationFrame(() => guard(applyPending));
    });
    rangeInput.addEventListener('change', () => guard(finishGesture));
    rangeInput.addEventListener('pointerup', () => guard(finishGesture));
    rangeInput.addEventListener('pointercancel', () => guard(finishGesture));
    rangeInput.addEventListener('blur', () => guard(finishGesture));
    rangeHint = node('p', 'この向きには、いまは動かせません'); rangeHint.setAttribute('role', 'status');
    const slider = node('div', undefined, 'make-slider');
    slider.append(sliderLabel, rangeOutput, rangeLimits, rangeInput);
    const explanation = node('small', finger ? '指の関節が曲がる範囲で止まります。' : fingerRig
      ? '床と関節の限界で止まります。他の関節を動かすと範囲が変わります。'
      : '体や関節の限界で止まります。他の関節を動かすと範囲が変わります。', 'make-explanation');
    if (!fingerRig) explanation.title = '体に当たる所と、これ以上曲がらない所で止まります。ほかの関節を動かすと、動かせる範囲は変わります。';
    pose.append(slider, rangeHint, explanation);
    const actions = node('div', undefined, 'make-actions'); pose.append(actions);
    undoButton = button(actions, '元に戻す', () => {
      finishGesture();
      const previous = history().pop(); if (!previous) return;
      const renamed = previous.motion.label !== motion().label;
      replaceMotion(previous.motion); keyIndex = previous.keyIndex;
      notify(renamed); showPose(); render();
    });
    undoButton.disabled = !history().length;
    button(actions, 'この関節を立ち姿に戻す', () => {
      const state = copy(keyState()); delete state.pose[joint];
      if (joint === waist()) state.hips = [0, 0, 0];
      edit(setKeyState(motion(), keyIndex, state));
    });
    button(actions, 'このコマを立ち姿に戻す', () => edit(setKeyState(motion(), keyIndex, standing())));
    button(actions, '左右を入れ替える', () => edit(setKeyState(motion(), keyIndex, mirrorState(keyState()))));
    if (keyIndex > 0) button(actions, '前のコマから写す', () => edit(setKeyState(motion(), keyIndex, motion().keys[keyIndex - 1])));

    const settingsBox = node('details', undefined, 'make-settings'); settingsBox.open = settingsOpen;
    settingsBox.append(node('summary', '動きの設定')); panel.append(settingsBox);
    const settings = node('div', undefined, 'make-section'); settingsBox.append(settings);
    settingsBox.addEventListener('toggle', () => { settingsOpen = settingsBox.open; });
    const durationLabel = node('label', '長さ(秒)'); durationLabel.htmlFor = 'make-duration';
    const duration = node('input');
    Object.assign(duration, { id: 'make-duration', type: 'number', min: '0.2', max: '10', step: '0.1', value: current.duration });
    function setDuration(value) {
      const length = Math.round(Math.max(0.2, Math.min(10, Number.isFinite(value) ? value : 1)) * 10) / 10;
      edit(normalizeCustomMotion({ ...motion(), duration: length,
        keys: motion().keys.map(key => ({ ...key, t: key.t * length / motion().duration })) }));
    }
    duration.addEventListener('change', () => guard(() => setDuration(duration.valueAsNumber)));
    settings.append(durationLabel, duration);
    button(settings, '初期値に戻す', () => setDuration(1));
    check(settings, '繰り返す動きにする', current.loop, loop => edit({ ...motion(), loop }));
    settings.append(node('small', '最後のポーズを最初と同じにして、つなぎ目をなくします'));
    select(settings, '速さの付き方', [['ease', 'ゆっくり始まりゆっくり止まる'], ['linear', '一定']], current.ease,
      ease => edit({ ...motion(), ease }), 'make-ease');
    const polishBox = node('details', undefined, 'make-settings make-polish'); polishBox.open = polishOpen;
    polishBox.append(node('summary', '動きを仕上げる')); panel.append(polishBox);
    polishBox.addEventListener('toggle', () => { polishOpen = polishBox.open; });
    const polish = node('div', undefined, 'make-section'); polishBox.append(polish);
    polish.append(node('p', '置いたポーズはそのままで、体の重さや勢いを自動で足します。0 にすると元の動きです'));
    const strengths = normalizePolish(current.polish);
    for (const [key, info] of Object.entries(POLISH_INFO)) {
      const row = node('div', undefined, 'make-polish-row');
      const label = node('label', info.label); label.htmlFor = `make-polish-${key}`;
      const output = node('output', strengths[key].toFixed(2)); output.htmlFor = label.htmlFor;
      const input = node('input');
      Object.assign(input, { id: label.htmlFor, type: 'range', min: info.min, max: info.max,
        step: info.step, value: strengths[key] });
      input.addEventListener('input', () => guard(() => {
        output.value = Number(input.value).toFixed(2);
      }));
      input.addEventListener('change', () => guard(() => {
        const value = Number(input.value);
        edit({ ...motion(), polish: normalizePolish({ ...motion().polish, [key]: value }) });
      }));
      row.append(label, output, input, node('small', info.description));
      button(row, '初期値に戻す', () => edit({ ...motion(),
        polish: normalizePolish({ ...motion().polish, [key]: DEFAULT_POLISH[key] }) }));
      polish.append(row);
    }
    const polishActions = node('div', undefined, 'make-actions'); polish.append(polishActions);
    button(polishActions, 'おすすめの強さにする', () => edit({ ...motion(), polish: normalizePolish(RECOMMENDED_POLISH) }));
    button(polishActions, '全部 0 に戻す', () => edit({ ...motion(), polish: normalizePolish(DEFAULT_POLISH) }));
    refreshRange();
    const selectedKey = keyRow.querySelector('[aria-pressed="true"]');
    if (selectedKey) keyRow.scrollLeft = selectedKey.offsetLeft - keyRow.offsetLeft;
  }

  const overlay = hasOverlay ? node('div', undefined, 'make-joint-overlay') : null;
  if (overlay) { viewer.append(overlay); overlay.hidden = true; }
  function makeDot(item) {
    const dot = node('button', '', 'make-joint-dot');
    dot.type = 'button';
    dot.setAttribute('aria-label', `${item.label}を選ぶ`);
    if (item.limb) dot.style.scale = '0.65';
    dot.addEventListener('click', event => guard(() => {
      if (!item.limb || event.detail === 0) selectJoint(item.name);
      else selectJoint(fingerAt(event, item));
    }));
    overlay.append(dot);
    return { ...item, dot };
  }
  let dots = (hasOverlay ? bodyJoints : []).map(makeDot);
  function fingerAt(event, item) {
    let nearest = item.name, nearestDistance = Infinity, priority = -Infinity;
    // 玉の中心に近い順に選ぶ。透明な当たり判定の重なり順には依存しない。
    for (const { name, limb, dot } of fingerDots) {
      if (limb !== item.limb || dot.hidden) continue;
      const rect = dot.getBoundingClientRect();
      const distance = Math.hypot(event.clientX - (rect.left + rect.width / 2), event.clientY - (rect.top + rect.height / 2));
      const order = Number(dot.style.zIndex);
      if (distance < nearestDistance || (distance === nearestDistance && order > priority)) {
        nearest = name; nearestDistance = distance; priority = order;
      }
    }
    return nearest;
  }
  function syncFingerJoints() {
    const rig = getRig();
    if (rig === fingerRig) return;
    restoreView();
    fingerRig = rig;
    bodyJoints = rig?.poseJoints ?? POSE_JOINTS;
    fingerJoints = (rig?.extraJoints ?? []).map(({ name }) => {
      const side = name.startsWith('Left') ? 'Left' : 'Right';
      const toe = name.startsWith(`${side}Toe`);
      const kind = toe ? '足' : '手';
      const prefix = `${side === 'Left' ? '左' : '右'}${kind}`;
      const label = LIMIT_INFO[name.replace(/^(Left|Right)/, '')].label.replace(/^左右の(足の)?/, '');
      return { name, label: `${prefix}・${label}`, group: `${prefix}の指`, kind, limb: `${side}${toe ? 'Toes' : 'Hand'}` };
    });
    if (!bodyJoints.some(item => item.name === joint) && !fingerJoints.some(item => item.name === joint)) {
      joint = waist(); mode = bodyMode;
    }
    upper = 0;
    for (const { dot } of dots) dot.remove();
    for (const { line } of jointLines) line.remove();
    dots = hasOverlay ? bodyJoints.map(makeDot) : [];
    jointLines = [];
    if (overlay && rig?.poseJoints) {
      const byName = new Map(dots.map(({ name, dot }) => [name, dot]));
      for (const item of bodyJoints) {
        const parent = byName.get(item.displayParent ?? item.parent);
        if (!parent) continue;
        const line = node('span');
        Object.assign(line.style, {
          position: 'absolute', height: '1px', background: 'var(--make-dot-border, #275e4bb3)',
          transformOrigin: 'left center',
        });
        overlay.prepend(line);
        jointLines.push({ line, from: parent, to: byName.get(item.name) });
      }
    }
    for (const { dot } of fingerDots) dot.remove();
    fingerDots = hasOverlay ? fingerJoints.map(makeDot) : [];
  }
  function focusLimb(limb) {
    const body = getBody(), anchor = body?.bones[limb];
    if (!anchor) return;
    closeUp = { limb, anchor, position: camera.position.clone(), target: controls.target.clone(), minDistance: controls.minDistance };
    frameLimb(body);
  }
  function frameLimb(body) {
    const { anchor, limb } = closeUp;
    const foot = limb.endsWith('Toes');
    const side = limb.replace(/(Hand|Toes)$/, '');
    const origin = anchor.getWorldPosition(new Vector3());
    const points = [origin];
    const ankle = foot ? body.bones[`${side}Foot`]?.getWorldPosition(new Vector3()) : null;
    if (ankle) points.push(ankle);
    for (const { name, frame } of body.extraJoints ?? getRig()?.extraJoints ?? []) {
      const bone = body.extraBones[name];
      if (!bone || !fingerJoints.some(item => item.name === name && item.limb === limb)) continue;
      points.push(bone.getWorldPosition(new Vector3()));
      if (frame && (foot || name.endsWith('3'))) {
        const length = foot ? anchor.position.length() * 0.4 : bone.position.length();
        points.push(bone.localToWorld(new Vector3(...frame.twist).multiplyScalar(length)));
      }
    }
    const center = new Box3().setFromPoints(points).getCenter(new Vector3());
    const direction = camera.position.clone().sub(controls.target).normalize();
    if (!closeUp.center) {
      const first = body.extraBones[`${side}${foot ? 'Toe1' : 'Index1'}`]?.getWorldPosition(new Vector3());
      const last = body.extraBones[`${side}${foot ? 'Toe5' : 'Little1'}`]?.getWorldPosition(new Vector3());
      if (first && last) {
        const along = first.clone().lerp(last, 0.5).sub(ankle ?? origin).normalize();
        const normal = new Vector3().crossVectors(along, last.sub(first)).normalize();
        if (normal.lengthSq() > 0) {
          if ((foot ? normal.y : normal.dot(direction)) < 0) normal.negate();
          direction.copy(normal).addScaledVector(along, -0.35).normalize();
        }
      }
    }
    const right = new Vector3().crossVectors(camera.up, direction).normalize();
    const up = new Vector3().crossVectors(direction, right);
    const slope = Math.tan(MathUtils.degToRad(camera.fov / 2)) * 0.74;
    let distance = 0;
    for (const point of points) {
      const offset = point.clone().sub(center);
      distance = Math.max(distance, offset.dot(direction) + Math.max(
        Math.abs(offset.dot(right)) / (slope * camera.aspect), Math.abs(offset.dot(up)) / slope));
    }
    closeUp.center = anchor.worldToLocal(center.clone());
    closeUp.lastCenter = center;
    closeUp.aspect = camera.aspect;
    controls.minDistance = Math.min(closeUp.minDistance, Math.max(camera.near * 2, distance * 0.55));
    controls.target.copy(center);
    camera.position.copy(center).addScaledVector(direction, distance + camera.near * 2);
    controls.update();
  }
  function restoreView() {
    if (!closeUp) return;
    const { position, target, minDistance } = closeUp;
    closeUp = null;
    controls.minDistance = minDistance;
    controls.target.copy(target);
    camera.position.copy(position);
    controls.update();
  }
  const projected = new Vector3();
  function updateOverlay() {
    if (!overlay) return;
    const limb = selectedLimb();
    const body = getBody();
    const showLimb = showFingerJoints && fingerJoints.some(item => item.limb === limb);
    overlay.hidden = !active || !motion() || !body || (!showJoints && !showLimb);
    if (!active || !body || (overlay.hidden && !closeUp)) return;
    body.group.updateMatrixWorld(true);
    if (closeUp?.aspect !== undefined) {
      if (closeUp.aspect !== camera.aspect) frameLimb(body);
      const center = closeUp.anchor.localToWorld(closeUp.center.clone());
      const shift = center.clone().sub(closeUp.lastCenter);
      if (shift.lengthSq() > 1e-12) {
        closeUp.lastCenter.copy(center);
        controls.target.add(shift);
        camera.position.add(shift);
        controls.update();
      }
    }
    if (overlay.hidden) return;
    camera.updateMatrixWorld();
    const halfWidth = viewer.clientWidth / 2, halfHeight = viewer.clientHeight / 2;
    for (const { name, limb: fingerLimb, dot } of [...dots, ...fingerDots]) {
      const bone = fingerLimb ? body.extraBones?.[name] : body.bones[name];
      if (!bone || !(fingerLimb ? showLimb && fingerLimb === limb : showJoints)) { dot.hidden = true; continue; }
      bone.getWorldPosition(projected).project(camera);
      dot.hidden = projected.z < -1 || projected.z > 1 || Math.abs(projected.x) > 1 || Math.abs(projected.y) > 1;
      dot.style.left = `${(projected.x + 1) * halfWidth}px`;
      dot.style.top = `${(1 - projected.y) * halfHeight}px`;
      dot.setAttribute('aria-pressed', String(joint === name));
      const depth = Math.round((1 - projected.z) * 50);
      const sameFinger = fingerLimb && !fingerLimb.endsWith('Toes') && name.slice(0, -1) === joint.slice(0, -1);
      dot.style.zIndex = String(fingerLimb ? 110 + (name === joint ? 202 : sameFinger ? 101 : 0) + depth
        : name === joint ? 101 : depth);
    }
    for (const { line, from, to } of jointLines) {
      line.hidden = from.hidden || to.hidden;
      if (line.hidden) continue;
      const dx = parseFloat(to.style.left) - parseFloat(from.style.left);
      const dy = parseFloat(to.style.top) - parseFloat(from.style.top);
      line.style.left = from.style.left;
      line.style.top = from.style.top;
      line.style.width = `${Math.hypot(dx, dy)}px`;
      line.style.transform = `rotate(${Math.atan2(dy, dx)}rad)`;
    }
  }
  function refresh({ clearHistory = false } = {}) {
    finishGesture();
    syncFingerJoints();
    if (clearHistory) histories.clear();
    const state = getState();
    const selected = state.selectedMotion.startsWith('u/') ? state.selectedMotion.slice(2) : selectedName;
    selectedName = state.custom.some(item => item.name === selected) ? selected : state.custom[0]?.name ?? null;
    keyIndex = Math.min(keyIndex, (motion()?.keys.length ?? 1) - 1);
    formMode = null;
    showPose(); render(); updateOverlay();
  }
  return {
    selectMotion(name) {
      finishGesture();
      if (selectedName !== name) keyIndex = 0;
      selectedName = name;
      formMode = null;
      showPose(); render(); updateOverlay();
    },
    setActive(value) {
      finishGesture(); active = value;
      if (active) refresh();
      else { cancelRangeTask(); restoreView(); }
      updateOverlay();
    },
    refresh,
    updateOverlay,
    isFocused: () => !!closeUp,
    select: selectJoint,
    seek,
    dispose() {
      active = false;
      restoreView();
      cancelRangeTask();
      finishGesture();
      session?.dispose();
      session = null;
      overlay?.remove();
      panel.replaceChildren();
      panel.classList.remove('make-panel');
    },
    state: () => copy({ active, motion: motion() ?? null, keyIndex, joint, mode, axis, chain, pinFeet,
      rangeReady: mode === 'angle' || !motion() || rangeReady,
      rotationJoint: targetJoint(), pose: keyState() ?? null, undoCount: history().length, showJoints, showFingerJoints, viewingTime }),
  };
}
