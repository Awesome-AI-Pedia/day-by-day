import {monthDays, localDate} from './calendar.mjs';
import {holidayFor} from './holidays.mjs';
import {noteLine} from './note-format.mjs';

const TEXT_COLORS = {
  red: '#b24332',
  orange: '#b2621d',
  green: '#2b6f47',
  blue: '#2a5f96',
  purple: '#6b4796',
  pink: '#a8446c',
  gray: '#66756b',
};

const BG_COLORS = {
  yellow: '#f9f0be',
  green: '#daf0d4',
  blue: '#d9ebfa',
  pink: '#f8dce6',
  purple: '#e8dff7',
  orange: '#fbe5cf',
  gray: '#e5ebe6',
};

function cssVar(style, name, fallback) {
  return style.getPropertyValue(name).trim() || fallback;
}

function readPalette(daysEl) {
  const pageEl = daysEl.closest('.page') || document.documentElement;
  const pageStyle = getComputedStyle(pageEl);
  const rootStyle = getComputedStyle(document.documentElement);
  const darkMode = document.body.dataset.effect === 'meteor' && !document.body.classList.contains('has-background');
  const firstDay = daysEl.querySelector('.day');
  const dayStyle = firstDay ? getComputedStyle(firstDay) : null;
  const headEl = firstDay?.querySelector('.day-head');
  const headStyle = headEl ? getComputedStyle(headEl) : null;
  const numEl = firstDay?.querySelector('.day-number:not(.current)') || firstDay?.querySelector('.day-number');
  const numStyle = numEl ? getComputedStyle(numEl) : null;

  return {
    darkMode,
    cell: cssVar(pageStyle, '--cell', 'rgb(251 254 249 / 82%)'),
    weekendCell: cssVar(pageStyle, '--weekend-cell', 'rgb(232 244 231 / 86%)'),
    adjacentCell: cssVar(pageStyle, '--adjacent-cell', 'rgb(226 235 225 / 85%)'),
    todayCell: cssVar(pageStyle, '--today-cell', 'rgb(239 249 223 / 90%)'),
    rule: cssVar(pageStyle, '--rule', cssVar(rootStyle, '--rule', 'rgb(52 87 63 / 19%)')),
    ink: cssVar(pageStyle, '--ink', cssVar(rootStyle, '--ink', '#203e34')),
    muted: cssVar(pageStyle, '--muted', cssVar(rootStyle, '--muted', '#50695d')),
    pine: cssVar(pageStyle, '--pine', cssVar(rootStyle, '--pine', '#28624b')),
    onPine: cssVar(pageStyle, '--on-pine', '#ffffff'),
    weekendInk: cssVar(pageStyle, '--weekend-ink', '#436a50'),
    adjacentInk: cssVar(pageStyle, '--adjacent-ink', '#596d5d'),
    error: cssVar(pageStyle, '--error', cssVar(rootStyle, '--error', '#99452e')),
    bodyFont: cssVar(rootStyle, '--body-font', '"PingFang SC", "Hiragino Sans GB", system-ui, sans-serif'),
    padX: dayStyle ? parseFloat(dayStyle.paddingLeft) || 10 : 10,
    padTop: dayStyle ? parseFloat(dayStyle.paddingTop) || 5 : 5,
    headH: headStyle ? parseFloat(headStyle.height) || 0 : 0,
    headGap: headStyle ? parseFloat(headStyle.columnGap) || parseFloat(headStyle.gap) || 0 : 0,
    numBoxW: numStyle ? parseFloat(numStyle.minWidth) || parseFloat(numStyle.width) || 0 : 0,
    numSize: numStyle ? parseFloat(numStyle.fontSize) || 0 : 0,
  };
}

function drawRoundedRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  if (ctx.roundRect) {
    ctx.roundRect(x, y, w, h, r);
  } else {
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r);
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
  }
  ctx.closePath();
}

/**
 * Renders a calendar month grid onto an offscreen 2D Canvas (Scheme A)
 * matching rili's live CSS variables, typography, holiday pills, and task preview lines.
 */
export function renderMonthTexture({
  ym,
  today,
  width,
  height,
  dpr,
  daysEl,
  getBody,
  hasConflict,
}) {
  const canvas = document.createElement('canvas');
  const safeW = Math.max(1, Math.round(width));
  const safeH = Math.max(1, Math.round(height));
  const scale = Math.min(2, Math.max(1, dpr || 1));
  canvas.width = Math.round(safeW * scale);
  canvas.height = Math.round(safeH * scale);

  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;
  ctx.scale(scale, scale);

  const palette = readPalette(daysEl);
  const dates = monthDays(ym);
  const weeks = Math.max(1, Math.round(dates.length / 7));
  const colW = safeW / 7;
  const rowH = safeH / weeks;
  const compact = safeW <= 630;
  const shortH = safeH <= 460;
  const numSize = palette.numSize || (compact ? 16 : (shortH ? 17 : 19));
  const numBoxW = palette.numBoxW || (compact ? 20 : (shortH ? 22 : 25));
  const circleR = numBoxW * 0.5;
  const headH = palette.headH || (shortH ? 23 : 26);
  const headGap = palette.headGap || (compact ? 1 : 5);
  const lineH = compact ? 18 : 20;
  const fontSize = compact ? 12 : 13;

  ctx.textBaseline = 'middle';

  for (let idx = 0; idx < dates.length; idx++) {
    const date = dates[idx];
    const col = idx % 7;
    const row = Math.floor(idx / 7);
    const x = col * colW;
    const y = row * rowH;

    const isAdjacent = !date || date.slice(0, 7) !== ym;
    const holiday = date ? holidayFor(date) : null;
    const weekday = date ? localDate(date).getDay() : -1;
    const isWeekend = date ? (weekday === 0 || weekday === 6) && holiday?.kind !== 'work' : false;
    const isToday = date === today;

    let bg = palette.cell;
    if (isToday) bg = palette.todayCell;
    else if (isAdjacent) bg = palette.adjacentCell;
    else if (isWeekend) bg = palette.weekendCell;

    ctx.fillStyle = bg;
    ctx.fillRect(x, y, colW + 0.5, rowH + 0.5);

    ctx.strokeStyle = palette.rule;
    ctx.lineWidth = 1;
    if (col < 6) {
      ctx.beginPath();
      ctx.moveTo(Math.round(x + colW) - 0.5, y);
      ctx.lineTo(Math.round(x + colW) - 0.5, y + rowH);
      ctx.stroke();
    }
    if (row < weeks - 1) {
      ctx.beginPath();
      ctx.moveTo(x, Math.round(y + rowH) - 0.5);
      ctx.lineTo(x + colW, Math.round(y + rowH) - 0.5);
      ctx.stroke();
    }

    if (!date) continue;

    const innerX = x + palette.padX;
    const innerW = Math.max(8, colW - palette.padX * 2);
    const headCenterY = y + palette.padTop + headH * 0.5;
    const dayNum = String(Number(date.slice(-2)));

    let cursorX = innerX;
    if (isToday) {
      const cx = innerX + circleR;
      ctx.fillStyle = palette.pine;
      ctx.beginPath();
      ctx.arc(cx, headCenterY, circleR, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = palette.onPine;
      ctx.font = `500 ${Math.max(14, numSize - 2)}px Georgia, "Times New Roman", serif`;
      ctx.textAlign = 'center';
      ctx.fillText(dayNum, cx, headCenterY + 0.5);
      ctx.textAlign = 'left';
      cursorX = innerX + numBoxW + headGap;
    } else {
      ctx.fillStyle = isAdjacent ? palette.adjacentInk : (isWeekend ? palette.weekendInk : palette.ink);
      ctx.font = `500 ${numSize}px Georgia, "Times New Roman", serif`;
      const numW = Math.max(numBoxW, ctx.measureText(dayNum).width);
      ctx.textAlign = 'center';
      ctx.fillText(dayNum, innerX + numW * 0.5, headCenterY + 0.5);
      ctx.textAlign = 'left';
      cursorX = innerX + numW + headGap;
    }

    if (holiday) {
      const label = holiday.kind === 'holiday' ? holiday.label : (holiday.kind === 'work' ? '班' : '休');
      const pillBg = holiday.kind === 'work'
        ? '#f4e9c7'
        : (holiday.kind === 'rest' ? '#dcebd5' : '#f7e6da');
      const pillFg = holiday.kind === 'work'
        ? '#725823'
        : (holiday.kind === 'rest' ? '#3e6746' : '#8c4434');
      ctx.font = `550 ${compact ? 9 : 10}px ${palette.bodyFont}`;
      const textW = ctx.measureText(label).width;
      const pillPadX = compact ? 3 : 5;
      const pillW = Math.min(innerX + innerW - cursorX, textW + pillPadX * 2);
      const pillH = 16;
      if (pillW > 10) {
        ctx.fillStyle = pillBg;
        drawRoundedRect(ctx, cursorX, headCenterY - pillH * 0.5, pillW, pillH, 4);
        ctx.fill();
        ctx.fillStyle = pillFg;
        ctx.save();
        ctx.beginPath();
        ctx.rect(cursorX + 1, headCenterY - pillH * 0.5, pillW - 2, pillH);
        ctx.clip();
        ctx.fillText(label, cursorX + pillPadX, headCenterY + 0.5);
        ctx.restore();
      }
    }

    if (hasConflict?.(date)) {
      ctx.font = `500 ${compact ? 9 : 10}px ${palette.bodyFont}`;
      ctx.fillStyle = palette.error;
      ctx.textAlign = 'right';
      ctx.fillText('冲突', innerX + innerW, headCenterY + 0.5);
      ctx.textAlign = 'left';
    }

    const body = getBody ? getBody(date) : '';
    if (!body) continue;

    const contentTop = y + palette.padTop + headH + 1;
    const contentH = Math.max(0, y + rowH - 6 - contentTop);
    if (contentH < lineH * 0.6) continue;

    const lines = body.replace(/\r\n?/g, '\n').split('\n');
    const maxVisible = Math.max(1, Math.floor(contentH / lineH));
    const hasOverflow = lines.length > maxVisible;
    const renderCount = hasOverflow ? Math.max(1, maxVisible - 1) : Math.min(lines.length, maxVisible);

    ctx.save();
    ctx.beginPath();
    ctx.rect(innerX, contentTop, innerW, contentH);
    ctx.clip();

    let ordinal = 0;
    for (let li = 0; li < renderCount; li++) {
      const raw = lines[li];
      const {runs, list, task} = noteLine(raw);
      const plain = runs.map(r => r.insert).join('');
      ordinal = list === 'ordered' ? ordinal + 1 : 0;
      const lineY = contentTop + li * lineH + lineH * 0.5;
      let tx = innerX;

      const isDone = Boolean(task && task[3] !== ' ');
      const showCheck = Boolean(task || plain.trim());
      if (showCheck) {
        const boxSize = 11.5;
        const bx = tx;
        const by = lineY - boxSize * 0.5;
        if (isDone) {
          ctx.fillStyle = palette.pine;
          drawRoundedRect(ctx, bx, by, boxSize, boxSize, 2.5);
          ctx.fill();
          ctx.strokeStyle = palette.onPine;
          ctx.lineWidth = 1.3;
          ctx.beginPath();
          ctx.moveTo(bx + 2.6, by + 5.8);
          ctx.lineTo(bx + 4.9, by + 8.1);
          ctx.lineTo(bx + 9.0, by + 3.4);
          ctx.stroke();
        } else {
          ctx.strokeStyle = palette.muted;
          ctx.lineWidth = 1;
          drawRoundedRect(ctx, bx + 0.5, by + 0.5, boxSize - 1, boxSize - 1, 2.5);
          ctx.stroke();
        }
        tx += boxSize + 5;
      }

      if (list) {
        const marker = ordinal ? `${ordinal}. ` : '• ';
        ctx.font = `400 ${fontSize}px ${palette.bodyFont}`;
        ctx.fillStyle = isDone ? palette.muted : (isAdjacent ? palette.adjacentInk : palette.ink);
        ctx.fillText(marker, tx, lineY + 0.5);
        tx += ctx.measureText(marker).width;
      }

      for (const run of runs) {
        if (!run.insert) continue;
        const attrs = run.attributes || {};
        ctx.font = `${attrs.bold ? '600' : '400'} ${fontSize}px ${palette.bodyFont}`;
        const segW = ctx.measureText(run.insert).width;
        if (attrs.background && BG_COLORS[attrs.background]) {
          ctx.fillStyle = BG_COLORS[attrs.background];
          ctx.fillRect(tx, lineY - fontSize * 0.62, segW, fontSize * 1.24);
        }
        ctx.fillStyle = isDone
          ? palette.muted
          : (attrs.color && TEXT_COLORS[attrs.color])
            || (isAdjacent ? palette.adjacentInk : palette.ink);
        ctx.fillText(run.insert, tx, lineY + 0.5);
        if (isDone || attrs.strike) {
          ctx.strokeStyle = ctx.fillStyle;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(tx, lineY + 0.5);
          ctx.lineTo(tx + segW, lineY + 0.5);
          ctx.stroke();
        }
        tx += segW;
        if (tx >= innerX + innerW) break;
      }
    }

    if (hasOverflow) {
      ctx.font = `400 11px ${palette.bodyFont}`;
      ctx.fillStyle = palette.pine;
      ctx.fillText('展开全文', innerX, contentTop + contentH - 7);
    }
    ctx.restore();
  }

  return canvas;
}
