import { easeProgress, motionKeyGap, setSpanDuration } from './custom_motion.mjs';

export const SHELF_DRAG_TYPE = 'application/x-moju-shelf-pose';
export const FRAME_TIME = 1 / 30;
const EPSILON = 1e-9;
const DEFAULT_STRENGTH = 0.5;
const SPAN_EASES = [
  ['linear', '一定', '一定'],
  ['ease', 'ゆっくり始まりゆっくり止まる', 'ゆっくり始まり止まる'],
  ['in', 'だんだん速く', 'だんだん速く'],
  ['out', 'だんだん遅く', 'だんだん遅く'],
  ['anticipate', 'ためてから一気に', 'ためて一気に'],
  ['snap', '一気に動いてから止まる', '一気に動いて止まる'],
];
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const roundTime = time => Math.round(time * 1e9) / 1e9;
const labelTime = time => time.toFixed(2);

// ループの最後の帯は補間処理と同じく終端キーの速さを使う。
function spanEaseIndex(motion, index) {
  return motion.loop && index === motion.keys.length - 2 ? index + 1 : index;
}

export function keyAtTime(motion, time) {
  return motion.keys.findIndex(key => Math.abs(key.t - time) <= EPSILON);
}

export function isMiddleKey(motion, index) {
  return index > 0 && index < motion.keys.length - 1;
}

export function keyTimeBounds(motion, index) {
  if (!isMiddleKey(motion, index)) return [motion.keys[index].t, motion.keys[index].t];
  const gap = motionKeyGap(motion);
  return [roundTime(motion.keys[index - 1].t + gap), roundTime(motion.keys[index + 1].t - gap)];
}

export function boundedKeyTime(motion, index, time) {
  return clamp(roundTime(time), ...keyTimeBounds(motion, index));
}

export function poseKeyAt(motion, time, poseAtTime) {
  const t = roundTime(clamp(time, 0, motion.duration));
  const next = motion.keys.findIndex(key => key.t >= t);
  if (next === 0) return { motion, index: 0 };
  if (next < 0) return { motion, index: motion.keys.length - 1 };
  const left = t - motion.keys[next - 1].t;
  const right = motion.keys[next].t - t;
  if (Math.min(left, right) < motionKeyGap(motion) - EPSILON) {
    return { motion, index: left <= right ? next - 1 : next };
  }
  const keys = motion.keys.slice();
  keys.splice(next, 0, { ...poseAtTime(), t });
  return { motion: { ...motion, keys }, index: next };
}

function ticks(duration, width) {
  const ideal = duration * 68 / Math.max(width, 1);
  const power = 10 ** Math.floor(Math.log10(ideal));
  const step = [1, 2, 5, 10].find(value => value * power >= ideal) * power;
  const times = [];
  for (let i = 0; i * step < duration - EPSILON; i++) times.push(roundTime(i * step));
  if (times.length > 1 && duration - times.at(-1) < step * 0.65) times.pop();
  return [...times, duration];
}

export function createTimeline({
  getMotion, getTime, getSelection, isActive, guard, onSeek, onSelect,
  onMove, onAdd, onDelete, onPaste, onShelfDrop, onPlay, onPause, onEditSpan,
}) {
  const doc = document;
  const element = doc.createElement('section');
  const lifetime = new AbortController();
  function add(parent, tag, className, text) {
    const child = doc.createElement(tag);
    if (className) child.className = className;
    if (text !== undefined) child.textContent = text;
    parent.append(child);
    return child;
  }
  function button(parent, className, text, action, label) {
    const control = add(parent, 'button', className, text);
    control.type = 'button';
    if (label) control.setAttribute('aria-label', label);
    control.addEventListener('click', () => guard(action));
    return control;
  }
  element.className = 'make-section make-timeline';
  element.setAttribute('aria-label', 'タイムライン');
  const toolbar = add(element, 'div', 'make-timeline-toolbar');
  const play = button(toolbar, 'make-timeline-play', '再生', onPlay);
  const pause = button(toolbar, 'make-timeline-pause', '止める', onPause);
  play.title = pause.title = 'K';
  const clock = add(toolbar, 'output', 'make-timeline-clock');
  clock.setAttribute('aria-label', '再生位置');
  clock.setAttribute('aria-live', 'off');
  const zoomOut = button(toolbar, '', '−', () => changeZoom(1 / 1.5), 'タイムラインを縮小');
  const zoomIn = button(toolbar, '', '+', () => changeZoom(1.5), 'タイムラインを拡大');
  const scroller = add(element, 'div', 'make-timeline-scroll');
  const track = add(scroller, 'div', 'make-timeline-track');
  track.tabIndex = 0;
  track.setAttribute('aria-label', '再生位置とコマ');
  const axis = add(track, 'div', 'make-timeline-axis');
  const ruler = add(axis, 'div', 'make-timeline-ruler');
  const keys = add(axis, 'div', 'make-timeline-keys');
  const bands = add(axis, 'div', 'make-timeline-spans');
  const playhead = add(axis, 'div', 'make-timeline-playhead');
  playhead.setAttribute('aria-hidden', 'true');
  add(playhead, 'div', 'make-timeline-playhead-grip');
  const timeField = add(axis, 'label', 'make-timeline-time');
  const timeInput = add(timeField, 'input');
  Object.assign(timeInput, { id: 'make-key-time', type: 'number', step: 'any' });
  timeInput.setAttribute('aria-label', 'このコマの時刻（秒）');
  add(timeField, 'span', '', '秒');
  const menu = add(element, 'div', 'make-timeline-menu');
  menu.hidden = true;

  const spanEditor = add(element, 'section', 'make-timeline-span-editor');
  spanEditor.hidden = true;
  spanEditor.setAttribute('aria-label', '選んだ帯');
  const timing = add(spanEditor, 'div', 'make-timeline-span-timing');
  const durationLabel = add(timing, 'label', '', '帯の長さ（秒）');
  const durationInput = add(durationLabel, 'input');
  Object.assign(durationInput, { id: 'make-span-duration', type: 'number', min: '0.01', max: '10', step: '0.01' });
  const shiftLabel = add(timing, 'label', 'make-check');
  const shiftLater = add(shiftLabel, 'input');
  Object.assign(shiftLater, { type: 'checkbox', checked: true });
  add(shiftLabel, 'span', '', '後ろもずらす');
  const spanStatus = add(spanEditor, 'p', 'make-timeline-span-status');
  spanStatus.setAttribute('role', 'status');
  const choices = add(spanEditor, 'div', 'make-timeline-span-eases');
  choices.setAttribute('role', 'group');
  choices.setAttribute('aria-label', '帯の速さの付き方');
  const easeButtons = SPAN_EASES.map(([kind, name]) => {
    const control = button(choices, '', undefined, () => changeSpanEase(kind));
    control.dataset.ease = kind;
    const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 36 24');
    svg.setAttribute('aria-hidden', 'true');
    const curve = doc.createElementNS(svg.namespaceURI, 'polyline');
    curve.setAttribute('points', Array.from({ length: 21 }, (_, i) =>
      `${2 + 32 * i / 20},${22 - 20 * easeProgress(kind, DEFAULT_STRENGTH, i / 20)}`).join(' '));
    svg.append(curve);
    control.append(svg);
    add(control, 'span', '', name);
    return control;
  });
  const strengthLabel = add(spanEditor, 'label', '', '強さ');
  const strengthInput = add(strengthLabel, 'input');
  Object.assign(strengthInput, { id: 'make-span-strength', type: 'range', min: '0', max: '1', step: '0.01' });
  const resets = add(spanEditor, 'div', 'make-actions');
  const resetSpan = button(resets, '', '全体の設定に戻す', () => resetSpanEase(false));
  const resetAllSpans = button(resets, '', '全部の帯を全体の設定に戻す', () => resetSpanEase(true));
  add(spanEditor, 'p', '', 'おすすめ: 打つ・蹴る ＝ ためてから一気に・短く');

  let zoom = 1, rememberedScroll = 0, playing = false, pointer = null, copiedPose = null;
  let marks = [], times = [], tickWidth = 0, tickDuration = null, shownIndex = -1;
  let spans = [], selectedSpan = -1, shownSpan = -1, spanMotion = null;
  const spanLength = (motion, index) => roundTime(motion.keys[index + 1].t - motion.keys[index].t);
  scroller.addEventListener('scroll', () => { rememberedScroll = scroller.scrollLeft; });
  function percent(time) { return `${100 * time / getMotion().duration}%`; }
  function timeFromX(x) {
    const rect = axis.getBoundingClientRect();
    return clamp((x - rect.left) / Math.max(1, rect.width), 0, 1) * getMotion().duration;
  }
  function revealTime(time) {
    const viewport = scroller.getBoundingClientRect();
    const rect = axis.getBoundingClientRect();
    const x = rect.left + rect.width * time / getMotion().duration;
    if (x < viewport.left + 24) scroller.scrollLeft -= viewport.left + 24 - x;
    if (x > viewport.right - 24) scroller.scrollLeft += x - viewport.right + 24;
  }
  function renderRuler() {
    const motion = getMotion();
    if (!motion) return;
    const width = axis.clientWidth;
    if (tickWidth === width && tickDuration === motion.duration) return;
    tickWidth = width;
    tickDuration = motion.duration;
    ruler.replaceChildren();
    for (const time of ticks(motion.duration, width)) {
      add(ruler, 'span', '', `${Number(labelTime(time))} 秒`).style.left = percent(time);
    }
  }
  function changeZoom(factor, x) {
    const target = clamp(zoom * factor, 1, 32);
    if (target === zoom) return;
    const rect = axis.getBoundingClientRect();
    const anchor = x ?? clamp(rect.left + rect.width * getTime() / getMotion().duration,
      scroller.getBoundingClientRect().left, scroller.getBoundingClientRect().right);
    const fraction = (anchor - rect.left) / Math.max(rect.width, 1);
    zoom = target;
    track.style.width = `${zoom * 100}%`;
    const next = axis.getBoundingClientRect();
    scroller.scrollLeft += next.left + next.width * fraction - anchor;
    rememberedScroll = scroller.scrollLeft;
    zoomOut.disabled = zoom === 1;
    zoomIn.disabled = zoom === 32;
    renderRuler();
  }
  zoomOut.disabled = true;
  scroller.addEventListener('wheel', event => {
    if (!event.ctrlKey) return;
    event.preventDefault();
    guard(() => changeZoom(event.deltaY < 0 ? 1.25 : 1 / 1.25, event.clientX));
  }, { passive: false });

  function spanSettings(motion, index) {
    const key = motion.keys[spanEaseIndex(motion, index)];
    const overall = motion.ease === 'linear' ? 'linear' : 'ease';
    return { kind: key.ease ?? overall, strength: key.easeStrength ?? DEFAULT_STRENGTH };
  }
  function setSpanStatus(message = '', invalid = false) {
    spanStatus.textContent = message;
    if (invalid) durationInput.setAttribute('aria-invalid', 'true');
    else durationInput.removeAttribute('aria-invalid');
  }
  function updateSpans(motion, changed) {
    const structureChanged = spanMotion?.name !== motion.name || spans.length !== motion.keys.length - 1;
    if (spanMotion !== motion) setSpanStatus();
    if (structureChanged) {
      selectedSpan = -1;
      bands.replaceChildren();
      spans = motion.keys.slice(1).map((_, index) => {
        const control = button(bands, 'make-timeline-span', undefined, () => selectSpan(index));
        control.dataset.index = index;
        add(control, 'span', 'make-timeline-span-caption');
        return control;
      });
    }
    if (changed || spanMotion !== motion || shownSpan !== selectedSpan) {
      spans.forEach((control, index) => {
        const seconds = spanLength(motion, index);
        const { kind } = spanSettings(motion, index);
        const [, name, caption] = SPAN_EASES.find(([value]) => value === kind);
        control.style.left = percent(motion.keys[index].t);
        control.style.width = percent(seconds);
        control.firstChild.textContent = `${labelTime(seconds)}秒・${caption}`;
        control.setAttribute('aria-label', `帯 ${index + 1}、${labelTime(seconds)}秒、${name}`);
        control.setAttribute('aria-pressed', String(index === selectedSpan));
      });
      spanEditor.hidden = selectedSpan < 0;
      if (selectedSpan >= 0) {
        const { kind, strength } = spanSettings(motion, selectedSpan);
        durationInput.min = durationInput.step = String(motionKeyGap(motion));
        durationInput.value = spanLength(motion, selectedSpan);
        strengthInput.value = strength;
        strengthInput.disabled = kind === 'linear';
        easeButtons.forEach(control => control.setAttribute('aria-pressed', String(control.dataset.ease === kind)));
        resetSpan.disabled = motion.keys[spanEaseIndex(motion, selectedSpan)].ease === undefined;
        resetAllSpans.disabled = !motion.keys.some(key => key.ease !== undefined);
      }
      shownSpan = selectedSpan;
      spanMotion = motion;
    }
  }
  function selectSpan(index) {
    if (!isActive()) return;
    track.focus({ preventScroll: true });
    selectedSpan = index;
    setSpanStatus();
    update();
    durationInput.value = spanLength(getMotion(), index);
  }
  function resizeSpan(index, seconds, shift, fromInput = false) {
    const motion = getMotion();
    const { motion: next, error } = setSpanDuration(motion, index, seconds, { shiftLater: shift });
    setSpanStatus(error, fromInput && !!error);
    if (error) return;
    if (seconds !== spanLength(motion, index)) onEditSpan(next);
    durationInput.value = spanLength(getMotion(), index);
  }
  function changeSpanEase(kind, strength = spanSettings(getMotion(), selectedSpan).strength) {
    const motion = getMotion();
    const index = spanEaseIndex(motion, selectedSpan);
    const key = motion.keys[index];
    if (key.ease === kind && key.easeStrength === strength) return;
    setSpanStatus();
    const keys = motion.keys.slice();
    keys[index] = { ...key, ease: kind, easeStrength: strength };
    onEditSpan({ ...motion, keys });
  }
  function resetSpanEase(all) {
    const motion = getMotion();
    const index = spanEaseIndex(motion, selectedSpan);
    setSpanStatus();
    const keys = motion.keys.map((key, i) => {
      if ((!all && i !== index) || key.ease === undefined) return key;
      const { ease, easeStrength, ...rest } = key;
      return rest;
    });
    onEditSpan({ ...motion, keys });
  }
  durationInput.addEventListener('input', () => setSpanStatus());
  durationInput.addEventListener('change', () => guard(() => {
    if (selectedSpan >= 0) resizeSpan(selectedSpan, durationInput.valueAsNumber, shiftLater.checked, true);
  }));
  strengthInput.addEventListener('change', () => guard(() => {
    if (selectedSpan >= 0 && !strengthInput.disabled) {
      changeSpanEase(spanSettings(getMotion(), selectedSpan).kind, strengthInput.valueAsNumber);
    }
  }));

  function update({ reveal = false } = {}) {
    const motion = getMotion();
    if (!motion) return;
    const selected = getSelection();
    const time = getTime();
    const nextTimes = motion.keys.map(key => key.t);
    const changed = times.length !== nextTimes.length || times.some((t, i) => t !== nextTimes[i]);
    if (changed) {
      keys.replaceChildren();
      times = nextTimes;
      marks = times.map((t, index) => {
        const name = index === 0 ? '最初' : index === times.length - 1 ? '最後' : '中間';
        const mark = add(keys, 'button', 'make-timeline-key');
        mark.type = 'button';
        mark.dataset.index = index;
        mark.setAttribute('aria-label', `${name} ${labelTime(t)} 秒`);
        mark.title = `${name} ${labelTime(t)} 秒`;
        mark.addEventListener('click', event => {
          if (event.detail === 0) guard(() => select(index));
        });
        return mark;
      });
    }
    if (changed || shownIndex !== selected) {
      marks.forEach((mark, i) => {
        mark.setAttribute('aria-pressed', String(i === selected));
        mark.style.left = percent(times[i]);
      });
      timeField.hidden = selected < 0;
      playhead.classList.toggle('make-timeline-playhead-on-key', selected >= 0);
      if (selected >= 0) {
        const [min, max] = keyTimeBounds(motion, selected);
        timeField.style.left = `clamp(21px, ${percent(times[selected])}, calc(100% - 21px))`;
        Object.assign(timeInput, { min, max, value: times[selected], readOnly: !isMiddleKey(motion, selected) });
      }
      shownIndex = selected;
    }
    updateSpans(motion, changed);
    playhead.style.left = percent(time);
    clock.value = `${labelTime(time)} / ${labelTime(motion.duration)} 秒`;
    renderRuler();
    if (reveal) revealTime(time);
  }

  function select(index) {
    selectedSpan = -1;
    onSelect(index);
    marks[index]?.focus({ preventScroll: true });
  }
  function move(index, time) {
    if (isMiddleKey(getMotion(), index) && Number.isFinite(time)) onMove(index, time);
  }
  timeInput.addEventListener('change', () => guard(() => {
    const index = getSelection();
    if (index < 0) return;
    move(index, timeInput.valueAsNumber);
    timeInput.value = getMotion().keys[index].t;
  }));
  function hitKey(event) {
    const button = event.target.closest('.make-timeline-key');
    if (!button) return -1;
    const time = timeFromX(event.clientX);
    return times.reduce((nearest, t, index) =>
      Math.abs(t - time) < Math.abs(times[nearest] - time) ? index : nearest, Number(button.dataset.index));
  }
  function closeMenu() { menu.hidden = true; }
  function showMenu(index, time, x, y) {
    if (!isActive()) return;
    if (index >= 0) {
      selectedSpan = -1;
      onSelect(index);
    }
    menu.replaceChildren();
    const remove = button(menu, '', '消す', () => { closeMenu(); onDelete(index); track.focus({ preventScroll: true }); });
    remove.disabled = !isMiddleKey(getMotion(), index);
    button(menu, '', '写す', () => {
      closeMenu();
      const { pose, hips } = getMotion().keys[index];
      copiedPose = structuredClone({ pose, hips });
      track.focus({ preventScroll: true });
    }).disabled = index < 0;
    button(menu, '', 'ここに貼る', () => {
      closeMenu();
      onPaste(time, copiedPose);
      track.focus({ preventScroll: true });
    }).disabled = !copiedPose;
    if (index < 0) button(menu, '', 'コマを足す', () => {
      closeMenu();
      onAdd(time);
      track.focus({ preventScroll: true });
    });
    menu.hidden = false;
    menu.style.left = `${clamp(x, 4, Math.max(4, doc.documentElement.clientWidth - menu.offsetWidth - 4))}px`;
    menu.style.top = `${clamp(y, 4, Math.max(4, doc.documentElement.clientHeight - menu.offsetHeight - 4))}px`;
    menu.querySelector('button:not(:disabled)')?.focus({ preventScroll: true });
  }
  track.addEventListener('contextmenu', event => {
    if (event.target.closest('input')) return;
    event.preventDefault();
    const index = hitKey(event);
    if (pointer?.longPressed) return;
    clearTimeout(pointer?.timer);
    pointer = null;
    guard(() => showMenu(index, index < 0 ? timeFromX(event.clientX) : times[index], event.clientX, event.clientY));
  });
  function capture(event) {
    if (!track.hasPointerCapture(event.pointerId)) {
      try { track.setPointerCapture(event.pointerId); } catch { /* 合成イベントには有効なポインターがない。 */ }
    }
  }
  track.addEventListener('pointerdown', event => {
    if (!isActive() || pointer || event.button !== 0 ||
        event.target.closest('label, .make-timeline-span')) return;
    const index = hitKey(event);
    const scrub = index < 0 && !!event.target.closest('.make-timeline-ruler, .make-timeline-playhead');
    const resize = index > 0 && event.altKey;
    const operation = pointer = { id: event.pointerId, index, scrub, x: event.clientX, y: event.clientY,
      startTime: index < 0 ? null : times[index], resize,
      secondsPerPixel: resize ? getMotion().duration / Math.max(1, axis.getBoundingClientRect().width) : 0,
      moved: false, longPressed: false };
    if (scrub || index >= 0) capture(event);
    if (scrub) {
      guard(() => { track.focus({ preventScroll: true }); onSeek(timeFromX(event.clientX), false, false); });
    } else if (event.pointerType === 'touch') {
      pointer.timer = setTimeout(() => guard(() => {
        if (pointer !== operation || operation.moved) return;
        operation.longPressed = true;
        showMenu(index, index < 0 ? timeFromX(operation.x) : operation.startTime, operation.x, operation.y);
      }), 500);
    }
  });
  track.addEventListener('pointermove', event => {
    if (pointer?.id !== event.pointerId || pointer.longPressed) return;
    const operation = pointer;
    if (Math.hypot(event.clientX - operation.x, event.clientY - operation.y) >= 5) {
      operation.moved = true;
      clearTimeout(operation.timer);
    }
    if (operation.scrub) guard(() => onSeek(timeFromX(event.clientX), false, false));
    else if (operation.moved && operation.resize) {
      const time = operation.startTime + (event.clientX - operation.x) * operation.secondsPerPixel;
      marks[operation.index].style.left = percent(Math.max(time, times[operation.index - 1] + motionKeyGap(getMotion())));
    } else if (operation.moved && isMiddleKey(getMotion(), operation.index)) {
      const time = operation.startTime + timeFromX(event.clientX) - timeFromX(operation.x);
      marks[operation.index].style.left = percent(boundedKeyTime(getMotion(), operation.index, time));
    }
  });
  function finishPointer(event) {
    if (pointer?.id !== event.pointerId) return;
    const operation = pointer;
    pointer = null;
    clearTimeout(operation.timer);
    if (operation.longPressed) return;
    const { index, startTime, x, moved, scrub } = operation;
    if (index >= 0 && marks[index]) marks[index].style.left = percent(times[index]);
    if (event.type !== 'pointerup') {
      if (scrub) guard(() => onSeek(getTime()));
      return;
    }
    guard(() => {
      if (scrub || (index < 0 && !moved)) {
        track.focus({ preventScroll: true });
        onSeek(timeFromX(event.clientX));
      } else if (index >= 0) {
        if (moved && operation.resize) {
          const seconds = roundTime(startTime - times[index - 1] + (event.clientX - x) * operation.secondsPerPixel);
          selectSpan(index - 1);
          resizeSpan(index - 1, seconds, true);
        } else if (moved) move(index, startTime + timeFromX(event.clientX) - timeFromX(x));
        else select(index);
      }
    });
  }
  doc.addEventListener('pointerup', finishPointer, { signal: lifetime.signal });
  doc.addEventListener('pointercancel', finishPointer, { signal: lifetime.signal });
  doc.addEventListener('lostpointercapture', finishPointer, { signal: lifetime.signal });
  track.addEventListener('dragover', event => {
    if (!isActive() || !event.dataTransfer?.types.includes(SHELF_DRAG_TYPE)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  });
  track.addEventListener('drop', event => {
    const id = event.dataTransfer?.getData(SHELF_DRAG_TYPE);
    if (!isActive() || !id) return;
    event.preventDefault();
    event.stopPropagation();
    const index = hitKey(event);
    guard(() => onShelfDrop(id, index < 0 ? timeFromX(event.clientX) : times[index]));
  });

  const nativeKeys = 'input, select, textarea, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="tablist"], .make-timeline-span-editor';
  doc.addEventListener('keydown', event => {
    if (!isActive() || event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
        event.ctrlKey || event.altKey || event.metaKey ||
        event.target.closest?.(nativeKeys) || doc.activeElement?.closest(nativeKeys)) return;
    const key = event.key.toLowerCase();
    const index = getSelection();
    let action;
    if (key === 'k') action = () => { if (!event.repeat) (playing ? onPause : onPlay)(); };
    else if (key === 'arrowleft' || key === 'arrowright') {
      action = () => onSeek(getTime() + (key === 'arrowleft' ? -FRAME_TIME : FRAME_TIME), true);
    } else if (key === 'delete' && isMiddleKey(getMotion(), index)) {
      action = () => { onDelete(index); track.focus({ preventScroll: true }); };
    } else if (key === 'escape' && !menu.hidden) {
      action = () => { closeMenu(); track.focus({ preventScroll: true }); };
    }
    if (!action) return;
    event.preventDefault();
    guard(action);
  }, { signal: lifetime.signal });
  doc.addEventListener('pointerdown', event => {
    if (!menu.contains(event.target)) closeMenu();
  }, { signal: lifetime.signal });
  const resize = new ResizeObserver(renderRuler);
  resize.observe(axis);
  return {
    element, update,
    restoreScroll() { scroller.scrollLeft = rememberedScroll; },
    setPlaying(value) { playing = value; play.disabled = value; pause.disabled = !value; },
    resetPointer() {
      closeMenu();
      if (!pointer) return;
      clearTimeout(pointer.timer);
      if (marks[pointer.index]) marks[pointer.index].style.left = percent(times[pointer.index]);
      pointer = null;
    },
    dispose() {
      this.resetPointer();
      lifetime.abort();
      resize.disconnect();
    },
  };
}
