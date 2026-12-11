const animationKey = 'rili.ambience.enabled';
const effectStyleKey = 'rili.effectStyle';
const maxImageSide = 2560;

async function backgroundRecord(mode, operation) {
  const db = await new Promise((resolve, reject) => {
    const open = indexedDB.open('rili-appearance', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('images');
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('images', mode);
      const request = operation(tx.objectStore('images'));
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

async function prepareImage(file) {
  if (file.size > 64 * 1024 * 1024) throw Error('请选择小于 64 MB 的背景图片。');
  const image = new Image();
  const source = URL.createObjectURL(file);
  const canvas = document.createElement('canvas');
  try {
    image.src = source;
    await image.decode();
    const scale = Math.min(1, maxImageSide / Math.max(image.naturalWidth, image.naturalHeight));
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext('2d', {alpha: false});
    context.fillStyle = '#eaf2e8';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    // Store a single still frame at display size, including for animated files.
    return await new Promise((resolve, reject) => {
      canvas.toBlob(blob => blob ? resolve(blob) : reject(Error()), 'image/jpeg', 0.86);
    });
  } catch {
    throw Error('无法读取这张图片，请试试 JPG、PNG 或 WebP。');
  } finally {
    URL.revokeObjectURL(source);
    canvas.width = canvas.height = 0;
  }
}

export function initAppearance({setEnabled, setEffectStyle}) {
  const toggle = document.getElementById('fireworks-toggle');
  const style = document.getElementById('effect-style');
  const turnStyle = document.getElementById('turn-style');
  const turnPaper = document.getElementById('turn-paper');
  const turnSound = document.getElementById('turn-sound');
  const picker = document.getElementById('background-image');
  const reset = document.getElementById('reset-background');
  const error = document.getElementById('background-error');
  const images = ['background-photo', 'background-preview'].map(id => document.getElementById(id));
  function showError(message) {
    error.textContent = message;
    error.hidden = !message;
  }

  let enabled = true;
  let selected = 'fireworks';
  try {
    enabled = localStorage.getItem(animationKey) !== 'off';
    const saved = localStorage.getItem(effectStyleKey);
    if ([...style.options].some(option => option.value === saved)) selected = saved;
    turnStyle.value = localStorage.getItem('rili.turn.style') === 'tear' ? 'tear' : 'curl';
    const savedPaper = localStorage.getItem('rili.turn.paper');
    if (turnPaper && [...turnPaper.options].some(option => option.value === savedPaper)) {
      turnPaper.value = savedPaper;
    }
    turnSound.checked = localStorage.getItem('rili.turn.sound') !== 'off';
  } catch { /* Use the defaults. */ }
  function applyStyle(value) {
    style.value = value;
    document.body.dataset.effect = value;
    setEffectStyle(value);
  }
  function savePreference(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch {
      showError('本次设置已生效，但未能保存到这台 Mac。');
    }
  }
  function syncTurnPaperControl() {
    if (turnPaper) turnPaper.disabled = turnStyle.value !== 'curl';
  }
  applyStyle(selected);
  syncTurnPaperControl();
  turnStyle.addEventListener('change', () => {
    syncTurnPaperControl();
    savePreference('rili.turn.style', turnStyle.value);
  });
  turnPaper?.addEventListener('change', () => savePreference('rili.turn.paper', turnPaper.value));
  turnSound.addEventListener('change', () => savePreference('rili.turn.sound', turnSound.checked ? 'on' : 'off'));
  toggle.checked = enabled;
  style.disabled = !enabled;
  setEnabled(enabled);
  toggle.addEventListener('change', () => {
    setEnabled(toggle.checked);
    style.disabled = !toggle.checked;
    savePreference(animationKey, toggle.checked ? 'on' : 'off');
  });
  style.addEventListener('change', () => {
    applyStyle(style.value);
    savePreference(effectStyleKey, style.value);
  });

  let activeURL = '';
  let revision = 0;
  function display(blob) {
    const previous = activeURL;
    activeURL = blob ? URL.createObjectURL(blob) : '';
    for (const image of images) {
      if (activeURL) image.src = activeURL;
      else image.removeAttribute('src');
      image.hidden = !activeURL;
    }
    document.body.classList.toggle('has-background', Boolean(activeURL));
    if (previous) URL.revokeObjectURL(previous);
  }

  reset.disabled = true;
  let pending = backgroundRecord('readonly', store => store.get('background'))
    .then(bytes => {
      display(bytes ? new Blob([bytes], {type: 'image/jpeg'}) : null);
      if (revision === 0) reset.disabled = !activeURL;
    }).catch(() => {
      if (revision === 0) showError('无法读取本机保存的背景图片。');
    });

  function changeBackground(file) {
    const request = ++revision;
    reset.disabled = false;
    showError('');
    // Serialize commits so a slow decode or disk write cannot undo a later reset.
    pending = pending.then(async () => {
      if (request !== revision) return;
      const blob = file ? await prepareImage(file) : null;
      if (request !== revision) return;
      try {
        // WKWebView can reject Blob records on the app's custom scheme.
        const bytes = blob ? await blob.arrayBuffer() : null;
        await backgroundRecord('readwrite', store => bytes ? store.put(bytes, 'background') : store.delete('background'));
      } catch {
        throw Error('无法保存背景设置，请检查本机可用空间后重试。');
      }
      display(blob);
    }).catch(cause => {
      if (request === revision) showError(cause.message);
    }).finally(() => {
      if (request === revision) reset.disabled = !activeURL;
    });
  }
  picker.addEventListener('change', () => {
    const file = picker.files[0];
    picker.value = '';
    if (file) changeBackground(file);
  });
  reset.addEventListener('click', () => changeBackground(null));
  return {settle: () => pending};
}
