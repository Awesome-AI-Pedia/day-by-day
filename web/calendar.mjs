const two = number => String(number).padStart(2, '0');
export function dateKey(date) {
  return [String(date.getFullYear()).padStart(4, '0'), two(date.getMonth() + 1), two(date.getDate())].join('-');
}
export function localDate(key) {
  const [year, month, day = 1] = key.split('-').map(Number);
  const date = new Date(2000, 0, 1, 12);
  date.setFullYear(year, month - 1, day);
  return date;
}
export function stepDay(key, step) {
  const date = localDate(key);
  date.setDate(date.getDate() + step);
  return dateKey(date);
}
export function stepMonth(key, step) {
  const date = localDate(key.slice(0, 7));
  date.setMonth(date.getMonth() + step);
  return dateKey(date).slice(0, -3);
}
export function monthDays(month) {
  const first = localDate(month);
  const offset = (first.getDay() + 6) % 7;
  const last = new Date(first);
  last.setMonth(first.getMonth() + 1, 0);
  const length = Math.ceil((offset + last.getDate()) / 7) * 7;
  return Array.from({length}, (_, index) => {
    const date = stepDay(dateKey(first), index - offset);
    return date.length === 10 && !date.startsWith('0000') ? date : '';
  });
}
export function parseLine(line) {
  const match = /^- \[([ xX])\] ?/.exec(line);
  if (!match) return { checked: null, start: 0, text: line };
  return { checked: match[1] !== ' ', start: match[0].length, text: line.slice(match[0].length) };
}
export function toggleTask(body, index) {
  const lines = body.split('\n');
  const line = lines[index];
  if (line === undefined) return body;
  const {checked} = parseLine(line);
  if (checked === null) return body;
  lines[index] = line.slice(0, 3) + (checked ? ' ' : 'x') + line.slice(4);
  return lines.join('\n');
}

// Each draft keeps the baseline seen in its editor, even when a remote update
// arrives before IPC does. A failed date must not stop unrelated local saves.
export class LocalWrites {
  constructor(save, onSaved = () => {}, onChange = () => {}) {
    this.save = save;
    this.onSaved = onSaved;
    this.onChange = onChange;
    this.items = new Map();
    this.running = null;
  }
  draft(date) { return this.items.get(date)?.body; }
  get failed() { return [...this.items.values()].some(item => item.failed); }
  get size() { return this.items.size; }
  edit(date, before, body) {
    if (before === body) return;
    const item = this.items.get(date);
    if (item) {
      item.body = body;
      item.failed = false;
    } else {
      this.items.set(date, {before, body, failed: false});
    }
    this.start();
    this.onChange();
  }
  retry() {
    for (const item of this.items.values()) item.failed = false;
    this.start();
    this.onChange();
  }
  start() {
    if (this.running) return;
    this.running = Promise.resolve().then(async () => {
      for (;;) {
        const entry = [...this.items].find(([, item]) => !item.failed);
        if (!entry) break;
        const [date, item] = entry;
        const {before, body} = item;
        try {
          if (before !== body) await this.save(date, before, body);
        } catch {
          item.failed = true;
          this.onChange();
          continue;
        }
        item.before = body;
        if (item.body === body) this.items.delete(date);
        this.onSaved(date, body);
        this.onChange();
      }
      this.running = null;
    });
  }
  async settle() {
    while (this.running) await this.running;
    return this.items.size === 0;
  }
}
