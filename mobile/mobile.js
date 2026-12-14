import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MANNEQUIN_INFO, MANNEQUIN_PRESETS, normalizeParams, buildMannequinBody } from '../src/mannequin.mjs';
import { importRiggedBody } from '../src/import_body.mjs';
import { loadDefaultMotions } from '../src/motions.mjs';
import { loadScriptedMotions, SCRIPT_LABELS, SCRIPT_GROUPS } from '../src/motion_scripts.mjs';
import { loadQuaterniusSources, createQuaterniusRetargeter, QUATERNIUS_LABELS, QUATERNIUS_GROUPS, RIGNIUM_MOTIONS } from '../src/motion_library.mjs';
import { CLEARANCE_SETTINGS, KEEP_SHAPE_GROUPS, GROUND_SETTINGS, OFFSET_JOINTS, OFFSET_AXES,
  defaultTuning, normalizeTuning, retargetOptions } from '../src/motion_tuning.mjs';
import { mannequinVolumes } from '../src/body_volumes.mjs';
import { clearArms } from '../src/arm_clearance.mjs';
import { applyFingerPose, updateHelpers, setPose } from '../src/skin.mjs';
import { exportGlb } from '../src/export_glb.mjs';
import { writeSettingsFile, readSettingsFile } from '../src/settings_file.mjs';
import { retargetCustomClips, normalizeCustomMotion } from '../src/custom_motion.mjs';
import { MOTION_TODO, motionTodoRefs, motionTodoStatus, reconcileMotionTodo } from '../src/motion_todo.mjs';
import { createMotionTodoSender, motionTodoAnswers, MOTION_MEMO_LIMIT, MOTION_PAIR_HELP } from '../src/motion_todo_send.mjs';
import { sampleDraftMotion, sampleMotion } from '../src/motion_sample.mjs';
import { buildMannequin75SampleMotions, buildMannequin75CompareClip, COMPARE_SETS,
  parseAddedSamples, refreshSamples, SAMPLE_NOTES } from '../src/sample_motions_mannequin75.mjs';
import { createCompareHold } from '../src/compare_hold.mjs';
import { latestVersion, refreshIfNew } from './version_check.mjs';
import { createPostRelay, createSentDrafts, createCompareFeedback, compareDraft, COMPARE_NONE, COMPARE_MEMO_LIMIT } from './post_relay.mjs';
import { createMobileMake } from './mobile_make.js';
import { STANDARD_NAMES, MOBILE_IMPORTED_BODY, IMPORTED_HEIGHT_INFO, defaultState, normalizeState, serializeState,
  parseState, serializeBodySettings, applySettingsFile, motionGroups, exportNames, pageAddress } from './mobile_state.mjs';

const STORAGE_KEY = 'moju.mobile.v1';
const SPEEDS = [0.25, 0.5, 1, 2];
const IMPORTED_PRESET = `imported:${MOBILE_IMPORTED_BODY.id}`;
const $ = selector => document.querySelector(selector);
const element = (tag, text, className) => {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
};
const pauseForPaint = () => new Promise(resolve => setTimeout(resolve, 0));

export async function start(runningVersion) {
  const address = pageAddress(window.location);
  const shareUrl = $('#share-url');
  const shareStatus = $('#share-status');
  shareUrl.value = address;
  shareUrl.addEventListener('click', () => shareUrl.select());
  $('#share-page').hidden = typeof navigator.share !== 'function';
  $('#share-page').addEventListener('click', async () => {
    shareStatus.textContent = '';
    try {
      await navigator.share({ title: 'Moju スマホ版', url: address });
    } catch (error) {
      if (error?.name !== 'AbortError') {
        shareStatus.textContent = '共有できませんでした。住所をコピーして送ってください。';
      }
    }
  });
  $('#copy-url').addEventListener('click', async () => {
    shareStatus.textContent = '';
    let copied = false;
    try {
      if (typeof navigator.clipboard?.writeText === 'function') {
        await navigator.clipboard.writeText(address);
        copied = true;
      }
    } catch { /* クリップボードが使えない場合は選択してコピーを試す。 */ }
    if (!copied) {
      try {
        shareUrl.focus();
        shareUrl.select();
        copied = document.execCommand('copy');
      } catch { /* 手動でコピーする案内を表示する。 */ }
    }
    shareStatus.textContent = copied
      ? 'コピーしました。送りたい相手や、別のブラウザの住所の欄に貼り付けてください。'
      : 'コピーできませんでした。上の住所を長押ししてコピーしてください。';
  });

  let state;
  try { state = parseState(localStorage.getItem(STORAGE_KEY)); }
  catch { state = defaultState(); }
  if (new URLSearchParams(window.location.search).get('body') === MOBILE_IMPORTED_BODY.id) {
    state.body = MOBILE_IMPORTED_BODY.id;
  }
  let catalog, allRows, allNames;
  const labels = new Map();
  function refreshCatalog() {
    catalog = motionGroups({ standardNames: STANDARD_NAMES, custom: state.custom, scriptGroups: SCRIPT_GROUPS,
      scriptLabels: SCRIPT_LABELS, quaterniusGroups: QUATERNIUS_GROUPS, quaterniusLabels: QUATERNIUS_LABELS });
    allRows = catalog.flatMap(group => group.rows ?? group.groups.flatMap(child => child.rows));
    allNames = allRows.map(row => row.name);
    labels.clear();
    for (const row of allRows) labels.set(row.name, row.label);
  }
  refreshCatalog();
  function cleanState(value) {
    const clean = normalizeState(value);
    clean.params = normalizeParams(clean.params, clean.preset);
    clean.tuning = normalizeTuning(clean.tuning);
    clean.speed = SPEEDS.reduce((nearest, speed) => Math.abs(speed - clean.speed) < Math.abs(nearest - clean.speed) ? speed : nearest, 1);
    const available = new Set([...allNames.filter(name => !name.startsWith('u/')),
      ...clean.custom.map(motion => `u/${motion.name}`)]);
    clean.included = clean.included.filter(name => available.has(name));
    if (!available.has(clean.selectedMotion)) clean.selectedMotion = 'Idle';
    return clean;
  }
  state = cleanState(state);
  let savedCustom = JSON.stringify(state.custom);
  window.__mobile.state = state;
  window.__mobile.clipNames = () => [...allNames];

  const status = message => { $('#status').textContent = message; $('#status').hidden = !message; };
  function showError(error) {
    const reasons = [];
    for (let cause = error; cause && reasons.length < 3; cause = cause.cause) {
      reasons.push(cause.message ?? String(cause));
    }
    $('#error').textContent = `処理に失敗しました: ${reasons.join(' / ') || '原因を確認できませんでした'}`;
    $('#error').hidden = false;
    status('');
    $('#panels').scrollTop = 0;
  }
  const clearError = () => { $('#error').hidden = true; $('#error').textContent = ''; };
  const guard = task => { Promise.resolve().then(task).catch(showError); };
  const postRelay = createPostRelay();
  const todoSender = createMotionTodoSender(postRelay);
  const todoDetails = $('#motion-todo');
  const todoOpenKey = 'moju.mobile.motionTodo.open';
  const todoProgressKey = 'moju.mobile.motionTodo.progress';
  const todoBatchButton = $('#motion-todo-send-all');
  const todoBatchStatus = $('#motion-todo-send-status');
  let todoMemoTask = null;
  let todoSendError = null;
  let todoProgress = {};
  try {
    todoDetails.open = localStorage.getItem(todoOpenKey) !== 'false';
    todoProgress = JSON.parse(localStorage.getItem(todoProgressKey)) ?? {};
  } catch { /* 初めて開いたときと同じ状態で始める。 */ }
  todoDetails.addEventListener('toggle', () => {
    try { localStorage.setItem(todoOpenKey, String(todoDetails.open)); } catch {}
    if (todoDetails.open) renderTodo();
  });
  todoBatchButton.addEventListener('click', () => guard(async () => {
    const rows = motionTodoAnswers(state, todoProgress);
    const answers = todoSender.pending(rows);
    if (!answers.length || todoSender.busy()) return;
    const sending = todoSender.send(answers);
    todoBatchStatus.textContent = 'まとめて送っています…';
    renderTodo();
    const { sent, failed, error } = await sending;
    const last = sent.at(-1);
    const count = `${answers.length} 個中 ${sent.length} 個送りました${last && failed ? `（「${last.label}」まで）` : ''}。`;
    todoBatchStatus.textContent = failed
      ? `${count}「${failed.label}」を送れませんでした。 ${error.message}`
      : count;
    if (sent.some(answer => answer.draft === rows.get(todoMemoTask)?.answer.draft)) todoMemoTask = null;
    if (sent.some(answer => answer.draft === todoSendError?.draft)) todoSendError = null;
    renderTodo();
  }));
  function saveTodoProgress() {
    try { localStorage.setItem(todoProgressKey, JSON.stringify(todoProgress)); } catch {}
  }
  function closeTodo() {
    todoDetails.open = false;
    $('#panels').scrollTop = 0;
  }
  function openTodoTask(task) {
    // ゲームで使う動き(RIGNIUM_MOTIONS)は「動き」の一覧には無いが、素材には入っている。
    const gameLabels = new Map(RIGNIUM_MOTIONS.map(motion => [motion.name, motion.label]));
    const refs = motionTodoRefs(task, [...allNames, ...gameLabels.keys()], state.body === MOBILE_IMPORTED_BODY.id);
    const sources = refs.map(ref => ({ ref, count: ref.times?.length ?? 9,
      label: ref.kind === 'draft' ? 'Claude の下書き'
        : `${ref.kind === 'game' ? '今ゲームで使っている動き' : '動きの素材'}（${gameLabels.get(ref.name) ?? labels.get(ref.name)}）` }));
    sources.push({ label: 'まっさら（気をつけから）', count: 5 });
    makeEditor.openNewMotion({
      name: task.name, label: task.label, duration: task.duration, loop: task.loop, sources,
      reservedNames: MOTION_TODO.filter(item => item !== task).map(item => item.name),
      async create({ ref }, options) {
        if (!canEditPose()) throw new Error('体を読み込み中です。少し待ってからお試しください。');
        const target = context;
        let clip;
        if (ref && ref.kind !== 'draft') {
          try { clip = await getClip(target, ref.name); }
          catch { throw new Error('土台の動きを読み込めませんでした。通信を確認してお試しください。'); }
        }
        if (!canEditPose() || context !== target) throw new Error('体の設定が変わりました。もう一度お試しください。');
        const sampleOptions = { ...options, body: target.body };
        if (ref?.kind === 'draft' && target.bodyId === MOBILE_IMPORTED_BODY.id) {
          const motion = sampleDraftMotion({ ...sampleOptions, ref, height: state.importedHeight });
          if (motion) return motion;
        }
        if (ref && !clip) throw new Error('土台の動きが見つかりませんでした。別の土台を選んでください。');
        return sampleMotion({ ...sampleOptions, clip });
      },
      onCreated(name) {
        todoProgress[task.id] = { name, done: false };
        saveTodoProgress();
        closeTodo();
      },
    });
  }
  function renderTodoSend(task, answer, row, actions) {
    const open = todoMemoTask === task.id;
    const busy = todoSender.busy();
    const { at, changed } = todoSender.receipt(answer);
    const canSend = !busy && (!at || changed);
    const formId = `motion-todo-compose-${task.id}`;
    const openButton = element('button', 'Claude へ送る');
    Object.assign(openButton, { id: `motion-todo-send-${task.id}`, type: 'button', disabled: !canSend });
    openButton.setAttribute('aria-expanded', String(open));
    openButton.setAttribute('aria-controls', formId);
    openButton.addEventListener('click', () => {
      todoMemoTask = open ? null : task.id;
      renderTodo();
      document.getElementById(open ? openButton.id : `${formId}-memo`)?.focus({ preventScroll: true });
    });
    actions.append(openButton);
    if (at) {
      const time = new Date(at).toLocaleTimeString('ja-JP');
      row.append(element('p', `送りました（${time}）`));
      if (changed) row.append(element('p', '送った後に直しています'));
    }
    const form = element('div', undefined, 'motion-todo-compose');
    Object.assign(form, { id: formId, hidden: !open });
    row.append(form);
    if (!open) return;

    const memo = element('textarea');
    Object.assign(memo, { id: `${formId}-memo`, rows: 2, maxLength: MOTION_MEMO_LIMIT,
      value: todoSender.memo(answer), disabled: busy });
    const label = element('label', 'メモ（書かなくても送れます）');
    label.htmlFor = memo.id;
    memo.addEventListener('input', () => todoSender.rememberMemo(answer, memo.value));
    const send = element('button', busy ? '送っています…' : '送る');
    Object.assign(send, { type: 'button', disabled: !canSend || !postRelay.paired() });
    send.addEventListener('click', () => guard(async () => {
      const sending = todoSender.send([answer]);
      todoSendError = null;
      renderTodo();
      const { sent, error } = await sending;
      if (error) todoSendError = { draft: answer.draft, message: error.message };
      if (sent.length && todoMemoTask === task.id) todoMemoTask = null;
      renderTodo();
    }));
    form.append(label, memo, send);
    if (!postRelay.paired()) form.append(element('p', MOTION_PAIR_HELP));
    if (todoSendError?.draft === answer.draft) {
      const error = element('p', `送れませんでした。 ${todoSendError.message}`);
      error.setAttribute('role', 'alert');
      form.append(error);
    }
  }
  function renderTodo() {
    const progress = reconcileMotionTodo(state.custom, todoProgress);
    if (JSON.stringify(progress) !== JSON.stringify(todoProgress)) {
      todoProgress = progress;
      saveTodoProgress();
    }
    const list = $('#motion-todo-list');
    const answers = motionTodoAnswers(state, todoProgress);
    list.replaceChildren();
    const statusLabels = { pending: 'まだ', working: '作っている', done: 'できた' };
    let group, rows, done = 0;
    for (const task of MOTION_TODO) {
      if (group !== task.group) {
        group = task.group;
        rows = element('ul');
        list.append(element('h3', group), rows);
      }
      const { name, status: taskStatus } = motionTodoStatus(task, state.custom, todoProgress);
      const row = element('li'), title = element('p'), actions = element('div', undefined, 'motion-todo-actions');
      title.append(element('strong', task.label), ' ', element('span', name, 'motion-todo-name'));
      const existing = taskStatus !== 'pending';
      const start = element('button', existing ? '続きを作る' : '作り始める');
      start.type = 'button';
      start.addEventListener('click', () => {
        if (!existing) { openTodoTask(task); return; }
        closeTodo();
        makeEditor.selectMotion(name);
        $('#make-motion')?.focus();
      });
      actions.append(start);
      if (existing) {
        if (taskStatus === 'done') done++;
        const mark = element('button', 'できた');
        mark.id = `motion-todo-done-${task.id}`; mark.type = 'button'; mark.disabled = todoSender.busy();
        mark.setAttribute('aria-label', `${task.label}ができた`);
        mark.setAttribute('aria-pressed', String(taskStatus === 'done'));
        mark.addEventListener('click', () => {
          todoProgress[task.id] = { name, done: taskStatus !== 'done' };
          saveTodoProgress();
          renderTodo();
          document.getElementById(mark.id)?.focus({ preventScroll: true });
        });
        actions.append(mark);
      }
      row.append(title, element('p', task.hint), element('p', statusLabels[taskStatus]), actions);
      if (existing) renderTodoSend(task, answers.get(task.id).answer, row, actions);
      rows.append(row);
    }
    todoBatchButton.disabled = todoSender.busy() || !todoSender.pending(answers).length;
    $('#motion-todo-summary').textContent = `作る動きの一覧（${MOTION_TODO.length} 個中 ${done} 個できた）`;
  }
  function updateExportCount() {
    $('#export-count').textContent = `入る動き: ${exportNames(state, allNames).length} 個`;
  }
  // デッサン人形の見本の動き(パソコン版と同じ)を、まだ足していないものだけ足す。消した見本は戻さない。
  const SAMPLES_ADDED_KEY = 'moju.mobile.samplesAdded';
  const SAMPLES_VERSION_KEY = 'moju.mobile.samplesVersion';
  function addSampleMotions(joints) {
    let added = [];
    try { added = parseAddedSamples(localStorage.getItem(SAMPLES_ADDED_KEY), []); } catch { /* 初めて。 */ }
    const existing = new Set(state.custom.map(motion => motion.name));
    // Claude が作り直した見本は、入っている古い見本と入れ替える(猛獣便で直した版を見られるように)。
    let versions = {};
    try {
      const saved = JSON.parse(localStorage.getItem(SAMPLES_VERSION_KEY));
      if (saved && typeof saved === 'object' && !Array.isArray(saved)) versions = saved;
    } catch { /* 初めて。 */ }
    const refreshed = refreshSamples(state.custom, buildMannequin75SampleMotions(joints).map(normalizeCustomMotion), versions);
    state.custom.splice(0, state.custom.length, ...refreshed.custom);
    try { localStorage.setItem(SAMPLES_VERSION_KEY, JSON.stringify(refreshed.versions)); } catch { /* 覚えられなくても動く。 */ }
    const samples = buildMannequin75SampleMotions(joints)
      .filter(motion => !existing.has(motion.name) && !added.includes(motion.name)).map(normalizeCustomMotion);
    if (!samples.length) {
      if (refreshed.replaced) { refreshCatalog(); renderMotions(); remember(false); }
      return;
    }
    state.custom.push(...samples);
    try { localStorage.setItem(SAMPLES_ADDED_KEY, JSON.stringify([...added, ...samples.map(motion => motion.name)])); }
    catch { /* 記憶できなくても、この画面では見本を使える。 */ }
    refreshCatalog();
    renderMotions();
    remember(false);
  }
  function remember(invalidate = true) {
    if (invalidate) $('#export-size').textContent = 'ファイルの大きさ: 設定変更後の作成時に表示します';
    updateExportCount();
    updateMotionCounts();
    try {
      localStorage.setItem(STORAGE_KEY, serializeState(state));
      savedCustom = JSON.stringify(state.custom);
    }
    catch { status('このブラウザには設定を記憶できません。「設定をファイルに保存」を使ってください。'); }
  }

  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#e2e7e4');
  scene.add(new THREE.HemisphereLight(0xffffff, 0x707c70, 2.4));
  const light = new THREE.DirectionalLight(0xffffff, 2.5);
  light.position.set(3, 5, 4);
  scene.add(light);
  scene.add(new THREE.GridHelper(10, 40, 0x81958c, 0xbdc9c0));
  const camera = new THREE.PerspectiveCamera(38, 1, 0.01, 100);
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.domElement.setAttribute('aria-label', '回して見られる素体');
  const viewerStage = $('#viewer-stage');
  viewerStage.append(renderer.domElement);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.minDistance = 0.3;
  controls.maxDistance = 15;
  controls.touches.ONE = THREE.TOUCH.ROTATE;
  controls.touches.TWO = THREE.TOUCH.DOLLY_PAN;
  viewerStage.addEventListener('pointerdown', () => { $('.gesture-hint').hidden = true; }, { once: true });
  let framedSize = '', framingBounds = null;
  function fitCamera(reset = false) {
    if (!context) return;
    const body = context.body, height = state.params.height;
    // 立ち姿の幅・奥行きと、腕を頭上へ伸ばしたときの高さを囲む。
    const bounds = framingBounds.clone();
    const joint = name => new THREE.Vector3(...body.joints.find(item => item.name === name).position);
    const shoulder = joint('LeftUpperArm'), elbow = joint('LeftLowerArm'), hand = joint('LeftHand');
    bounds.max.y = Math.max(height, shoulder.y + shoulder.distanceTo(elbow) + elbow.distanceTo(hand) + height * 0.06);
    bounds.min.y = Math.min(0, bounds.min.y);
    const center = bounds.getCenter(new THREE.Vector3());
    const direction = reset ? new THREE.Vector3(1, 0.06, 2).normalize()
      : camera.position.clone().sub(controls.target).normalize();
    if (direction.lengthSq() < 1e-8) direction.set(1, 0.06, 2).normalize();
    const right = new THREE.Vector3().crossVectors(camera.up, direction).normalize();
    const up = new THREE.Vector3().crossVectors(direction, right).normalize();
    const tangent = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) * 0.85;
    let distance = 0;
    for (const x of [bounds.min.x, bounds.max.x]) for (const y of [bounds.min.y, bounds.max.y]) {
      for (const z of [bounds.min.z, bounds.max.z]) {
        const offset = new THREE.Vector3(x, y, z).sub(center);
        distance = Math.max(distance, offset.dot(direction) + Math.max(
          Math.abs(offset.dot(up)) / tangent, Math.abs(offset.dot(right)) / (tangent * camera.aspect)));
      }
    }
    controls.target.copy(center);
    camera.position.copy(center).addScaledVector(direction, distance);
    controls.update();
  }
  function resize() {
    const width = Math.max(1, viewerStage.clientWidth);
    const height = Math.max(1, viewerStage.clientHeight);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    if (framedSize !== `${width}/${height}`) {
      framedSize = `${width}/${height}`;
      if (!makeEditor?.isFocused()) fitCamera();
    }
    renderer.render(scene, camera);
  }
  new ResizeObserver(resize).observe(viewerStage);
  window.addEventListener('resize', resize);
  window.addEventListener('orientationchange', resize);

  let context, mixer, activeClip, makeEditor;
  let playing = true, time = 0, selectionRequest = 0, editingMotion = null;
  let activeCompare = null;
  // 見比べる間だけ右手に出す棒。別の動き・別の体・ほかのタブに替えたら消す(書き出しは別に作る体で行うので混ざらない)。
  const compareHold = createCompareHold({ getBody: () => context?.body });
  function syncHold() {
    const set = activeCompare && COMPARE_SETS.find(item => item.id === activeCompare.id);
    if (set?.hold && $('main').dataset.tab === 'post' && canCompare()) compareHold.show(set);
    else compareHold.clear();
  }
  let bodyRequest = 0, loadingBody = false, importedScene, importedRig, rigHeight;
  let quaterniusPromise = null, quaterniusRetargeter = null, quaterniusDetails, quaterniusContent;
  let quaterniusRowsShown = false;
  const rowButtons = new Map();
  const rowChecks = new Map();
  const motionSections = [];
  const searchOpenStates = new Map();
  let controlId = 0;

  // 同じ標準素材を再取得せず、体型や調整を変えるたびに既存ローダーで付け替える。
  let standardData = null;
  async function fetchStandard(url) {
    if (!standardData) {
      standardData = fetch(url).then(response => {
        if (!response.ok) throw new Error(`標準の動きを取得できませんでした (${response.status})`);
        return response.arrayBuffer();
      }).catch(error => { standardData = null; throw error; });
    }
    const data = await standardData;
    return { ok: true, arrayBuffer: async () => data.slice(0) };
  }

  function makeContext(body, snapshot) {
    const params = normalizeParams(snapshot.params, snapshot.preset);
    const options = retargetOptions(snapshot.tuning);
    return { body, bodyId: snapshot.body, params, options, custom: structuredClone(snapshot.custom),
      standard: null, scripts: null, volumes: null, clips: new Map() };
  }
  async function buildBody({ body, preset, params, colors, importedHeight }) {
    if (!body) return buildMannequinBody(normalizeParams(params, preset), { colors });
    const url = new URL('../assets/bodies/imported/mannequin75.glb', import.meta.url);
    importedScene ??= new GLTFLoader().loadAsync(url.href).then(gltf => gltf.scene)
      .catch(error => { importedScene = null; throw error; });
    const source = await importedScene;
    if (rigHeight !== importedHeight) {
      importedRig = importRiggedBody(source, { height: importedHeight, id: MOBILE_IMPORTED_BODY.id });
      rigHeight = importedHeight;
    }
    return { ...importedRig.build(), rig: importedRig };
  }
  function disposeBody(body) {
    const materials = new Set();
    body.group.traverse(object => {
      object.geometry?.dispose();
      if (Array.isArray(object.material)) object.material.forEach(material => materials.add(material));
      else if (object.material) materials.add(object.material);
    });
    materials.forEach(material => material.dispose());
    body.skeleton.dispose();
  }
  async function ensureQuaternius() {
    if (quaterniusRetargeter) return;
    if (quaterniusPromise) return quaterniusPromise;
    $('#quaternius-status').textContent = '重い動きの素材を読み込み中です…';
    $('#quaternius-retry').hidden = true;
    quaterniusPromise = (async () => {
      try {
        const sources = await loadQuaterniusSources({ fetch: globalThis.fetch });
        quaterniusRetargeter = createQuaterniusRetargeter(sources);
        if (!quaterniusRowsShown) {
          const group = catalog.at(-1);
          for (const child of group.groups) renderMotionGroup(child, quaterniusContent, false);
          quaterniusRowsShown = true;
          updateMotionCounts();
          filterMotions();
        }
        $('#quaternius-status').textContent = '読み込みました。動きの名前を押すと再生します。';
      } catch (cause) {
        quaterniusPromise = null;
        $('#quaternius-status').textContent = '素材を読み込めませんでした。通信を確認して、もう一度お試しください。';
        $('#quaternius-retry').hidden = false;
        throw new Error('Quaternius の読み込みに失敗しました', { cause });
      }
    })();
    return quaterniusPromise;
  }
  async function getClip(target, name) {
    if (target.clips.has(name)) return target.clips.get(name);
    const pending = (async () => {
      await pauseForPaint();
      let clip;
      if (name.startsWith('q')) {
        // 読込済みの設定から再生・書き出す場合も、先に見出しを開く。
        quaterniusDetails.open = true;
        await ensureQuaternius();
        clip = quaterniusRetargeter(name, target.body.joints, target.options);
      } else if (name.startsWith('u/')) {
        const motion = target.custom.find(item => `u/${item.name}` === name);
        if (motion) {
          // 同じ素体の立ち姿を元に、既存の関節調整・接地処理へ渡す。
          const rig = target.body.rig;
          const sourceBody = rig ? rig.build() : buildMannequinBody(target.params);
          try {
            const custom = rig?.prepareCustomMotion?.(motion) ?? motion;
            [clip] = retargetCustomClips([custom], sourceBody, target.body.joints, target.options);
          } finally { disposeBody(sourceBody); }
        }
      } else if (name.startsWith('s/')) {
        target.scripts ??= loadScriptedMotions(target.body.joints, target.options);
        clip = target.scripts.find(item => item.name === name);
      } else {
        target.standard ??= loadDefaultMotions(target.body.joints, { ...target.options, fetch: fetchStandard })
          .catch(error => { target.standard = null; throw error; });
        clip = (await target.standard).find(item => item.name === name);
      }
      if (!clip) throw new Error(`動き「${labels.get(name) ?? name}」を見つけられませんでした`);
      if (target.bodyId) return target.body.rig?.prepareClip?.(clip) ?? clip;
      target.volumes ??= mannequinVolumes(target.params, target.body.joints);
      return clearArms(clip, target.body.joints, target.volumes, target.options.clearance);
    })();
    target.clips.set(name, pending);
    try { return await pending; }
    catch (error) { target.clips.delete(name); throw error; }
  }

  function updatePlayButton() {
    $('#play').textContent = playing ? '止める' : '再生';
    $('#play').setAttribute('aria-pressed', String(playing));
  }
  function updateTime() {
    const duration = editingMotion?.duration ?? activeClip?.duration ?? 0;
    $('#timeline').max = String(duration || 1);
    $('#timeline').value = String(time);
    $('#time-value').textContent = `${time.toFixed(2)} / ${duration.toFixed(2)} 秒`;
  }
  function applyTime() {
    if (!mixer || !activeClip) return;
    mixer.setTime(time);
    updateHelpers(context.body);
    context.body.group.updateMatrixWorld(true);
  }
  function playClip(clip, label, seek) {
    const { group } = context.body;
    if (mixer) {
      mixer.stopAllAction();
      mixer.uncacheRoot(group);
    }
    mixer = new THREE.AnimationMixer(group);
    activeClip = clip;
    mixer.clipAction(clip).play();
    time = Math.min(seek, clip.duration);
    applyTime();
    updateTime();
    updatePlayButton();
    $('#play').disabled = false;
    $('#timeline').disabled = false;
    $('#current-motion').textContent = label;
    status('');
  }
  async function selectMotion(name, restart = true) {
    activeCompare = null;
    compareHold.clear();
    editingMotion = null;
    const request = ++selectionRequest;
    const target = context;
    state.selectedMotion = name;
    if (restart) playing = true;
    remember(false);
    renderOffsets();
    for (const [rowName, button] of rowButtons) button.setAttribute('aria-pressed', String(rowName === name));
    if (loadingBody || !target) return;
    clearError();
    $('#current-motion').textContent = `${labels.get(name)} を準備中…`;
    $('#play').disabled = true;
    $('#timeline').disabled = true;
    status('体型と調整に合わせて動きを準備しています…');
    let clip;
    try { clip = await getClip(target, name); }
    catch (error) {
      if (request !== selectionRequest || target !== context) return;
      window.__mobile.loadFailed = true;
      $('#current-motion').textContent = `「${labels.get(name)}」を読み込めませんでした`;
      status('動きの一覧から選び直すと、もう一度読み込みます。');
      throw error;
    }
    if (request !== selectionRequest || target !== context) return;
    playClip(clip, labels.get(name), restart ? 0 : time);
    window.__mobile.loadFailed = false;
    status('');
  }
  async function rebuildBody({ clearHistory = false } = {}) {
    const request = ++bodyRequest;
    ++selectionRequest;
    loadingBody = true;
    activeCompare = null;
    compareHold.clear();
    clearError();
    makeEditor.setActive(false);
    editingMotion = null;
    $('#play').disabled = true;
    $('#timeline').disabled = true;
    status(state.body ? 'デッサン人形を読み込んでいます…' : '');
    if ($('main').dataset.tab === 'post') renderPost();
    let nextBody;
    try { nextBody = await buildBody(state); }
    catch (error) {
      if (request !== bodyRequest) return;
      loadingBody = false;
      window.__mobile.loadFailed = true;
      status('');
      if ($('main').dataset.tab === 'post') renderPost();
      throw error;
    }
    if (request !== bodyRequest) { disposeBody(nextBody); return; }
    if (state.body === MOBILE_IMPORTED_BODY.id) addSampleMotions(nextBody.joints);
    loadingBody = false;
    const previous = context?.body;
    if (mixer) { mixer.stopAllAction(); mixer.uncacheRoot(previous.group); mixer = null; }
    activeClip = null;
    context = makeContext(nextBody, state);
    scene.add(nextBody.group);
    framingBounds = new THREE.Box3().setFromObject(nextBody.group);
    if (previous) { scene.remove(previous.group); disposeBody(previous); }
    resize();
    fitCamera(true);
    if (clearHistory) makeEditor.refresh({ clearHistory });
    if ($('main').dataset.tab === 'post') renderPost();
    if (canEditPose()) {
      makeEditor.setActive(true);
      window.__mobile.loadFailed = false;
    }
    else await selectMotion(state.selectedMotion);
    return request === bodyRequest;
  }
  async function rebuildMotion() {
    if (loadingBody || !context || context.bodyId !== state.body) return;
    context = makeContext(context.body, state);
    await selectMotion(state.selectedMotion, false);
  }

  function accordion(label, parent, open = false) {
    const details = element('details');
    details.open = open;
    details.append(element('summary', label));
    const content = element('div', undefined, 'detail-content');
    details.append(content);
    parent.append(details);
    return { details, content };
  }
  function slider(parent, info, getValue, setValue, initial, commit) {
    const box = element('div', undefined, 'setting');
    const id = `setting-${++controlId}`;
    const label = element('label', info.label);
    label.htmlFor = id;
    const output = element('output');
    output.htmlFor = id;
    const heading = element('div', undefined, 'setting-heading');
    const description = element('p', info.description);
    description.id = `${id}-description`;
    const input = element('input');
    Object.assign(input, { id, type: 'range', min: String(info.min), max: String(info.max), step: String(info.step) });
    input.setAttribute('aria-describedby', description.id);
    const refresh = () => { input.value = String(getValue()); output.value = String(getValue()); };
    input.addEventListener('input', () => { output.value = String(Number(input.value)); });
    input.addEventListener('change', () => {
      setValue(Number(input.value)); remember(); guard(commit);
    });
    const reset = element('button', '初期値に戻す');
    reset.type = 'button';
    reset.setAttribute('aria-label', `${info.label}を初期値に戻す`);
    reset.addEventListener('click', () => { setValue(initial()); refresh(); remember(); guard(commit); });
    heading.append(label, output, reset);
    box.append(heading, input, description);
    parent.append(box);
    refresh();
  }
  function renderBodySettings() {
    $('#preset').value = state.body ? IMPORTED_PRESET : state.preset;
    $('#mannequin-settings').hidden = $('#body-settings').hidden = Boolean(state.body);
    $('#imported-height-settings').hidden = !state.body;
    const importedSettings = $('#imported-height-settings');
    const bodySettings = $('#body-settings');
    importedSettings.replaceChildren();
    bodySettings.replaceChildren();
    if (state.body) {
      slider(importedSettings, IMPORTED_HEIGHT_INFO, () => state.importedHeight,
        value => { state.importedHeight = value; }, () => MOBILE_IMPORTED_BODY.height, rebuildBody);
      return;
    }
    const groups = new Map();
    for (const [key, info] of Object.entries(MANNEQUIN_INFO)) {
      if (!groups.has(info.group)) groups.set(info.group, accordion(info.group, bodySettings).content);
      slider(groups.get(info.group), info, () => state.params[key], value => { state.params[key] = value; },
        () => MANNEQUIN_PRESETS[state.preset][key], rebuildBody);
    }
  }
  function renderTuning() {
    $('#tuning-settings').replaceChildren();
    const defaults = defaultTuning();
    for (const [group, label, items] of [
      ['clearance', '腕を体から離す', CLEARANCE_SETTINGS],
      ['keepShape', '素体の形を保つ', KEEP_SHAPE_GROUPS.map(info => ({ ...info, min: 0, max: 1, step: 0.05 }))],
      ['ground', '床への接地', GROUND_SETTINGS],
    ]) {
      if (group === 'clearance' && state.body) continue;
      const { content } = accordion(label, $('#tuning-settings'));
      for (const info of items) slider(content, info, () => state.tuning[group][info.key],
        value => { state.tuning[group][info.key] = value; }, () => defaults[group][info.key], rebuildMotion);
    }
    renderOffsets();
  }
  function renderOffsets() {
    const select = $('#offset-joint');
    const poseJoints = context?.body.poseJoints;
    for (const [index, option] of [...select.options].entries()) {
      const joint = OFFSET_JOINTS[index];
      const visible = poseJoints?.find(item => item.name === joint.name);
      option.hidden = option.disabled = !!poseJoints && !visible;
      option.textContent = visible && ['Spine', 'Chest'].includes(joint.name) ? visible.label : joint.label;
    }
    if (select.selectedOptions[0]?.disabled) select.value = 'Spine';
    const joint = select.value;
    const name = state.selectedMotion;
    $('#offset-motion').textContent = `対象の動き: ${labels.get(name)}`;
    $('#offset-settings').replaceChildren();
    OFFSET_AXES.forEach((info, axis) => {
      const read = () => state.tuning.offsets[name]?.[joint]?.[axis] ?? 0;
      const write = value => {
        const angles = [...(state.tuning.offsets[name]?.[joint] ?? [0, 0, 0])];
        angles[axis] = value;
        state.tuning.offsets[name] = { ...state.tuning.offsets[name], [joint]: angles };
        state.tuning = normalizeTuning(state.tuning);
      };
      slider($('#offset-settings'), info, read, write, () => 0, rebuildMotion);
    });
  }
  function motionAccordion(group, parent, open = false) {
    const section = accordion(group.label, parent, open);
    const count = element('span', undefined, 'group-count');
    section.details.querySelector('summary').append(count);
    const rows = group.rows ?? group.groups.flatMap(child => child.rows);
    motionSections.push({ ...section, rows, count, lazy: Boolean(group.groups) });
    return section;
  }
  function updateMotionCounts() {
    const included = new Set(state.included);
    for (const { rows, count } of motionSections) {
      const selected = rows.filter(row => included.has(row.name)).length;
      count.textContent = `${selected} / ${rows.length}`;
      count.setAttribute('aria-label', `書き出しに入っている数 ${selected} / 全部の数 ${rows.length}`);
    }
  }
  function filterMotions() {
    const normalize = text => text.normalize('NFKC').toLocaleLowerCase('ja');
    const query = normalize($('#motion-search').value.trim());
    const matches = row => normalize(row.label).includes(query);
    for (const [name, button] of rowButtons) {
      button.parentElement.hidden = !matches({ label: labels.get(name) });
    }
    for (const { details, rows, lazy } of motionSections) {
      details.hidden = !rows.some(matches);
      if (query) {
        if (!searchOpenStates.has(details)) searchOpenStates.set(details, details.open);
        // 重い Quaternius は検索だけでは開かず、利用者が開いたときに読み込む。
        if (!lazy && !details.hidden) details.open = true;
      } else if (searchOpenStates.has(details)) {
        details.open = searchOpenStates.get(details);
        searchOpenStates.delete(details);
      }
    }
    $('#motion-empty').hidden = allRows.some(matches);
  }
  function renderMotionGroup(group, parent, open) {
    const { content } = motionAccordion(group, parent, open);
    for (const row of group.rows) {
      const wrapper = element('div', undefined, 'motion-row');
      const button = element('button', row.label);
      button.type = 'button';
      button.setAttribute('aria-pressed', String(!activeCompare && row.name === state.selectedMotion));
      button.addEventListener('click', () => guard(() => selectMotion(row.name)));
      rowButtons.set(row.name, button);
      const include = element('label', undefined, 'include-label');
      const check = element('input');
      check.type = 'checkbox';
      check.checked = state.included.includes(row.name);
      check.setAttribute('aria-label', `${row.label}を書き出しに入れる`);
      check.addEventListener('change', () => {
        state.included = check.checked ? [...new Set([...state.included, row.name])]
          : state.included.filter(name => name !== row.name);
        remember();
      });
      rowChecks.set(row.name, check);
      include.append(check);
      wrapper.append(button, include);
      content.append(wrapper);
    }
  }
  function renderMotions() {
    renderTodo();
    $('#motion-list').replaceChildren();
    rowButtons.clear(); rowChecks.clear(); motionSections.length = 0; searchOpenStates.clear();
    quaterniusRowsShown = false;
    for (const group of catalog.slice(0, -1)) renderMotionGroup(group, $('#motion-list'), true);
    const section = motionAccordion(catalog.at(-1), $('#motion-list'));
    quaterniusDetails = section.details;
    quaterniusContent = section.content;
    const note = element('p', '初めて開くと動きの素材を読み込みます。');
    note.id = 'quaternius-status';
    note.setAttribute('role', 'status');
    const retry = element('button', 'もう一度読み込む');
    retry.id = 'quaternius-retry'; retry.type = 'button'; retry.hidden = true;
    retry.addEventListener('click', () => guard(async () => {
      clearError(); await ensureQuaternius();
      if (state.selectedMotion.startsWith('q')) await selectMotion(state.selectedMotion);
    }));
    quaterniusContent.append(note, retry);
    if (quaterniusRetargeter) {
      for (const child of catalog.at(-1).groups) renderMotionGroup(child, quaterniusContent, false);
      quaterniusRowsShown = true;
      note.textContent = '読み込みました。動きの名前を押すと再生します。';
    }
    quaterniusDetails.addEventListener('toggle', () => {
      if (quaterniusDetails.open) guard(ensureQuaternius);
    });
    updateMotionCounts();
    filterMotions();
  }
  $('#motion-search').addEventListener('input', filterMotions);

  // 猛獣便: Claude が作った動きの下書きを並べる。押すと上で再生し、メモは Claude へ送れる(怪獣便の中継の moju の箱)。
  const DRAFT_MEMO_KEY = 'moju.mobile.draftMemos';
  let draftMemos = {};
  try {
    const saved = JSON.parse(localStorage.getItem(DRAFT_MEMO_KEY));
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) draftMemos = saved;
  } catch { /* 初めて。 */ }
  let postStatus = '';
  // 送ったメモを覚え、同じメモを二度送らない(書き直すとまた送れる)。
  const sentMemos = {};
  // 送れた下書きのカードは消す(送れたと分かるように)。「送った下書きも見る」でまた出せる。
  const sentDrafts = createSentDrafts();
  const compareFeedback = createCompareFeedback(postRelay, sentDrafts);
  const compareErrors = new Map();
  let showSentDrafts = false;
  let postScroll = false;
  function renderPostConnection(list, make) {
    const box = make('div', undefined, 'post-connection');
    if (postRelay.paired()) {
      box.append(make('p', 'パソコンの Claude と組んでいます。メモを書いて「Claude へ送る」を押すと届きます。'));
      const forget = make('button', '組みを外す');
      forget.type = 'button';
      forget.addEventListener('click', () => { postRelay.forget(); postStatus = '組みを外しました。'; renderPost(); });
      box.append(forget);
    } else {
      box.append(make('p', '送るには、パソコンの Claude に「組む番号を出して」と頼み、出た 8 文字をここに入れてください。'));
      const label = make('label', '組む番号(8 文字)');
      const input = make('input');
      input.id = 'post-pair-code';
      label.htmlFor = input.id;
      Object.assign(input, { type: 'text', maxLength: 12, autocomplete: 'off', autocapitalize: 'characters', inputMode: 'text' });
      const pair = make('button', '組む');
      pair.type = 'button';
      pair.addEventListener('click', () => guard(async () => {
        pair.disabled = true;
        try {
          await postRelay.pair(input.value);
          postStatus = '組めました。メモを Claude へ送れます。';
        } catch (error) { postStatus = error.message; }
        renderPost();
      }));
      box.append(label, input, pair);
    }
    if (postStatus) {
      const status = make('p', postStatus, 'post-status');
      status.setAttribute('role', 'status');
      // 送ってカードが消えたら、上の知らせが見える所まで戻す。
      if (postScroll) { postScroll = false; queueMicrotask(() => status.scrollIntoView?.({ block: 'nearest' })); }
      box.append(status);
    }
    list.append(box);
  }
  function canCompare() {
    return !loadingBody && state.body === MOBILE_IMPORTED_BODY.id && context?.bodyId === state.body;
  }
  function renderCompareCard(list, make, set) {
    const hidden = compareFeedback.hidden(set);
    if (hidden && !showSentDrafts) return;
    const card = make('article', undefined, 'post-card post-compare');
    card.dataset.draft = compareDraft(set);
    if (hidden) card.classList.add('is-sent');
    card.append(make('h3', `比べる · ${set.title}`), make('p', set.question));
    if (set.note) card.append(make('p', set.note));
    if (hidden) card.append(make('p', set.withdrawn ? '取り下げられました。' : '送りました。', 'post-sent-mark'));
    const ready = canCompare();
    if (!ready) card.append(make('p', loadingBody && state.body === MOBILE_IMPORTED_BODY.id
      ? 'デッサン人形を読み込んでいます。' : '「素体」でデッサン人形を選ぶと見比べられます。'));
    const viewing = activeCompare?.id === set.id ? activeCompare.key : null;
    const buttons = make('div', undefined, 'post-compare-buttons');
    const optionText = option => `${option.key} ${option.label}`;
    for (const option of set.options) {
      const play = make('button', optionText(option));
      play.id = `post-compare-${set.id}-${option.key}`;
      play.type = 'button';
      play.disabled = !ready;
      play.setAttribute('aria-pressed', String(option.key === viewing));
      play.addEventListener('click', () => guard(() => {
        if (!canCompare()) return;
        const clip = buildMannequin75CompareClip(context.body, set.id, option.key, state.importedHeight);
        ++selectionRequest;
        editingMotion = null;
        playing = true;
        clearError();
        for (const button of rowButtons.values()) button.setAttribute('aria-pressed', 'false');
        playClip(clip, `${set.title} · ${optionText(option)}`, activeCompare ? time : 0);
        activeCompare = { id: set.id, key: option.key };
        syncHold();
        renderPost();
        document.getElementById(play.id)?.focus({ preventScroll: true });
      }));
      buttons.append(play);
    }
    card.append(buttons);
    const preview = set.options.find(option => option.key === viewing);
    if (preview) card.append(make('p', preview.note));
    const choices = make('div', undefined, 'post-compare-buttons');
    const choose = make('button', 'これが近い');
    const none = make('button', 'どれも違う');
    choose.type = none.type = 'button';
    choices.append(choose, none);
    card.append(choices);
    const selected = make('p');
    selected.setAttribute('aria-live', 'polite');
    const memoLabel = make('label');
    const memo = make('textarea');
    memo.id = `post-compare-memo-${set.id}`;
    memoLabel.htmlFor = memo.id;
    memo.rows = 2;
    memo.maxLength = COMPARE_MEMO_LIMIT;
    memo.value = compareFeedback.read(set).memo;
    const send = make('button', 'Claude へ送る');
    send.type = 'button';
    const error = make('p', compareErrors.get(set.id) ?? '');
    error.setAttribute('role', 'status');
    function refreshChoice() {
      const { choice } = compareFeedback.read(set);
      const option = set.options.find(item => item.key === choice);
      const other = choice === COMPARE_NONE;
      selected.textContent = option ? `選んだもの：${optionText(option)}` : other ? '選んだもの：どれも違う' : 'まだ選んでいません。';
      choose.disabled = !ready || !viewing || hidden;
      none.disabled = !ready || hidden;
      choose.setAttribute('aria-pressed', String(!!viewing && choice === viewing));
      none.setAttribute('aria-pressed', String(other));
      memoLabel.textContent = other ? 'メモ（どこが違うか書いてください）' : 'メモ（書かなくても送れます）';
      memo.required = other;
      memo.disabled = hidden;
      send.disabled = !ready || !compareFeedback.canSend(set);
    }
    choose.addEventListener('click', () => { compareFeedback.update(set, { choice: viewing }); refreshChoice(); });
    none.addEventListener('click', () => { compareFeedback.update(set, { choice: COMPARE_NONE }); refreshChoice(); });
    memo.addEventListener('input', () => { compareFeedback.update(set, { memo: memo.value }); refreshChoice(); });
    send.addEventListener('click', () => guard(async () => {
      if (!canCompare() || !compareFeedback.canSend(set)) return;
      compareErrors.delete(set.id);
      const pending = compareFeedback.send(set);
      refreshChoice();
      try {
        if (await pending) {
          showSentDrafts = false;
          postScroll = true;
          postStatus = `「${set.title}」の答えを送りました。カードをしまいました。`;
        }
      } catch (failure) {
        compareErrors.set(set.id, `送れませんでした。${failure.message}`);
      }
      renderPost();
    }));
    refreshChoice();
    card.append(selected, memoLabel, memo, send, error);
    list.append(card);
  }
  function renderPost() {
    const list = $('#post-list');
    list.replaceChildren();
    const make = (tag, text, className) => {
      const element = document.createElement(tag);
      if (text !== undefined) element.textContent = text;
      if (className) element.className = className;
      return element;
    };
    renderPostConnection(list, make);
    // 先頭に置く組(pinned)を先に出す。並べ替えても元の一覧(COMPARE_SETS)は変えない。
    for (const set of [...COMPARE_SETS].sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned))) renderCompareCard(list, make, set);
    const drafts = Object.entries(SAMPLE_NOTES).sort(([, a], [, b]) => b.made.localeCompare(a.made));
    const sentCount = drafts.filter(([name, info]) => sentDrafts.hidden(name, info)).length +
      COMPARE_SETS.filter(compareFeedback.hidden).length;
    if (sentCount) {
      const toggle = make('button', showSentDrafts ? 'しまった下書きを隠す' : `しまった下書きも見る(${sentCount})`, 'post-sent-toggle');
      toggle.type = 'button';
      toggle.setAttribute('aria-pressed', String(showSentDrafts));
      toggle.addEventListener('click', () => { showSentDrafts = !showSentDrafts; renderPost(); });
      list.append(toggle);
    }
    if (!showSentDrafts && sentCount && sentCount === drafts.length + COMPARE_SETS.length) {
      list.append(make('p', '今の下書きは全部送りました。Claude が作り直したり新しく作ったりすると、ここに出ます。', 'post-empty'));
    }
    for (const [name, info] of drafts) {
      const wasSent = sentDrafts.hidden(name, info);
      if (wasSent && !showSentDrafts) continue;
      const motion = state.custom.find(item => item.name === name);
      const card = make('article', undefined, 'post-card');
      card.dataset.draft = name;
      if (wasSent) card.classList.add('is-sent');
      const heading = make('h3', motion?.label ?? info.label);
      heading.append(make('small', ` ${info.made}`));
      card.append(heading, make('p', info.note));
      if (wasSent) card.append(make('p', info.withdrawn ? `Claude が受け取り、取り下げました(${info.withdrawn})` : '送りました', 'post-sent-mark'));
      if (info.check.length) {
        card.append(make('p', '気になる所', 'post-check-title'));
        const checks = make('ul');
        for (const item of info.check) checks.append(make('li', item));
        card.append(checks);
      }
      const play = make('button', motion ? '再生する' : 'もう一度入れる');
      play.type = 'button';
      if (!activeCompare && motion && state.selectedMotion === `u/${name}`) play.setAttribute('aria-pressed', 'true');
      play.disabled = !motion && !(context?.bodyId === MOBILE_IMPORTED_BODY.id && context.body?.joints);
      play.addEventListener('click', () => guard(async () => {
        if (!motion) {
          const sample = buildMannequin75SampleMotions(context.body.joints).find(item => item.name === name);
          if (!sample) return;
          state.custom.push(normalizeCustomMotion(sample));
          refreshCatalog(); renderMotions(); remember(false);
          renderPost();
          return;
        }
        await selectMotion(`u/${name}`);
        renderPost();
      }));
      card.append(play);
      const memoLabel = make('label', 'メモ(どこが近い・どこを直したいか)');
      const memo = make('textarea');
      memo.id = `post-memo-${name}`;
      memoLabel.htmlFor = memo.id;
      memo.rows = 2;
      memo.value = typeof draftMemos[name] === 'string' ? draftMemos[name] : '';
      memo.addEventListener('input', () => {
        draftMemos[name] = memo.value;
        send.disabled = !postRelay.paired() || sentMemos[name] === memo.value;
        try { localStorage.setItem(DRAFT_MEMO_KEY, JSON.stringify(draftMemos)); } catch { /* 覚えられなくても書ける。 */ }
      });
      const send = make('button', 'Claude へ送る', 'post-send');
      send.type = 'button';
      send.disabled = !postRelay.paired() || sentMemos[name] === memo.value;
      send.addEventListener('click', () => guard(async () => {
        if (!memo.value.trim()) { postStatus = 'メモを書いてから送ってください。'; renderPost(); return; }
        send.disabled = true;
        try {
          await postRelay.send({ draft: name, label: motion?.label ?? info.label, memo: memo.value });
          sentMemos[name] = memo.value;
          sentDrafts.mark(name, info);
          postScroll = true;
          postStatus = `「${motion?.label ?? info.label}」へのメモを送りました。カードはしまいました(「しまった下書きも見る」で出せます)。`;
        } catch (error) { postStatus = error.message; }
        renderPost();
      }));
      card.append(memoLabel, memo, send);
      list.append(card);
    }
  }

  const tabNames = ['body', 'motion', 'post', 'make', 'tuning', 'export'];
  function canEditPose() {
    return $('main').dataset.tab === 'make' && !loadingBody && context?.bodyId === state.body;
  }
  function showTab(name) {
    $('main').dataset.tab = name;
    for (const tab of tabNames) {
      $(`#panel-${tab}`).hidden = tab !== name;
      $(`#tab-${tab}`).setAttribute('aria-selected', String(tab === name));
      $(`#tab-${tab}`).tabIndex = tab === name ? 0 : -1;
    }
    makeEditor?.setActive(canEditPose());
    syncHold();
    if (name !== 'make' && editingMotion) guard(() => selectMotion(state.selectedMotion, false));
    if (name === 'make') renderTodo();
    if (name === 'post') renderPost();
    $('#panels').scrollTop = 0;
  }
  tabNames.forEach((name, index) => {
    $(`#tab-${name}`).addEventListener('click', () => showTab(name));
    $(`#tab-${name}`).addEventListener('keydown', event => {
      const next = event.key === 'ArrowRight' ? (index + 1) % tabNames.length
        : event.key === 'ArrowLeft' ? (index + tabNames.length - 1) % tabNames.length
        : event.key === 'Home' ? 0 : event.key === 'End' ? tabNames.length - 1 : null;
      if (next === null) return;
      event.preventDefault(); showTab(tabNames[next]); $(`#tab-${tabNames[next]}`).focus();
    });
  });
  $('#preset').addEventListener('change', () => {
    const choice = $('#preset').value;
    state.body = choice === IMPORTED_PRESET ? MOBILE_IMPORTED_BODY.id : null;
    if (!state.body && state.preset !== choice) {
      state.preset = choice;
      state.params = normalizeParams({}, state.preset);
    }
    renderBodySettings(); renderTuning(); remember(); guard(rebuildBody);
  });
  $('#reset-body').addEventListener('click', () => {
    state.params = normalizeParams({}, state.preset);
    renderBodySettings(); remember(); guard(rebuildBody);
  });
  $('#offset-joint').append(...OFFSET_JOINTS.map(joint => {
    const option = element('option', joint.label); option.value = joint.name; return option;
  }));
  $('#offset-joint').addEventListener('change', renderOffsets);
  $('#play').addEventListener('click', () => {
    if (!activeClip && state.custom.some(motion => `u/${motion.name}` === state.selectedMotion)) {
      guard(() => selectMotion(state.selectedMotion));
    } else { playing = !playing; updatePlayButton(); }
  });
  $('#timeline').addEventListener('input', () => {
    if (editingMotion) { makeEditor.seek(Number($('#timeline').value)); return; }
    time = Math.min(activeClip?.duration ?? 0, Number($('#timeline').value));
    applyTime(); updateTime();
  });
  function updateSpeed() {
    $('#speed-value').textContent = `${state.speed} 倍`;
    $('#speed').setAttribute('aria-label', `速さ ${state.speed} 倍。押すと切り替え`);
  }
  $('#speed').addEventListener('click', () => {
    state.speed = SPEEDS[(SPEEDS.indexOf(state.speed) + 1) % SPEEDS.length];
    updateSpeed(); remember(false);
  });
  $('#export-name').addEventListener('input', () => {
    state.name = normalizeState({ name: $('#export-name').value }).name; remember();
  });

  function download(blob, filename) {
    const url = URL.createObjectURL(blob);
    const link = element('a');
    link.href = url; link.download = filename; link.hidden = true;
    document.body.append(link);
    try { link.click(); }
    finally { link.remove(); setTimeout(() => URL.revokeObjectURL(url), 60000); }
  }
  $('#save-settings').addEventListener('click', () => guard(() => {
    clearError();
    const text = serializeBodySettings(writeSettingsFile(state), state);
    download(new Blob([text], { type: 'application/json' }), `${state.name}.mojumannequin`);
    status('設定ファイルのダウンロードを開始しました。');
  }));
  $('#load-settings').addEventListener('click', () => $('#settings-file').click());
  $('#settings-file').addEventListener('change', () => guard(async () => {
    const file = $('#settings-file').files[0];
    if (!file) return;
    clearError();
    try {
      const text = await file.text();
      const settings = readSettingsFile(text);
      Object.assign(state, cleanState(applySettingsFile(state, settings, JSON.parse(text))));
      refreshCatalog(); renderMotions();
      renderBodySettings(); renderTuning();
      for (const [name, check] of rowChecks) check.checked = state.included.includes(name);
      refreshFields(); remember();
      if (await rebuildBody({ clearHistory: true })) status('設定ファイルを読み込みました。');
    } catch (cause) { throw new Error('設定を読み込めませんでした。Moju の .mojumannequin または .json を選んでください', { cause }); }
    finally { $('#settings-file').value = ''; }
  }));
  $('#export-glb').addEventListener('click', () => guard(async () => {
    clearError();
    const button = $('#export-glb');
    button.disabled = true; button.setAttribute('aria-busy', 'true');
    const snapshot = cleanState(state);
    const names = exportNames(snapshot, allNames);
    const fingerprint = serializeState(snapshot);
    let exportBody;
    try {
      status(snapshot.body ? 'デッサン人形を読み込んでいます…' : 'ゲーム用の素体を準備しています…');
      await pauseForPaint();
      exportBody = await buildBody(snapshot);
      const target = makeContext(exportBody, snapshot);
      const clips = [];
      for (const name of names) {
        status(`書き出しを準備中: ${clips.length + 1} / ${names.length} 個 (${labels.get(name)})`);
        clips.push(await getClip(target, name));
      }
      status('動きをまとめて .glb を作っています…');
      await pauseForPaint();
      const bytes = await exportGlb(exportBody, clips, { name: snapshot.name });
      const blob = new Blob([bytes], { type: 'model/gltf-binary' });
      download(blob, `${snapshot.name}.glb`);
      const size = new Intl.NumberFormat('ja-JP').format(blob.size);
      $('#export-size').textContent = `ファイルの大きさ: ${size} バイト (動き ${clips.length} 個)${fingerprint === serializeState(state) ? '' : '・書き出し開始時の設定'}`;
      status('ゲーム用 .glb のダウンロードを開始しました。');
    } catch (cause) { throw new Error('ゲーム用の書き出しに失敗しました', { cause }); }
    finally {
      if (exportBody) disposeBody(exportBody);
      button.disabled = false; button.setAttribute('aria-busy', 'false');
    }
  }));

  function refreshFields() {
    updateSpeed();
    $('#export-name').value = state.name;
    updateExportCount();
  }
  makeEditor = createMobileMake({
    panel: $('#make-editor'), viewer: viewerStage, camera, controls,
    getState: () => state, getBody: () => context?.body,
    getRig: () => context?.body.rig ?? null,
    renderView: () => renderer.render(scene, camera),
    guard, preview: name => selectMotion(name),
    onChange(catalogChanged) {
      if (context) {
        context.custom = structuredClone(state.custom);
        context.clips.clear();
      }
      if (catalogChanged) { refreshCatalog(); renderMotions(); }
      else if (todoDetails.open && $('main').dataset.tab === 'make') renderTodo();
      renderOffsets(); remember();
    },
    onPose(sourceBody, motion, poseTime = 0) {
      if (!canEditPose()) return;
      ++selectionRequest;
      activeCompare = null;
      compareHold.clear();
      playing = false;
      if (mixer) { mixer.stopAllAction(); mixer.uncacheRoot(context.body.group); mixer = null; }
      activeClip = null; editingMotion = motion; time = poseTime;
      $('#timeline').disabled = !motion;
      $('#play').disabled = !motion;
      if (sourceBody && context) {
        for (const [name, bone] of Object.entries(sourceBody.bones)) {
          context.body.bones[name].position.copy(bone.position);
          context.body.bones[name].quaternion.copy(bone.quaternion);
        }
        for (const [name, bone] of Object.entries(sourceBody.extraBones ?? {})) {
          context.body.extraBones[name].quaternion.copy(bone.quaternion);
        }
        updateHelpers(context.body); context.body.group.updateMatrixWorld(true);
        const selectedName = `u/${motion.name}`;
        const changed = state.selectedMotion !== selectedName;
        state.selectedMotion = selectedName;
        $('#current-motion').textContent = `${motion.label}・コマを編集中`;
        for (const [name, button] of rowButtons) button.setAttribute('aria-pressed', String(name === state.selectedMotion));
        if (changed) { renderOffsets(); remember(false); }
      } else if (context) {
        setPose(context.body.bones, {}, context.body.helpers);
        applyFingerPose(context.body.extraBones, {}, context.body.extraJoints);
        const hips = context.body.joints.find(joint => joint.name === 'Hips').position;
        const root = context.body.joints.find(joint => joint.name === 'Root').position;
        context.body.bones.Hips.position.fromArray(hips).sub(new THREE.Vector3(...root));
        context.body.group.updateMatrixWorld(true);
        $('#current-motion').textContent = '立ち姿・新しく動きを作れます';
      }
      clearError(); status(''); updatePlayButton(); updateTime();
    },
  });
  window.__mobile.make = { select: makeEditor.select, state: makeEditor.state };
  window.__mobile.hasUnsavedMotion = () => makeEditor.hasUnsavedMotion() ||
    savedCustom !== JSON.stringify(state.custom);
  makeEditor.refresh();
  renderBodySettings(); renderTuning(); renderMotions(); refreshFields();
  // 読めない場合も初期表示の「手元の開発版」を残し、編集を続ける。
  const loadedHash = runningVersion?.hash;
  if (typeof runningVersion?.builtAt === 'string' && Number.isFinite(Date.parse(runningVersion.builtAt)) &&
      typeof runningVersion.commit === 'string') {
    $('#site-version').textContent = `版: ${runningVersion.builtAt.slice(0, 10)} (${runningVersion.commit})`;
  }
  // 開いたまま新しい版が出たら、画面に戻ったときに知らせ、押すと取り直して読み込み直す。
  let lastUpdateCheck = Date.now();
  document.addEventListener('visibilitychange', () => {
    if (document.hidden || Date.now() - lastUpdateCheck < 60000) return;
    lastUpdateCheck = Date.now();
    guard(async () => {
      const version = await latestVersion({ fresh: true });
      if (!version || !loadedHash || version.hash === loadedHash) return;
      let banner = $('#update-banner');
      if (!banner) {
        banner = document.createElement('p');
        banner.id = 'update-banner';
        banner.setAttribute('role', 'status');
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = '読み込み直す';
        button.addEventListener('click', () => $('#update-button').click());
        banner.append('新しい版があります。', button);
        $('#panels').prepend(banner);
      }
      banner.hidden = false;
    });
  });
  if (state.selectedMotion.startsWith('q')) { showTab('motion'); quaterniusDetails.open = true; }
  resize();
  let previousFrame = null;
  renderer.setAnimationLoop(timestamp => {
    const delta = previousFrame === null ? 0 : Math.min((timestamp - previousFrame) / 1000, 0.1);
    previousFrame = timestamp;
    if (playing && activeClip && !$('#timeline').disabled) {
      time = (time + delta * state.speed) % Math.max(activeClip.duration, 0.001);
      applyTime(); updateTime();
    }
    controls.update();
    makeEditor.updateOverlay();
    renderer.render(scene, camera);
  });
  await rebuildBody();
}
