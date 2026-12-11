import {localDate, stepDay} from './calendar.mjs';
import {hasHolidayYear, holidayFor} from './holidays.mjs';

const weekdays = ['一', '二', '三', '四', '五', '六', '日'];
const arrowSteps = {ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7};

function buildMonth(year, number, today) {
  const month = year + '-' + String(number).padStart(2, '0');
  const card = document.createElement('section');
  card.className = 'year-month';
  card.dataset.yearMonth = month;

  const title = document.createElement('h2');
  title.id = 'year-month-' + month;
  title.textContent = number + '月';
  card.setAttribute('aria-labelledby', title.id);
  const week = document.createElement('div');
  week.className = 'year-weekdays';
  week.setAttribute('aria-hidden', 'true');
  for (const name of weekdays) {
    const label = document.createElement('span');
    label.textContent = name;
    week.append(label);
  }

  const dates = document.createElement('div');
  dates.className = 'year-dates';
  const first = localDate(month);
  const offset = (first.getDay() + 6) % 7;
  const last = new Date(first);
  last.setMonth(last.getMonth() + 1, 0);
  for (let day = 1; day <= last.getDate(); day++) {
    const date = month + '-' + String(day).padStart(2, '0');
    const weekday = (offset + day - 1) % 7;
    const holiday = holidayFor(date);
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.yearDate = date;
    button.textContent = day;
    button.tabIndex = -1;
    if (day === 1) button.style.gridColumnStart = offset + 1;
    if (weekday >= 5 && holiday?.kind !== 'work') button.classList.add('weekend');
    if (holiday) button.dataset.kind = holiday.kind;
    if (date === today) button.setAttribute('aria-current', 'date');
    const label = year + '年' + number + '月' + day + '日，星期' + weekdays[weekday];
    button.title = holiday ? label + '，' + holiday.detail : label;
    button.setAttribute('aria-label', button.title);
    dates.append(button);
  }
  card.append(title, week, dates);
  return card;
}

export function mountYear(root, year, today, onDay) {
  const hadFocus = root.contains(document.activeElement);
  const previous = root.querySelector('[data-year-date][tabindex="0"]')?.dataset.yearDate;
  const sameYear = root.dataset.year === year;
  const scrollTop = sameYear ? root.scrollTop : 0;
  const months = document.createElement('div');
  months.className = 'year-months';
  for (let number = 1; number <= 12; number++) months.append(buildMonth(year, number, today));
  const active = sameYear && previous ? months.querySelector('[data-year-date="' + previous + '"]') : null;
  let tabStop = active || months.querySelector('[aria-current="date"]') || months.querySelector('button');
  tabStop.tabIndex = 0;
  months.addEventListener('focusin', event => {
    const next = event.target.closest('[data-year-date]');
    if (next && next !== tabStop) {
      tabStop.tabIndex = -1;
      next.tabIndex = 0;
      tabStop = next;
    }
  });
  months.addEventListener('keydown', event => {
    const date = event.target.dataset.yearDate;
    if (!date || event.isComposing || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
    if (!(event.key in arrowSteps)) return;
    event.preventDefault();
    const neighbor = stepDay(date, arrowSteps[event.key]);
    months.querySelector('[data-year-date="' + neighbor + '"]')?.focus();
  });
  months.addEventListener('click', event => {
    const day = event.target.closest('[data-year-date]');
    if (day) onDay(day.dataset.yearDate);
  });

  root.replaceChildren(months);
  if (hasHolidayYear(year)) {
    const key = document.createElement('div');
    key.className = 'year-legend';
    for (const [kind, name] of [['holiday', '法定节日'], ['rest', '假期休息'], ['work', '调休补班']]) {
      const item = document.createElement('span');
      item.dataset.kind = kind;
      item.textContent = name;
      key.append(item);
    }
    root.prepend(key);
  }
  root.dataset.year = year;
  root.scrollTop = scrollTop;
  if (hadFocus) tabStop.focus();
}
