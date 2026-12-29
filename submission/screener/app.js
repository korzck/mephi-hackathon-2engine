const byId = id => document.getElementById(id);
const symbolInput = byId('symbol');
const dayInput = byId('day');
const intervalInput = byId('interval');
const status = byId('status');
const values = byId('values');
const canvas = byId('chart');
const context = canvas.getContext('2d');
const modelInput = byId('model');
const strategyInput = byId('strategy');
const directionNames = { 1: 'рост', 0: 'нейтрально', '-1': 'падение' };
const directionTints = {
  1: ['#e9f4ef', '#d5eadf', '#c0ddd0'],
  '-1': ['#faedeb', '#f4dad6', '#ebc3be'],
  0: ['#f0f2f4'],
};
const directionStrength = ['','слабое', 'умеренное', 'сильное'];
const budgetInput = byId('budget');
const equityCanvas = byId('equity-chart');
const usd = new Intl.NumberFormat('ru', { style: 'currency', currency: 'USD' });
const percent = new Intl.NumberFormat('ru', { style: 'percent', maximumFractionDigits: 2 });
const signedPercent = new Intl.NumberFormat('ru', {
  style: 'percent', maximumFractionDigits: 2, signDisplay: 'exceptZero',
});
const signedUsd = new Intl.NumberFormat('ru', {
  style: 'currency', currency: 'USD', signDisplay: 'exceptZero',
});

const minute = 60_000;
const dayMs = 1440 * minute;
const format = new Intl.NumberFormat('ru', { maximumSignificantDigits: 8 });
const show = number => Number.isFinite(number) ? format.format(number) : '—';
const utc = time => new Date(time).toISOString().slice(0, 16).replace('T', ' ');
let catalog = new Map();
let source = [];
let bars = [];
let period = minute;
let bounds;
let view;
let geometry;
let drag;
let cursor;
let selectedSymbol;
let requestNumber = 0;
let wheelFrame;
let wheelDelta = 0;
let wheelAnchor = 0.5;
let signalRequest = 0;
let intervalPredictions = new Map();
let tradeEvents = [];
let trades = new Map();
let balances = new Map();
let tradeProfit = new Map();
let directionLabels = new Map();
let directionSegments = [];

function updateDirection(entries) {
  directionLabels = new Map(entries.map(row => [row[0], row]));
  directionSegments = [];
  for (const [time, state, strength] of entries) {
    const color = directionTints[state][Math.max(0, strength - 1)];
    const last = directionSegments.at(-1);
    if (last?.end === time && last.color === color) last.end += minute;
    else directionSegments.push({ start: time, end: time + minute, color });
  }
}

function directionFor(bar) {
  return directionLabels.get(bar.time + period - minute);
}

function groupTrades(events) {
  const groups = new Map();
  for (const event of events) {
    if (!groups.has(event.id)) groups.set(event.id, {});
    groups.get(event.id)[event.event] = event;
  }
  return groups;
}

function resultLabel(exit) {
  const change = tradeProfit.get(exit.id);
  const fraction = signedPercent.format(exit.result);
  return change === undefined ? fraction : `${fraction} · ${signedUsd.format(change)}`;
}

function eventLabel(event) {
  const operation = event.action === 'buy' ? 'Покупка' : 'Продажа';
  const position = event.side === 'long' ? 'лонг' : 'шорт';
  if (event.reason === 'liquidation') return 'Принудительное закрытие · исчерпание маржи';
  if (event.reason === 'stop_loss') return `Стоп-лосс · ${operation.toLowerCase()} (${position})`;
  return `${operation} · ${event.event === 'entry' ? 'вход' : 'выход'} (${position})`;
}

function drawEquity(initial, closed) {
  const { width, height } = equityCanvas.getBoundingClientRect();
  if (!width || !height) return;
  const ratio = window.devicePixelRatio || 1;
  equityCanvas.width = Math.round(width * ratio);
  equityCanvas.height = Math.round(height * ratio);
  const ctx = equityCanvas.getContext('2d');
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  const values = [initial, ...closed.map(event => balances.get(event.id))];
  const low = Math.min(...values);
  const spread = Math.max(...values) - low || initial * .02;
  const left = 10, right = width - 90, bottom = height - 23;
  const x = step => left + (right - left) * step / Math.max(1, closed.length);
  const y = amount => bottom - 6 - (amount - low) / spread * (bottom - 26);
  ctx.strokeStyle = '#dce1e5';
  ctx.beginPath();
  ctx.moveTo(left, y(initial));
  ctx.lineTo(right, y(initial));
  ctx.stroke();
  ctx.strokeStyle = '#286e60';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(left, y(initial));
  for (const [i, amount] of values.slice(1).entries()) {
    ctx.lineTo(x(i + 1), y(values[i]));
    ctx.lineTo(x(i + 1), y(amount));
  }
  ctx.stroke();
  ctx.font = '12px system-ui, sans-serif';
  ctx.fillStyle = '#343b42';
  ctx.fillText(usd.format(values.at(-1)), right + 6, y(values.at(-1)) + 4);
  ctx.fillText('Старт', left, height - 5);
  ctx.textAlign = 'right';
  if (closed.length) ctx.fillText(`После ${closed.length} сделок`, right, height - 5);
}

function renderBacktest(message) {
  const budget = Number(budgetInput.value);
  const closed = tradeEvents.filter(event => event.event === 'exit');
  const valid = Number.isFinite(budget) && budget > 0;
  let balance = valid ? budget : 0;
  balances = new Map();
  tradeProfit = new Map();
  for (const event of closed) {
    const before = balance;
    balance *= Math.max(0, 1 + event.result);
    if (valid) tradeProfit.set(event.id, balance - before);
    balances.set(event.id, balance);
  }
  byId('recent-trade').disabled = tradeEvents.length === 0;
  byId('backtest-status').textContent = message || (!valid ? 'Укажите положительный начальный баланс.'
    : !closed.length ? 'По этому тикеру в выбранной стратегии сделок нет.'
      : `${usd.format(budget)} → ${usd.format(balance)} · ${usd.format(balance - budget)} (${percent.format(balance / budget - 1)}) · ${closed.length} сделок`);
  if (valid && !message) drawEquity(budget, closed);
  else equityCanvas.getContext('2d').clearRect(0, 0, equityCanvas.width, equityCanvas.height);
  byId('trade-rows').replaceChildren(...tradeEvents.map(event => {
    const row = document.createElement('tr');
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = utc(event.time);
    button.addEventListener('click', () => focusTrade(event.time));
    row.insertCell().append(button);
    row.insertCell().textContent = eventLabel(event);
    row.insertCell().textContent = show(event.price);
    row.insertCell().textContent = event.confidence === null ? '—' : percent.format(event.confidence);
    row.insertCell().textContent = event.result === null ? '—' : resultLabel(event);
    row.insertCell().textContent = valid && balances.has(event.id) && event.event === 'exit'
      ? usd.format(balances.get(event.id)) : '—';
    return row;
  }));
}

async function loadSignals() {
  const id = ++signalRequest;
  const model = modelInput.value;
  const intervalMode = (model.startsWith('interval_') && !model.startsWith('interval_trade_'));
  const tradeMode = Boolean(model) && !intervalMode;
  byId('simulation-note').textContent = model.startsWith('interval_trade_')
    ? 'Без плеча · порог 55% · реинвестирование · без комиссии'
    : 'Поминутный тест · без комиссии · весь тестовый период';
  byId('prediction-status').hidden = !intervalMode;
  intervalPredictions = new Map();
  byId('backtest').hidden = !tradeMode;
  byId('chart-legend').hidden = !tradeMode;
  byId('strategy-field').hidden = !tradeMode;
  tradeEvents = [];
  trades = new Map();
  draw();
  if (intervalMode && selectedSymbol) {
    const feedback = byId('prediction-status');
    feedback.textContent = 'Загружаем прогнозы…';
    try {
      const rows = await getJSON('/api/interval-predictions?' + new URLSearchParams({ symbol: selectedSymbol }));
      if (id !== signalRequest) return;
      intervalPredictions = new Map(rows.map(row => [row[0], row]));
      const column = { interval_linear: 2, interval_logistic: 3, interval_catboost: 4 }[model];
      const correct = rows.filter(row => row[column] === row[1]).length;
      feedback.textContent = rows.length
        ? `Тест по тикеру: ${rows.length} минут · совпадение ${percent.format(correct / rows.length)} · верхняя полоса — разметка, нижняя — модель`
        : 'На этом тикере тестовые прогнозы отсутствуют.';
      draw();
    } catch (error) {
      if (id === signalRequest) feedback.textContent = error.message;
    }
    return;
  }
  if (!tradeMode || !selectedSymbol) return;
  renderBacktest('Загружаем сделки…');
  const query = new URLSearchParams({ symbol: selectedSymbol, model, strategy: strategyInput.value });
  try {
    const events = await getJSON('/api/signals?' + query);
    if (id !== signalRequest) return;
    tradeEvents = events;
    trades = groupTrades(events);
    renderBacktest();
    draw();
  } catch (error) {
    if (id === signalRequest) renderBacktest(error.message);
  }
}

async function focusTrade(time) {
  if (time === undefined) return;
  if (dayInput.value && !withinView(time, bounds)) {
    dayInput.value = '';
    await load();
  }
  if (!bounds) return;
  const span = Math.max(period * 16, 120 * minute);
  setView(time - span / 2, span);
  canvas.scrollIntoView({ block: 'center' });
}

function withinView(time, range) {
  return range && time >= range[0] && time < range[1];
}

async function getJSON(url) {
  const response = await fetch(url);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}

function selectSymbol() {
  const symbol = symbolInput.value.trim().toUpperCase();
  if (!catalog.has(symbol)) {
    status.textContent = 'Выберите тикер из списка.';
    return;
  }
  symbolInput.value = symbol;
  if (symbol === selectedSymbol) {
    if (!source.length) load();
    return;
  }
  selectedSymbol = symbol;
  const previous = dayInput.value;
  const available = catalog.get(symbol);
  dayInput.replaceChildren(new Option('Весь октябрь', ''),
    ...available.map(day => new Option(day, day)));
  dayInput.value = available.includes(previous) ? previous : '';
  load();
  loadSignals();
}

async function load() {
  const id = ++requestNumber;
  const query = new URLSearchParams({ symbol: selectedSymbol, day: dayInput.value, direction: '1' });
  source = [];
  updateDirection([]);
  regroup();
  status.textContent = 'Загружаем свечи…';
  try {
    const data = await getJSON('/api/bars?' + query);
    if (id !== requestNumber) return;
    source = data.bars;
    updateDirection(data.direction);
    regroup();
  } catch (error) {
    if (id === requestNumber) {
      status.textContent = error.message;
    }
  }
}

function regroup() {
  period = Number(intervalInput.value) * minute;
  bars = [];
  for (const [time, open, high, low, close, volume, rdv, barrier] of source) {
    const bin = Math.floor(time / period) * period;
    const previous = bars.at(-1);
    if (previous?.time !== bin) {
      bars.push({ time: bin, open, high, low, close, volume, rdv, barrier, count: 1 });
    } else {
      previous.high = Math.max(previous.high, high);
      previous.low = Math.min(previous.low, low);
      previous.close = close;
      previous.volume += volume;
      previous.rdv = rdv;
      previous.barrier = barrier;
      previous.count += 1;
    }
  }
  if (bars.length) {
    const date = dayInput.value ? Date.parse(dayInput.value) : Date.UTC(2026, 9, 1);
    const end = dayInput.value ? date + dayMs : Date.UTC(2026, 10, 1);
    bounds = [date, end];
    const missing = (end - date) / minute - source.length;
    status.textContent = `${selectedSymbol} · ${show(source.length)} минутных записей · ${show(missing)} минут без данных в выбранном периоде`;
  } else {
    bounds = undefined;
    if (source.length === 0) status.textContent = 'Нет данных.';
  }
  reset();
}

function reset() {
  if (wheelFrame !== undefined) cancelAnimationFrame(wheelFrame);
  wheelFrame = undefined;
  wheelDelta = 0;
  if (bounds) {
    const span = Math.min(bounds[1] - bounds[0], period * 220);
    const end = span === bounds[1] - bounds[0] ? bounds[1] : bars.at(-1).time + period;
    view = [end - span, end];
  } else {
    view = undefined;
  }
  cursor = undefined;
  drag = undefined;
  draw();
}

function setView(start, span) {
  if (!bounds) return;
  const full = bounds[1] - bounds[0];
  const width = Math.min(full, Math.max(Math.min(full, period * 8), span));
  const left = Math.max(bounds[0], Math.min(bounds[1] - width, start));
  view = [left, left + width];
  draw();
}

function zoom(factor, anchor = 0.5) {
  if (!view) return;
  const span = view[1] - view[0];
  const width = Math.min(bounds[1] - bounds[0], Math.max(period * 8, span * factor));
  setView(view[0] + (span - width) * anchor, width);
}

function line(x1, y1, x2, y2, color) {
  context.strokeStyle = color;
  context.beginPath();
  context.moveTo(x1, y1);
  context.lineTo(x2, y2);
  context.stroke();
}

function renderValues(bar, signal, trade) {
  const fields = bar ? [
    utc(bar.time) + ' UTC', 'O ' + show(bar.open), 'H ' + show(bar.high),
    'L ' + show(bar.low), 'C ' + show(bar.close), 'Vol ' + show(bar.volume),
    'RDV ' + show(bar.rdv), 'Barrier ' + show(bar.barrier),
  ] : [];
  if (bar && period > minute) fields.push(`Минут: ${bar.count}/${period / minute}`);
  if (bar) {
    const label = directionFor(bar);
    if (label) {
      const [, state, strength, change, fit, candidate] = label;
      const intensity = strength ? ` (${directionStrength[strength]} движение)` : '';
      fields.push(`Фон: ${directionNames[state]}${intensity}`,
        `Движение участка: ${signedPercent.format(change)}`);
      if (state !== candidate) fields.push('Ожидает подтверждения');
    } else {
      fields.push('Нет данных');
    }
  }
  if (bar && (modelInput.value.startsWith('interval_') && !modelInput.value.startsWith('interval_trade_'))) {
    const row = intervalPredictions.get(bar.time + period - minute);
    const column = { interval_linear: 2, interval_logistic: 3, interval_catboost: 4 }[modelInput.value];
    fields.push(row ? `Тест: ${directionNames[row[1]]} · модель: ${directionNames[row[column]]}` : 'Прогноза на этой свече нет');
  }
  if (!bar && cursor !== undefined && view) fields.push('В этой точке нет данных');
  if (signal) fields.push(`${utc(signal.time)} · ${eventLabel(signal)} · цена ${show(signal.price)}`);
  if (signal?.stop !== null && signal?.stop !== undefined) fields.push('Стоп ' + show(signal.stop));
  if (trade) {
    fields.push(`${trade.entry.side === 'long' ? 'Лонг' : 'Шорт'} · ${utc(trade.entry.time).slice(11)}–${utc(trade.exit.time).slice(11)} UTC · ${resultLabel(trade.exit)}`);
  }
  values.replaceChildren(...fields.map(text => {
    const element = document.createElement('span');
    element.textContent = text;
    return element;
  }));
}

function draw() {
  const { width, height } = canvas.getBoundingClientRect();
  const ratio = window.devicePixelRatio || 1;
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round(height * ratio);
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  context.font = '11px ui-monospace, monospace';
  const left = 12;
  const right = width - 94;
  const bottom = height - 31;
  geometry = { left, right };
  if (!view || right <= left) {
    renderValues();
    return;
  }

  const span = view[1] - view[0];
  const x = time => left + (time - view[0]) / span * (right - left);
  const shown = bars.filter(bar => bar.time + period > view[0] && bar.time < view[1]);
  const visibleEvents = tradeEvents.filter(event => withinView(event.time, view));
  const countsByTime = new Map();
  for (const event of visibleEvents) {
    countsByTime.set(event.time, (countsByTime.get(event.time) || 0) + 1);
  }
  const markerX = event => x(event.time) + (countsByTime.get(event.time) > 1
    ? (event.event === 'entry' ? 7 : -7) : 0);
  const visibleTrades = [...trades.values()].filter(({ entry, exit }) =>
    entry && exit && entry.time < view[1] && exit.time >= view[0]);
  const intervalMode = (modelInput.value.startsWith('interval_') && !modelInput.value.startsWith('interval_trade_'));
  const priceEnd = bottom * .60 - (intervalMode ? 42 : 0);
  const sections = [
    { label: 'Цена', top: 22, end: priceEnd, min: Math.min(...shown.map(bar => bar.low), ...visibleEvents.map(event => event.price)),
      max: Math.max(...shown.map(bar => bar.high), ...visibleEvents.map(event => event.price)) },
    { label: 'Объём', top: bottom * .60 + 24, end: bottom * .80, min: 0,
      max: Math.max(...shown.map(bar => bar.volume)) },
    { label: 'RDV', top: bottom * .80 + 24, end: bottom, min: Math.min(0, ...shown.map(bar => bar.rdv)),
      max: Math.max(0, ...shown.map(bar => bar.rdv)) },
  ];

  for (const segment of directionSegments) {
    if (segment.end <= view[0]) continue;
    if (segment.start >= view[1]) break;
    const start = Math.max(left, x(segment.start));
    const end = Math.min(right, x(segment.end));
    context.fillStyle = segment.color;
    context.fillRect(start, sections[0].top, end - start, priceEnd - sections[0].top);
  }

  if (intervalMode) {
    const column = { interval_linear: 2, interval_logistic: 3, interval_catboost: 4 }[modelInput.value];
    const colors = { 1: '#286e60', 0: '#7d858c', '-1': '#aa4b42' };
    for (const row of intervalPredictions.values()) {
      if (row[0] + minute <= view[0] || row[0] >= view[1]) continue;
      const start = Math.max(left, x(row[0]));
      const end = Math.min(right, x(row[0] + minute));
      for (const [level, value] of [row[1], row[column]].entries()) {
        context.fillStyle = colors[value];
        context.fillRect(start, priceEnd + 6 + level * 17, end - start, 12);
      }
    }
    context.fillStyle = '#343b42';
    context.fillText('Разметка', right + 6, priceEnd + 16);
    context.fillText('Модель', right + 6, priceEnd + 33);
  }

  for (const section of sections) {
    context.fillStyle = '#343b42';
    context.fillText(section.label, left, section.top - 7);
    if (section.label === 'Цена' && shown.length) {
      const margin = (section.max - section.min) * .06 || Math.abs(section.max) * .001 || 1;
      section.min -= margin;
      section.max += margin;
    }
    const scale = section.max - section.min || 1;
    section.y = value => section.end - (value - section.min) / scale * (section.end - section.top);
    for (let tick = 0; tick <= 2; tick++) {
      const value = section.min + (section.max - section.min) * tick / 2;
      const y = section.top + (section.end - section.top) * (1 - tick / 2);
      line(left, y, right, y, '#dce1e5');
      if (shown.length) context.fillText(show(value), right + 6, y + 3);
    }
  }

  if (shown.length) {
    const [price, volume, rdv] = sections;
    const body = Math.max(1, Math.min(16, (right - left) * period / span * .65));
    context.save();
    context.beginPath();
    context.rect(left, price.top, right - left, bottom - price.top);
    context.clip();
    for (const { entry, exit } of visibleTrades) {
      const start = Math.max(left, x(entry.time));
      const end = Math.min(right, x(exit.time));
      const tradeColor = exit.result >= 0 ? '#206352' : '#9c3d35';
      context.fillStyle = exit.result >= 0 ? '#286e6040' : '#aa4b4240';
      context.fillRect(start, price.top, Math.max(1, end - start), price.end - price.top);
      context.fillStyle = tradeColor;
      context.fillRect(start, price.end - 3, Math.max(1, end - start), 3);
      if (withinView(entry.time, view)) line(start, price.top, start, price.end, tradeColor);
      if (withinView(exit.time, view)) line(end, price.top, end, price.end, tradeColor);
    }
    for (const [index, bar] of shown.entries()) {
      const center = x(bar.time + period / 2);
      const color = bar.close >= bar.open ? '#286e60' : '#aa4b42';
      line(center, price.y(bar.high), center, price.y(bar.low), color);
      context.fillStyle = color;
      const open = price.y(bar.open);
      const close = price.y(bar.close);
      context.fillRect(center - body / 2, Math.min(open, close), body, Math.max(1, Math.abs(open - close)));
      context.globalAlpha = .65;
      context.fillRect(center - body / 2, volume.y(bar.volume), body, volume.end - volume.y(bar.volume));
      context.globalAlpha = 1;
      if (Number.isFinite(bar.rdv)) {
        const previous = shown[index - 1];
        if (previous?.time === bar.time - period && Number.isFinite(previous.rdv)) {
          line(center - (right - left) * period / span, rdv.y(previous.rdv), center, rdv.y(bar.rdv), '#675685');
        } else {
          context.fillStyle = '#675685';
          context.fillRect(center, rdv.y(bar.rdv), 2, 2);
        }
      }
    }
    for (const { entry, exit } of visibleTrades) {
      const start = Math.max(left, x(entry.time));
      const end = Math.min(right, x(exit.time));
      const color = exit.result >= 0 ? '#206352' : '#9c3d35';
      context.setLineDash([3, 3]);
      line(x(entry.time), price.y(entry.price), x(exit.time), price.y(exit.price), color);
      context.setLineDash([]);
      context.font = '600 11px system-ui, sans-serif';
      context.textAlign = 'center';
      const full = resultLabel(exit);
      const compact = signedPercent.format(exit.result);
      const label = context.measureText(full).width + 12 <= end - start ? full : compact;
      if (context.measureText(label).width + 8 <= end - start) {
        const center = (start + end) / 2;
        const labelWidth = context.measureText(label).width + 8;
        context.fillStyle = '#ffffffed';
        context.fillRect(center - labelWidth / 2, price.top + 4, labelWidth, 16);
        context.fillStyle = color;
        context.fillText(label, center, price.top + 16);
      }
    }
    for (const event of visibleEvents) {
      const px = markerX(event);
      const py = Math.max(price.top + 8, Math.min(price.end - 8, price.y(event.price)));
      const isStop = ['stop_loss', 'liquidation'].includes(event.reason);
      context.font = 'bold 16px system-ui, sans-serif';
      context.textAlign = 'center';
      context.lineWidth = 3;
      context.strokeStyle = '#fff';
      context.fillStyle = isStop ? '#644879' : event.action === 'buy' ? '#206352' : '#9c3d35';
      const marker = isStop ? '×' : event.event === 'exit' ? '■'
        : event.action === 'buy' ? '▲' : '▼';
      context.strokeText(marker, px, py + 5);
      context.fillText(marker, px, py + 5);
    }
    context.restore();
  }

  const ticks = Math.max(1, Math.floor((right - left) / 140));
  context.fillStyle = '#59636e';
  for (let tick = 0; tick <= ticks; tick++) {
    const time = Math.floor((view[0] + span * tick / ticks) / minute) * minute;
    const label = utc(time).slice(5);
    const position = left + (right - left) * tick / ticks;
    context.fillText(label, Math.min(position, width - context.measureText(label).width), height - 10);
  }

  let hovered;
  let hoveredTrade;
  if (cursor >= left && cursor < right) {
    const time = view[0] + (cursor - left) / (right - left) * span;
    hovered = shown.find(bar => bar.time <= time && time < bar.time + period);
    hoveredTrade = visibleTrades.find(({ entry, exit }) => entry.time <= time && time <= exit.time);
    line(cursor, sections[0].top, cursor, bottom, '#59636e');
  }
  const signal = cursor === undefined ? undefined : visibleEvents.reduce((nearest, event) => {
    const distance = Math.abs(markerX(event) - cursor);
    return distance <= 13 && (!nearest || distance < Math.abs(markerX(nearest) - cursor)) ? event : nearest;
  }, undefined);
  const eventTrade = signal ? trades.get(signal.id) : undefined;
  renderValues(hovered ?? (cursor === undefined ? shown.at(-1) : undefined), signal,
    eventTrade?.entry && eventTrade.exit ? eventTrade : hoveredTrade);
}

canvas.addEventListener('wheel', event => {
  if (!view) return;
  event.preventDefault();
  const { left, right } = geometry;
  if (right <= left) return;
  wheelAnchor = Math.max(0, Math.min(1, (event.offsetX - left) / (right - left)));

  // Trackpads usually report pixels, while mouse wheels can report lines or pages.
  const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 120 : 1;
  wheelDelta += event.deltaY * unit;
  if (wheelFrame !== undefined) return;
  wheelFrame = requestAnimationFrame(() => {
    const delta = Math.max(-100, Math.min(100, wheelDelta));
    wheelDelta = 0;
    wheelFrame = undefined;
    zoom(Math.exp(delta * 0.0015), wheelAnchor);
  });
}, { passive: false });

canvas.addEventListener('pointerdown', event => {
  if (!view || event.button !== 0) return;
  drag = { x: event.clientX, start: view[0], span: view[1] - view[0] };
  canvas.setPointerCapture(event.pointerId);
});
canvas.addEventListener('pointermove', event => {
  cursor = event.offsetX;
  if (drag) {
    setView(drag.start - (event.clientX - drag.x) * drag.span / (geometry.right - geometry.left), drag.span);
  } else {
    draw();
  }
});
canvas.addEventListener('lostpointercapture', () => { drag = undefined; });
canvas.addEventListener('pointerleave', () => { cursor = undefined; draw(); });
canvas.addEventListener('keydown', event => {
  if (!view) return;
  const span = view[1] - view[0];
  const actions = {
    ArrowLeft: () => setView(view[0] - span * .2, span),
    ArrowRight: () => setView(view[0] + span * .2, span),
    '+': () => zoom(.8),
    '-': () => zoom(1.25),
  };
  if (actions[event.key]) {
    event.preventDefault();
    actions[event.key]();
  }
});

symbolInput.addEventListener('change', selectSymbol);
symbolInput.addEventListener('keydown', event => {
  if (event.key === 'Enter') selectSymbol();
});
dayInput.addEventListener('change', load);
modelInput.addEventListener('change', loadSignals);
strategyInput.addEventListener('change', loadSignals);
budgetInput.addEventListener('input', () => {
  renderBacktest();
  draw();
});
byId('recent-trade').addEventListener('click', () => focusTrade(tradeEvents.at(-1)?.time));
new ResizeObserver(() => {
  const initial = Number(budgetInput.value);
  if (!byId('backtest').hidden && Number.isFinite(initial) && initial > 0) {
    drawEquity(initial, tradeEvents.filter(event => event.event === 'exit'));
  }
}).observe(equityCanvas);
intervalInput.addEventListener('change', regroup);
byId('zoom-in').addEventListener('click', () => zoom(.8));
byId('zoom-out').addEventListener('click', () => zoom(1.25));
byId('reset').addEventListener('click', reset);
new ResizeObserver(draw).observe(canvas);

try {
  const entries = await getJSON('/api/catalog');
  catalog = new Map(entries.map(({ symbol, days }) => [symbol, days]));
  if (!entries.length) throw new Error('В папке нет CSV с котировками.');
  byId('symbols').replaceChildren(...entries.map(({ symbol }) => new Option(symbol)));
  symbolInput.value = catalog.has('NEAR') ? 'NEAR' : entries[0].symbol;
  selectSymbol();
} catch (error) {
  status.textContent = error.message;
}
