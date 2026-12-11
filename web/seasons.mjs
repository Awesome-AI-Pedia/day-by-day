const seasons = ['winter', 'winter', 'spring', 'spring', 'spring', 'summer',
  'summer', 'summer', 'autumn', 'autumn', 'autumn', 'winter'];

let month;
let observer;
let loading;
const displayed = {day: '', night: ''};

function refreshScene() {
  const body = document.body;
  if (body.classList.contains('has-background')) {
    loading = null;
    return;
  }

  const season = seasons[Number(month) - 1];
  const mode = body.dataset.effect === 'meteor' ? 'night' : 'day';
  const file = mode === 'night' ? 'night-' + season : 'month-' + month;
  if (displayed[mode] === file) {
    loading = null;
    body.dataset.sceneMonth = month;
    body.dataset.season = season;
    return;
  }
  if (loading?.file === file) return;

  const photo = new Image();
  loading = {file, photo};
  photo.src = new URL('./assets/' + file + '.webp', import.meta.url).href;
  photo.decode().then(() => {
    if (loading?.photo !== photo) return;
    body.style.setProperty('--season-' + mode, 'url("' + photo.src + '")');
    displayed[mode] = file;
    // The requested month may have changed within the same night season.
    refreshScene();
  }).catch(() => {
    if (loading?.photo === photo) loading = null;
  });
}

export function setCalendarSeason(calendarMonth) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(calendarMonth)) return;
  if (!observer) {
    // Appearance owns the effect selector and custom image; both can also be restored on launch.
    observer = new MutationObserver(refreshScene);
    observer.observe(document.body, {attributes: true, attributeFilter: ['data-effect', 'class']});
  }
  month = calendarMonth.slice(5);
  refreshScene();
}
