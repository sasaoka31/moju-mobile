import { Box3, MathUtils, Vector3 } from 'three';
import { POSE_JOINTS, POSE_AXES, createPoseSession, createRangeTask, angleRange,
  createMoveGesture, rotateJoint, upperJoint, mirrorState, jointPosition } from './pose_editor.mjs';
import { defaultCustomMotion, motionKeyGap, normalizeCustomMotion, setKeyState, stateAt } from './custom_motion.mjs';
import { boundedKeyTime, createTimeline, isMiddleKey, keyAtTime, poseKeyAt, SHELF_DRAG_TYPE } from './timeline.mjs';
import { POLISH_INFO, DEFAULT_POLISH, RECOMMENDED_POLISH, normalizePolish } from './motion_polish.mjs';
import { clampPose, LIMIT_INFO } from './joint_limits.mjs';
import { DEFAULT_CHEST_BEND } from './import_body.mjs';
import { updateHelpers } from './skin.mjs';
import { POSE_SHELF_KEY, POSE_SHELF_LIMIT, POSE_SHELF_NAME_LIMIT, parsePoseShelf,
  addShelfPose, renameShelfPose, removeShelfPose, moveShelfPose, mirrorShelfPose, flipShelfPose } from './pose_shelf.mjs';

const copy = value => JSON.parse(JSON.stringify(value));
const standing = () => ({ pose: {}, hips: [0, 0, 0] });
const shelfOpenKey = 'moju.poseShelf.open';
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
function captureShelfThumbnail(canvas, renderView) {
  if (!renderView || !canvas?.width || !canvas.height) return null;
  try {
    const thumbnail = node('canvas');
    thumbnail.width = thumbnail.height = 96;
    const context = thumbnail.getContext('2d');
    if (!context) return null;
    const scale = 96 / Math.max(canvas.width, canvas.height);
    const width = canvas.width * scale, height = canvas.height * scale;
    // WebGL の描画バッファが消える前に、同じ処理の中で描いて写す。
    renderView();
    context.fillStyle = '#e1e5e6';
    context.fillRect(0, 0, 96, 96);
    context.drawImage(canvas, (96 - width) / 2, (96 - height) / 2, width, height);
    return thumbnail.toDataURL('image/jpeg', 0.82);
  } catch { return null; }
}

export function saveViewerShelfPose(state, controls, renderView) {
  try {
    const shelf = parsePoseShelf(localStorage.getItem(POSE_SHELF_KEY));
    if (shelf.length >= POSE_SHELF_LIMIT) {
      return { message: `ポーズの棚は${POSE_SHELF_LIMIT}個までです。空きを作ってから追加してください。` };
    }
    const next = addShelfPose(shelf, state, { thumbnail: captureShelfThumbnail(controls?.domElement, renderView) });
    if (next !== shelf) {
      localStorage.setItem(POSE_SHELF_KEY, JSON.stringify(next));
      return { shelf: next, message: `${next.at(-1).name} を棚に入れました` };
    }
  } catch { /* ストレージが使えない場合も画面に知らせる。 */ }
  return { message: 'ポーズの棚を保存できませんでした。' };
}

export function createMakePanel({
  panel, viewer, camera, controls, getState, getBody, getRig = () => null,
  onPose, onChange, onChestBend = () => {}, preview, guard, prepareMotion = motion => motion,
  getLimits = () => undefined, renderView, drivesViewer = () => true, onTimelineUse = () => {},
  preserveShelfPreview = () => false, shelfOnly = () => false, viewerJointVisibility,
}) {
  panel.classList.add('make-panel');
  const hasOverlay = !!viewer && !!camera;
  let active = false, selectedName = null, keyIndex = 0, joint = 'Hips';
  let mode = 'position', bodyMode = mode, axis = 'x', chain = 'auto', pinFeet = true, upper = 0;
  let session = null, bodyKey = null, formMode = null, bodySettingsOpen = false;
  let fingerRig = null, fingerJoints = [], fingerDots = [];
  let bodyJoints = POSE_JOINTS, jointLines = [];
  let closeUp = null;
  let rangeInput, rangeOutput, rangeLimits, rangeHint, undoButton, previousPoseButton;
  let gesture = null, pendingValue = null, frame = null;
  let rangeTask = null, rangeTimer = null, rangeReady = true;
  let menuOpen = false, settingsOpen = false, polishOpen = false, viewingTime = null;
  let playback = null;
  const timelineHome = node('div');
  let timelineHost = null;
  let showJoints = true, showFingerJoints = true;
  let shelf = [], shelfOpen = false, shelfSelection = null, shelfPreview = null, restoreShelfBody = null;
  let poseShelf;
  try { showJoints = localStorage.getItem('moju.mobile.showJoints') !== 'false'; } catch {}
  try { showFingerJoints = localStorage.getItem('moju.make.showFingerJoints') !== 'false'; } catch {}
  try {
    shelf = parsePoseShelf(localStorage.getItem(POSE_SHELF_KEY));
    shelfOpen = localStorage.getItem(shelfOpenKey) === 'true';
  } catch {}
  const histories = new Map();
  const motion = () => shelfOnly() ? null : getState().custom.find(item => item.name === selectedName);
  const history = () => {
    if (!histories.has(selectedName)) histories.set(selectedName, []);
    return histories.get(selectedName);
  };
  const keyState = () => motion()?.keys[keyIndex];
  const cursorTime = () => viewingTime ?? keyState()?.t ?? 0;
  const cursorPose = () => viewingTime === null ? keyState() : { ...stateAt(motion(), viewingTime), t: viewingTime };
  const cursorKey = () => !motion() ? -1 : viewingTime === null ? keyIndex : keyAtTime(motion(), viewingTime);
  const previousKey = () => motion()?.keys.findLast(key => key.t < cursorTime() - 1e-9);
  const snapshot = () => ({ motion: copy(motion()), keyIndex, viewingTime });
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
  function displayPose(state, time) {
    ensureSession().apply(state);
    onPose(session.body, motion(), time, state);
  }
  function clearShelfPreview() {
    shelfPreview?.abort();
    shelfPreview = null;
    const restore = restoreShelfBody;
    restoreShelfBody = null;
    restore?.();
  }
  function showPose() {
    viewingTime = null;
    showCursor();
  }
  function showCursor(reveal = false) {
    clearShelfPreview();
    if (!active) return;
    if (!motion()) { restoreView(); onPose(null, null); return; }
    if (drivesViewer()) displayPose(cursorPose(), cursorTime());
    timeline.update({ reveal });
    if (previousPoseButton) previousPoseButton.disabled = !previousKey();
  }
  function seek(value, reveal = true, updateRange = true) {
    if (!active || !motion() || !Number.isFinite(value)) return;
    onTimelineUse();
    pausePlayback(false);
    if (gesture || pendingValue !== null) finishGesture();
    viewingTime = Math.max(0, Math.min(motion().duration, value));
    const index = cursorKey();
    if (index >= 0) keyIndex = index;
    showCursor(reveal);
    if (updateRange) refreshRange();
    else cancelRangeTask();
  }
  function restoreKey() {
    if (shelfPreview && !motion()) { clearShelfPreview(); return; }
    if (shelfPreview) { showCursor(); refreshRange(); }
  }
  function pausePlayback(refresh = true) {
    if (!playback) return;
    cancelAnimationFrame(playback.frame);
    playback = null;
    timeline.setPlaying(false);
    const index = cursorKey();
    if (index >= 0) keyIndex = index;
    if (refresh) refreshRange();
  }
  function playTimeline() {
    if (playback || !active || !motion()) return;
    onTimelineUse();
    finishGesture();
    cancelRangeTask();
    const { duration, loop } = motion();
    const start = cursorTime() >= duration ? 0 : cursorTime();
    viewingTime = start;
    const run = playback = { frame: null, started: performance.now() };
    timeline.setPlaying(true);
    showCursor();
    function advance(now) {
      if (playback !== run) return;
      guard(() => {
        if (playback !== run) return;
        const time = start + Math.max(0, now - run.started) / 1000;
        viewingTime = loop ? time % duration : Math.min(time, duration);
        showCursor(true);
        if (!loop && time >= duration) pausePlayback();
        else run.frame = requestAnimationFrame(advance);
      });
    }
    run.frame = requestAnimationFrame(advance);
  }
  function notify(catalog = false) { onChange(catalog); }
  function pushUndo(previous = snapshot()) {
    const entries = history();
    entries.push(previous);
    if (entries.length > 20) entries.shift();
    if (undoButton) undoButton.disabled = false;
  }
  function replaceMotion(next) {
    const state = getState();
    next = prepareMotion(next);
    state.custom = state.custom.map(item => item.name === selectedName ? next : item);
    keyIndex = Math.min(keyIndex, next.keys.length - 1);
  }
  function edit(next, index = keyIndex, { preserveCursor = false } = {}) {
    onTimelineUse();
    pausePlayback(false);
    finishGesture();
    pushUndo();
    replaceMotion(next);
    if (preserveCursor) {
      const { duration } = motion();
      if (viewingTime !== null) viewingTime = Math.min(viewingTime, duration);
      panel.querySelector('#make-duration').value = duration;
      notify(); showCursor(); refreshRange();
      return;
    }
    keyIndex = Math.min(index, motion().keys.length - 1);
    notify(); showPose(); render();
  }
  function withPose(current, index, state) {
    const keys = current.keys.slice();
    keys[index] = setKeyState(current, index, state).keys[index];
    return { ...current, keys };
  }
  function editPose(change, time = cursorTime()) {
    pausePlayback(false);
    finishGesture();
    const current = motion();
    const base = time === cursorTime() ? cursorPose() : stateAt(current, time);
    const target = poseKeyAt(current, time, () => base);
    edit(withPose(target.motion, target.index, change(base)), target.index);
  }
  function editJoints(changes) {
    if (!active || !motion()) return false;
    pausePlayback();
    const base = cursorPose();
    if (Object.entries(changes).some(([name, angles]) =>
      angles.some((angle, axis) => Math.abs(angle - (base.pose[name]?.[axis] ?? 0)) > 1e-8))) {
      editPose(state => ({ ...state, pose: { ...state.pose, ...changes } }));
    }
    return true;
  }
  function beginViewerEdit() {
    if (!active || !drivesViewer() || !motion()) return null;
    pausePlayback();
    finishGesture();
    showCursor();
    const current = motion(), time = cursorTime();
    return changes => {
      if (active && drivesViewer() && motion() === current && cursorTime() === time) editJoints(changes);
    };
  }
  function moveTimelineKey(index, time) {
    const current = motion();
    const t = boundedKeyTime(current, index, time);
    if (t === current.keys[index].t) { selectKey(index); return; }
    const keys = current.keys.slice();
    keys[index] = { ...keys[index], t };
    edit({ ...current, keys }, index);
    timeline.update({ reveal: true });
  }
  function deleteTimelineKey(index) {
    const current = motion();
    if (!isMiddleKey(current, index)) return;
    edit({ ...current, keys: current.keys.filter((_, i) => i !== index) }, index - 1);
    timeline.update({ reveal: true });
  }
  function addTimelineKey(time) {
    pausePlayback(false);
    finishGesture();
    const current = motion();
    const target = poseKeyAt(current, time, () => stateAt(current, time));
    if (target.motion === current) selectKey(target.index);
    else edit(target.motion, target.index);
  }
  function insertShelfPose(id, time, mirror = false) {
    const item = shelf.find(item => item.id === id);
    // mirror なら、棚の品は変えずに左右を入れ替えた姿勢を入れる。
    if (item) editPose(() => boundedShelfState(mirror ? mirrorState(item.state) : item.state), time);
  }
  const timeline = createTimeline({
    getMotion: motion, getTime: cursorTime, getSelection: cursorKey, guard,
    isActive: () => active && !!motion() && timeline.element.getClientRects().length > 0,
    onSeek: (time, reveal = false, updateRange = true) => seek(time, reveal, updateRange), onSelect: selectKey,
    onMove: moveTimelineKey, onAdd: addTimelineKey, onDelete: deleteTimelineKey,
    onPaste: (time, pose) => editPose(() => pose, time), onShelfDrop: insertShelfPose,
    onPlay: playTimeline, onPause: () => pausePlayback(),
    onEditSpan: next => edit(next, keyIndex, { preserveCursor: true }),
  });
  timeline.setPlaying(false);
  function cancelRangeTask() {
    if (rangeTimer !== null) { clearTimeout(rangeTimer); rangeTimer = null; }
    rangeTask = null;
  }
  function refreshRange() {
    cancelRangeTask();
    if (!rangeInput || !motion() || !active) return;
    const currentSession = ensureSession(), state = cursorPose(), currentOptions = options();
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
      pausePlayback(false);
      cancelRangeTask();
      const base = cursorPose();
      const target = poseKeyAt(motion(), cursorTime(), () => base);
      gesture = { previous: snapshot(), base, target, options: options() };
    }
    const { base, target } = gesture;
    const currentSession = ensureSession();
    if (mode === 'position' && (!gesture.move || gesture.session !== currentSession)) {
      gesture.move = createMoveGesture(currentSession, base, gesture.options);
      gesture.session = currentSession;
    }
    const result = mode === 'position' ? gesture.move.moveTo(value)
      : rotateJoint(currentSession, base, { ...gesture.options, value });
    if (JSON.stringify({ pose: base.pose, hips: base.hips }) !== JSON.stringify(result) || gesture.applied) {
      keyIndex = target.index;
      replaceMotion(withPose(target.motion, keyIndex, result));
      gesture.applied = true;
    }
    if (gesture.applied) showPose();
    const actual = mode === 'position' ? jointPosition(session, result, joint)[['x', 'y', 'z'].indexOf(axis)]
      : result.pose[targetJoint()]?.[['x', 'y', 'z'].indexOf(axis)] ?? 0;
    rangeOutput.value = `${(actual * (mode === 'position' ? 100 : 1)).toFixed(1)} ${mode === 'position' ? 'cm' : '度'}`;
    rangeInput.setAttribute('aria-valuetext', rangeOutput.value);
  }
  function finishGesture() {
    if (frame !== null) { cancelAnimationFrame(frame); frame = null; }
    applyPending();
    if (!gesture) return;
    if (JSON.stringify(gesture.previous.motion) !== JSON.stringify(motion())) {
      pushUndo(gesture.previous);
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
  function controlsChanged() { pausePlayback(false); showCursor(); render(); }
  function selectKey(index) {
    onTimelineUse();
    pausePlayback(false);
    finishGesture(); keyIndex = index; showPose(); render();
    timeline.update({ reveal: true });
  }
  function selectJoint(name, fromViewer = false) {
    const finger = fingerJoints.some(item => item.name === name);
    if (!finger && !bodyJoints.some(item => item.name === name)) return;
    if (fromViewer && joint === name) return;
    finishGesture(); joint = name; mode = finger ? 'angle' : bodyMode; upper = 0;
    if (closeUp && closeUp.limb !== selectedLimb()) restoreView();
    if (fromViewer) render();
    else controlsChanged();
    updateOverlay();
  }
  // 新しく動きを作るときは、小さな窓で名前と参考にする動き(なくてもよい)だけを聞く。
  function renderNewDialog(preset) {
    const state = getState();
    let number = 1;
    while (state.custom.some(item => item.label === `動き ${number}`)) number++;
    const fallbackLabel = `動き ${number}`;
    const backdrop = node('div', undefined, 'make-dialog-backdrop');
    const form = node('form', undefined, 'make-dialog');
    if (preset) form.classList.add('make-todo-dialog');
    form.setAttribute('role', 'dialog');
    form.setAttribute('aria-modal', 'true');
    form.setAttribute('aria-labelledby', 'make-dialog-title');
    const title = node('h3', '新しく動きを作る'); title.id = 'make-dialog-title';
    const nameLabel = node('label', '動きの名前'); nameLabel.htmlFor = 'make-name';
    const input = node('input');
    Object.assign(input, { id: 'make-name', type: 'text', maxLength: 80, value: preset?.label ?? fallbackLabel });
    const refLabel = node('label', preset ? '土台にする動き' : '参考にする動き(なくてもよい)'); refLabel.htmlFor = 'make-reference';
    const reference = node('select'); reference.id = 'make-reference';
    if (preset) {
      for (const [index, source] of preset.sources.entries()) reference.append(new Option(source.label, String(index)));
    } else {
      reference.append(new Option('なし(気をつけから始める)', ''));
      for (const item of state.custom) reference.append(new Option(item.label, item.name));
    }
    const refFields = node('div', undefined, 'make-dialog-reference');
    const durationLabel = node('label', '長さ(秒)'); durationLabel.htmlFor = 'make-reference-duration';
    const duration = node('input');
    Object.assign(duration, { id: 'make-reference-duration', type: 'number', min: '0.2', max: '10', step: '0.1' });
    const countLabel = node('label', 'コマの数(取り出す数)'); countLabel.htmlFor = 'make-reference-keys';
    const count = node('input');
    Object.assign(count, { id: 'make-reference-keys', type: 'number', min: '2', max: '30', step: '1' });
    refFields.append(durationLabel, duration, countLabel, count);
    const loop = node('input'); loop.type = 'checkbox';
    const message = node('p', '', 'make-dialog-message');
    message.setAttribute('role', 'status'); message.hidden = true;
    if (preset) {
      input.required = true;
      duration.step = 'any'; duration.required = count.required = true;
      duration.value = preset.duration;
      count.value = preset.sources[0].count;
      loop.checked = preset.loop;
      const loopLabel = node('label', undefined, 'make-check');
      loopLabel.append(loop, 'くり返す'); refFields.append(loopLabel);
      let recommended = count.valueAsNumber;
      reference.addEventListener('change', () => {
        const next = preset.sources[Number(reference.value)].count;
        if (count.valueAsNumber === recommended) count.value = next;
        recommended = next;
      });
    } else {
      refFields.append(node('small', '参考の動きから、同じ間をあけて姿勢を取り出し、コマにします'));
      const syncReference = () => {
        const ref = state.custom.find(item => item.name === reference.value);
        refFields.hidden = !ref;
        if (!ref) return;
        duration.value = ref.duration;
        count.value = Math.max(2, Math.min(30, ref.keys.length > 2 ? ref.keys.length : 5));
      };
      reference.addEventListener('change', syncReference);
      syncReference();
    }
    const actions = node('div', undefined, 'make-actions');
    const submit = node('button', '編集を始める', 'make-primary'); submit.type = 'submit';
    const atCapacity = '作れる動きは50個までです。新しく作るには、先に動きを1つ消してください。';
    const showMessage = text => { message.textContent = text; message.hidden = false; };
    if (preset && state.custom.length >= 50) {
      showMessage(atCapacity);
      submit.disabled = true;
    }
    actions.append(submit);
    const close = () => { formMode = null; render(); };
    button(actions, 'やめる', close);
    form.append(title, nameLabel, input, refLabel, reference, refFields);
    if (preset) form.append(message);
    form.append(actions);
    backdrop.append(form);
    // 欄の先頭に置く(画面では真ん中に浮かぶ)。
    panel.insertBefore(backdrop, panel.children[1] ?? null);
    backdrop.addEventListener('keydown', event => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      close();
    });
    backdrop.addEventListener('pointerdown', event => { if (event.target === backdrop) close(); });
    const commit = created => {
      selectedName = created.name; keyIndex = 0;
      state.custom.push(created);
      state.included.push(`u/${selectedName}`);
      preset?.onCreated(created.name);
      onTimelineUse();
      formMode = null; notify(true); showPose(); render();
      if (preset) panel.querySelector('#make-motion')?.focus();
    };
    form.addEventListener('submit', event => {
      event.preventDefault();
      if (preset) {
        guard(async () => {
          if (submit.disabled || !backdrop.isConnected) return;
          // 画面の名前は自由に付けられる。ゲームで使う英字の名前(preset.name)は一覧で決めてある。
          const { name } = preset, label = input.value.trim();
          if (!label) {
            showMessage('動きの名前を入れてください。');
            input.focus();
            return;
          }
          const problem = () => {
            if (state.custom.length >= 50) return atCapacity;
            if (state.custom.some(item => item.name === name) || preset.reservedNames.includes(name)) {
              return 'その名前は使われています。別の名前を入れてください。';
            }
          };
          const initialProblem = problem();
          if (initialProblem) { showMessage(initialProblem); return; }
          submit.disabled = true;
          showMessage('コマを用意しています…');
          let created;
          try {
            created = await preset.create(preset.sources[Number(reference.value)], {
              name, label, duration: duration.valueAsNumber, count: count.valueAsNumber, loop: loop.checked,
            });
          } catch (error) {
            showMessage(error.message || 'コマを用意できませんでした。');
            return;
          } finally {
            submit.disabled = false;
          }
          if (!backdrop.isConnected) return;
          const reason = problem();
          if (reason) { showMessage(reason); return; }
          commit(created);
        });
        return;
      }
      guard(() => {
        if (state.custom.length >= 50) return;
        const labelText = input.value.trim() || fallbackLabel;
        pausePlayback(false);
        finishGesture();
        let id = 1;
        while (state.custom.some(item => item.name === `motion${id}`)) id++;
        const name = `motion${id}`;
        const ref = state.custom.find(item => item.name === reference.value);
        let created;
        if (ref) {
          const length = Math.max(0.2, Math.min(10, Number.isFinite(duration.valueAsNumber) ? duration.valueAsNumber : ref.duration));
          const keys = Math.max(2, Math.min(30, Math.round(Number.isFinite(count.valueAsNumber) ? count.valueAsNumber : 5)));
          created = normalizeCustomMotion({ name, label: labelText, duration: length, loop: false,
            ease: ref.ease, polish: ref.polish,
            keys: Array.from({ length: keys }, (_, i) => ({
              t: length * i / (keys - 1), ...stateAt(ref, ref.duration * i / (keys - 1)) })) });
        } else {
          created = defaultCustomMotion(name); created.label = labelText;
        }
        commit(created);
      });
    });
    input.focus();
    input.select();
  }

  function renderNameForm(parent) {
    if (!formMode) return;
    if (formMode === 'new') { renderNewDialog(); return; }
    if (typeof formMode === 'object') { renderNewDialog(formMode); return; }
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
        pausePlayback(false);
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
          onTimelineUse();
        } else {
          pushUndo(); replaceMotion({ ...motion(), label: labelText });
        }
        formMode = null; notify(true); showPose(); render();
      });
    });
    input.addEventListener('input', () => input.setCustomValidity(''));
    input.focus();
  }
  function boundedShelfState(state) {
    const body = getBody();
    const pose = Object.fromEntries(Object.entries(state.pose).filter(([name]) =>
      !body || Object.hasOwn(body.bones, name) || Object.hasOwn(body.extraBones ?? {}, name)));
    return { pose: clampPose(pose, getLimits()), hips: [...state.hips] };
  }
  const shelfThumbnail = () => captureShelfThumbnail(controls?.domElement, renderView);
  function viewShelfOnBody(state) {
    const body = getBody(), currentSession = ensureSession();
    currentSession.apply(state);
    const source = { ...currentSession.body.bones, ...currentSession.body.extraBones };
    const bones = { ...body.bones, ...body.extraBones };
    const originals = Object.entries(bones).filter(([name]) => Object.hasOwn(source, name))
      .map(([name, bone]) => ({ name, bone, position: bone.position.clone(), quaternion: bone.quaternion.clone() }));
    function renderBody() {
      updateHelpers(body);
      body.syncChestBend?.();
      body.group.updateMatrixWorld(true);
      renderView?.();
      updateOverlay();
    }
    function restore() {
      if (getBody() !== body) return;
      for (const { bone, position, quaternion } of originals) {
        bone.position.copy(position);
        bone.quaternion.copy(quaternion);
      }
      renderBody();
    }
    try {
      for (const { name, bone } of originals) {
        bone.position.copy(source[name].position);
        bone.quaternion.copy(source[name].quaternion);
      }
      renderBody();
      return restore;
    } catch (error) { restore(); throw error; }
  }
  function viewShelfPose(state) {
    pausePlayback();
    finishGesture();
    clearShelfPreview();
    state = boundedShelfState(state);
    if (motion() && drivesViewer()) displayPose(state, cursorTime());
    else restoreShelfBody = viewShelfOnBody(state);
    shelfPreview = new AbortController();
    for (const type of ['pointerdown', 'click', 'keydown', 'wheel', 'focusin', 'input', 'change']) {
      document.addEventListener(type, event => {
        if (!preserveShelfPreview(event)) restoreKey();
      }, { capture: true, passive: true, signal: shelfPreview.signal });
    }
  }
  function renderShelf() {
    const details = node('details', undefined, 'make-pose-shelf');
    details.open = shelfOpen;
    function rememberOpen() {
      shelfOpen = details.open;
      try { localStorage.setItem(shelfOpenKey, String(shelfOpen)); } catch {}
    }
    details.addEventListener('toggle', () => {
      if (!details.isConnected) return;
      rememberOpen();
      revealSelection();
    });
    const contents = node('div', undefined, 'make-section make-shelf-contents');
    const status = node('p', '');
    status.setAttribute('role', 'status');
    const list = node('div', undefined, 'make-shelf-list');
    const actions = node('div', undefined, 'make-actions make-shelf-actions');
    contents.append(status, list, actions);
    details.append(node('summary', 'ポーズの棚'), contents);
    function revealSelection() {
      const card = list.querySelector('[aria-pressed="true"]');
      if (!card || !list.clientWidth) return;
      const left = card.offsetLeft - 4;
      const right = card.offsetLeft + card.offsetWidth + 4;
      if (left < list.scrollLeft) list.scrollLeft = left;
      if (right > list.scrollLeft + list.clientWidth) list.scrollLeft = right - list.clientWidth;
    }
    function save(next) {
      try {
        localStorage.setItem(POSE_SHELF_KEY, JSON.stringify(next));
      } catch {
        status.textContent = 'ポーズの棚を保存できませんでした。';
        return false;
      }
      shelf = next;
      status.textContent = '';
      return true;
    }
    function hasSpace() {
      if (shelf.length < POSE_SHELF_LIMIT) return true;
      status.textContent = `ポーズの棚は${POSE_SHELF_LIMIT}個までです。空きを作ってから追加してください。`;
      return false;
    }
    function rename(item) {
      const form = node('form');
      const label = node('label', 'ポーズの名前'); label.htmlFor = 'make-shelf-name';
      const input = node('input');
      Object.assign(input, { id: label.htmlFor, type: 'text', value: item.name,
        required: true, maxLength: POSE_SHELF_NAME_LIMIT });
      const formActions = node('div', undefined, 'make-actions');
      const submit = node('button', 'この名前にする'); submit.type = 'submit';
      formActions.append(submit);
      button(formActions, 'やめる', () => update(true));
      form.append(label, input, formActions);
      form.addEventListener('submit', event => {
        event.preventDefault();
        guard(() => {
          if (!input.value.trim()) { input.setCustomValidity('ポーズの名前を入れてください'); input.reportValidity(); return; }
          if (save(renameShelfPose(shelf, item.id, input.value))) update(true);
        });
      });
      input.addEventListener('input', () => input.setCustomValidity(''));
      actions.replaceChildren(form);
      input.focus();
      input.select();
    }
    function update(focus = false) {
      const scroll = list.scrollLeft;
      list.replaceChildren();
      actions.replaceChildren();
      actions.hidden = true;
      if (!shelf.length) {
        list.append(node('p', '棚にポーズはありません。'));
        if (focus) details.querySelector('summary').focus();
        return;
      }
      let selectedCard;
      for (const item of shelf) {
        const selected = item.id === shelfSelection;
        const card = button(list, item.name, () => { shelfSelection = item.id; update(true); }, selected);
        card.className = 'make-shelf-card';
        card.draggable = true;
        card.addEventListener('dragstart', event => {
          event.dataTransfer.effectAllowed = 'copy';
          event.dataTransfer.setData(SHELF_DRAG_TYPE, item.id);
        });
        if (item.thumbnail) {
          const image = node('img');
          Object.assign(image, { src: item.thumbnail, alt: '', width: 96, height: 96, loading: 'lazy', draggable: false });
          image.addEventListener('error', () => { image.hidden = true; }, { once: true });
          card.prepend(image);
        }
        if (selected) selectedCard = card;
      }
      list.scrollLeft = scroll;
      if (!selectedCard) return;
      actions.hidden = false;
      revealSelection();
      if (focus) selectedCard.focus({ preventScroll: true });
      const index = shelf.findIndex(item => item.id === shelfSelection);
      const item = shelf[index];
      for (const label of ['このコマに当てる', '再生位置に差し込む']) {
        button(actions, label, () => insertShelfPose(item.id, cursorTime())).disabled = !motion();
      }
      {
        button(actions, '反転して差し込む', () => insertShelfPose(item.id, cursorTime(), true)).disabled = !motion();
      }
      button(actions, '見る', () => viewShelfPose(item.state)).disabled = !getBody();
      button(actions, '名前を変える', () => rename(item));
      button(actions, '左右を入れ替えて棚に入れる', () => {
        if (!hasSpace()) return;
        const next = mirrorShelfPose(shelf, item.id);
        const mirrored = next.at(-1);
        if (active && getBody()) {
          pausePlayback();
          finishGesture();
          const state = boundedShelfState(mirrored.state);
          const restore = motion() ? showCursor : viewShelfOnBody(state);
          try {
            if (motion()) displayPose(state, cursorTime());
            mirrored.thumbnail = shelfThumbnail();
          } finally { restore(); }
        }
        if (save(next)) { shelfSelection = mirrored.id; update(true); }
      });
      button(actions, '左右反転', () => {
        const next = flipShelfPose(shelf, item.id);
        const flipped = next.find(entry => entry.id === item.id);
        if (!flipped) return;
        if (active && getBody()) {
          pausePlayback();
          finishGesture();
          const state = boundedShelfState(flipped.state);
          const restore = motion() ? showCursor : viewShelfOnBody(state);
          try {
            if (motion()) displayPose(state, cursorTime());
            flipped.thumbnail = shelfThumbnail();
          } finally { restore(); }
        }
        if (save(next)) { shelfSelection = item.id; update(true); }
      });
      button(actions, '消す', () => {
        if (!window.confirm(`「${item.name}」を消しますか？`)) return;
        if (save(removeShelfPose(shelf, item.id))) {
          shelfSelection = (shelf[index] ?? shelf[index - 1])?.id ?? null;
          update(true);
        }
      });
      for (const [label, direction] of [['左へ', -1], ['右へ', 1]]) {
        button(actions, label, () => {
          if (save(moveShelfPose(shelf, item.id, direction))) update(true);
        }).disabled = !shelf[index + direction];
      }
    }
    update();
    return {
      details,
      showAdded(next) {
        shelf = next;
        shelfSelection = shelf.at(-1).id;
        status.textContent = '';
        update();
      },
      addCurrentPose() {
        details.open = true;
        rememberOpen();
        if (!hasSpace()) return;
        pausePlayback();
        finishGesture();
        showCursor();
        const next = addShelfPose(shelf, cursorPose(), { thumbnail: shelfThumbnail() });
        if (next !== shelf && save(next)) {
          shelfSelection = shelf.at(-1).id;
          update();
        }
      },
    };
  }
  function render() {
    cancelRangeTask();
    panel.replaceChildren(node('h2', '作る', 'make-visually-hidden'));
    rangeInput = null;
    previousPoseButton = null;
    if (shelfOnly()) {
      timeline.element.remove();
      poseShelf = renderShelf();
      panel.append(poseShelf.details);
      return;
    }
    const current = motion();
    const main = panel.closest('main');
    if (hasOverlay && main) main.dataset.makeMiddle = String(!!current && keyIndex > 0 && keyIndex < current.keys.length - 1);
    const first = node('section', undefined, 'make-section make-motion'); panel.append(first);
    const motionRow = node('div', undefined, 'make-motion-row'); first.append(motionRow);
    if (getState().custom.length) {
      select(motionRow, '自分で作った動き', getState().custom.map(item => [item.name, item.label]), selectedName,
        name => {
          pausePlayback(false);
          finishGesture();
          selectedName = name; keyIndex = 0; formMode = null; menuOpen = false;
          onTimelineUse();
          showPose(); render();
        }, 'make-motion');
      const more = button(motionRow, '…', () => { menuOpen = !menuOpen; render(); });
      more.setAttribute('aria-label', '動きの操作'); more.setAttribute('aria-expanded', String(menuOpen));
      more.setAttribute('aria-controls', 'make-motion-menu');
    }
    const menu = node('div', undefined, 'make-actions make-motion-menu'); menu.id = 'make-motion-menu';
    menu.hidden = !!current && !menuOpen; first.append(menu);
    const create = button(menu, current ? '新しく作る' : '新しく動きを作る', () => { formMode = 'new'; menuOpen = false; render(); });
    create.className = current ? 'make-new make-primary' : 'make-new make-primary make-new-big';
    create.disabled = getState().custom.length >= 50;
    if (create.disabled) first.append(node('p', '作れる動きは50個までです。'));
    if (!current) first.append(node('p', '名前と、参考にする動き(なくてもよい)を選んで始めます。最初と最後のポーズの間は自動でつながり、中間のポーズも足せます'));
    if (current) {
      button(menu, '名前を変える', () => { formMode = 'rename'; menuOpen = false; render(); });
      button(menu, 'この動きを消す', () => {
        if (!window.confirm(`「${motion().label}」を消しますか？`)) return;
        pausePlayback(false);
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
    // 胸のやわらかさは、欄のいちばん下の閉じられる「体の設定」へ(働きは同じ)。
    let bodySettings = null;
    if (getRig()?.chestBend) {
      const chest = createChestBendControls(getRig, () => {
        getBody()?.syncChestBend?.();
        onChestBend();
      });
      bodySettings = node('details', undefined, 'make-settings make-body-settings');
      bodySettings.open = bodySettingsOpen;
      bodySettings.append(node('summary', '体の設定'), chest.element);
      bodySettings.addEventListener('toggle', () => { bodySettingsOpen = bodySettings.open; });
    }
    poseShelf = renderShelf();
    if (!current) {
      timeline.element.remove(); panel.append(poseShelf.details);
      if (bodySettings) panel.append(bodySettings);
      return;
    }

    panel.append(timelineHome);
    const timelineParent = timelineHost ?? timelineHome;
    if (timeline.element.parentElement !== timelineParent) timelineParent.append(timeline.element);
    timeline.restoreScroll();
    timeline.update();

    const pose = section('ポーズを直す');
    const finger = selectedFinger();
    const heading = node('div', undefined, 'make-pose-heading');
    heading.append(pose.firstChild); pose.append(heading);
    const showBodyLabel = fingerJoints.length ? '体の関節の丸を出す' : '関節の丸を出す';
    if (viewerJointVisibility) {
      const showBalls = (parent, label, input) => check(parent, label, input.checked, value => {
        input.checked = value;
        input.dispatchEvent(new Event('change'));
      });
      showBalls(heading, showBodyLabel, viewerJointVisibility.body);
      if (fingerJoints.length) showBalls(pose, '指の玉を出す', viewerJointVisibility.fingers);
    } else if (hasOverlay) {
      check(heading, showBodyLabel, showJoints, value => {
        showJoints = value;
        try { localStorage.setItem('moju.mobile.showJoints', String(value)); } catch {}
        updateOverlay();
      });
      if (fingerJoints.length) check(pose, '指の玉を出す', showFingerJoints, value => {
        showFingerJoints = value;
        try { localStorage.setItem('moju.make.showFingerJoints', String(value)); } catch {}
        updateOverlay();
      });
    }
    pose.addEventListener('pointerdown', () => pausePlayback(), true);
    pose.addEventListener('focusin', () => pausePlayback());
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
      pausePlayback(false);
      finishGesture();
      const previous = history().pop(); if (!previous) return;
      const renamed = previous.motion.label !== motion().label;
      replaceMotion(previous.motion); keyIndex = previous.keyIndex;
      viewingTime = previous.viewingTime;
      notify(renamed); showCursor(); render();
    });
    undoButton.disabled = !history().length;
    button(actions, 'この関節を立ち姿に戻す', () => editPose(base => {
      const state = copy(base); delete state.pose[joint];
      if (joint === waist()) state.hips = [0, 0, 0];
      return state;
    }));
    button(actions, 'このコマを立ち姿に戻す', () => editPose(standing));
    button(actions, '左右を入れ替える', () => editPose(mirrorState));
    previousPoseButton = button(actions, '前のコマから写す', () => {
      const prior = previousKey();
      if (prior) editPose(() => prior);
    });
    previousPoseButton.disabled = !previousKey();
    button(actions, '今のポーズを棚に入れる', poseShelf.addCurrentPose);
    panel.append(poseShelf.details);

    const settingsBox = node('details', undefined, 'make-settings'); settingsBox.open = settingsOpen;
    settingsBox.append(node('summary', '動きの設定')); panel.append(settingsBox);
    const settings = node('div', undefined, 'make-section'); settingsBox.append(settings);
    if (preview) button(settings, '仕上がりを再生', () => {
      pausePlayback(false); finishGesture(); return preview(`u/${selectedName}`);
    }).className = 'make-preview';
    settingsBox.addEventListener('toggle', () => { settingsOpen = settingsBox.open; });
    const durationLabel = node('label', '長さ(秒)'); durationLabel.htmlFor = 'make-duration';
    const duration = node('input');
    const precise = motionKeyGap(current) < 0.01;
    Object.assign(duration, { id: 'make-duration', type: 'number', min: '0.2', max: '10',
      step: precise ? 'any' : '0.1', value: current.duration });
    function setDuration(value) {
      const bounded = Math.max(0.2, Math.min(10, Number.isFinite(value) ? value : 1));
      const length = precise ? bounded : Math.round(bounded * 10) / 10;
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
    if (bodySettings) panel.append(bodySettings);
    refreshRange();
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
    pausePlayback(false);
    finishGesture();
    syncFingerJoints();
    if (clearHistory) histories.clear();
    const state = getState();
    const selected = state.selectedMotion.startsWith('u/') ? state.selectedMotion.slice(2) : selectedName;
    const next = state.custom.some(item => item.name === selected) ? selected : state.custom[0]?.name ?? null;
    if (next !== selectedName) keyIndex = 0;
    selectedName = next;
    keyIndex = Math.min(keyIndex, (motion()?.keys.length ?? 1) - 1);
    formMode = null;
    showPose(); render(); updateOverlay();
  }
  return {
    openNewMotion(preset) {
      pausePlayback(false);
      finishGesture();
      formMode = preset; menuOpen = false;
      render();
    },
    selectMotion(name) {
      pausePlayback(false);
      finishGesture();
      if (selectedName !== name) keyIndex = 0;
      selectedName = name;
      formMode = null;
      showPose(); render(); updateOverlay();
    },
    setActive(value) {
      pausePlayback(false);
      finishGesture();
      if (!value && shelfPreview) restoreKey();
      active = value;
      if (active) refresh();
      else { cancelRangeTask(); timeline.resetPointer(); restoreView(); }
      updateOverlay();
    },
    refresh,
    showCursor,
    hasMotion: () => !!motion(),
    hasUnsavedMotion: () => formMode !== null || pendingValue !== null || !!gesture?.applied,
    pausePlayback,
    setTimelineHost(host) {
      if (timelineHost === host) return;
      timelineHost = host;
      if (!motion()) return;
      (host ?? timelineHome).append(timeline.element);
      timeline.restoreScroll();
      timeline.update();
    },
    saveViewerPose(state) {
      const result = saveViewerShelfPose(state, controls, renderView);
      if (result.shelf) {
        if (poseShelf) poseShelf.showAdded(result.shelf);
        else shelf = result.shelf;
      }
      return result.message;
    },
    updateOverlay,
    isFocused: () => !!closeUp,
    select: selectJoint,
    editJoints,
    beginViewerEdit,
    seek,
    dispose() {
      pausePlayback(false);
      active = false;
      clearShelfPreview();
      restoreView();
      cancelRangeTask();
      finishGesture();
      session?.dispose();
      session = null;
      timeline.dispose();
      overlay?.remove();
      panel.replaceChildren();
      panel.classList.remove('make-panel');
    },
    state: () => copy({ active, motion: motion() ?? null, keyIndex, joint, mode, axis, chain, pinFeet,
      rangeReady: mode === 'angle' || !motion() || rangeReady,
      rotationJoint: targetJoint(), pose: motion() ? cursorPose() : null, undoCount: history().length,
      showJoints, showFingerJoints, viewingTime, playing: playback !== null }),
  };
}
