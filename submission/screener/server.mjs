import { createServer } from 'node:http';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { directionStates } from './direction.mjs';

import { existsSync } from 'node:fs';
const archive = new URL('../Notebooks/Data/marketscreener-2026-10-v1/raw/marketscreener/', import.meta.url);
const root = existsSync(archive) ? archive : new URL("../examples/market/", import.meta.url);
const days = (await readdir(root)).filter(name => /^\d{4}-\d{2}-\d{2}$/.test(name)).sort();
const catalog = new Map();

for (const day of days) {
  for (const file of await readdir(new URL(day + '/', root))) {
    if (!file.endsWith('.csv')) continue;
    const symbol = file.slice(0, -4);
    if (!catalog.has(symbol)) catalog.set(symbol, new Map());
    catalog.get(symbol).set(day, file);
  }
}

const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/app.js', ['app.js', 'text/javascript']],
  ['/style.css', ['style.css', 'text/css']],
]);

async function barsForDay(day, file) {
  const csv = await readFile(new URL(join(day, file), root), 'utf8');
  const [header, ...lines] = csv.trim().split(/\r?\n/);
  const fields = header.split(',');
  const columns = ['timestamp', 'open', 'high', 'low', 'close', 'volume', 'rd_value', 'signal_barrier']
    .map(name => fields.indexOf(name));
  return lines.map(line => {
    const values = line.split(',');
    return columns.map(index => {
      const value = values[index]?.trim();
      return value ? Number(value) : null;
    });
  });
}

const signalSources = new Map([
  ['catboost', ['stage6-signals.csv', 'catboost', '6']],
  ['logistic', ['stage6-signals.csv', 'logistic', '6']],
]);
async function signalsFor(symbol, model, strategy) {
  const [file, modelId] = signalSources.get(model);
  const rows = createInterface({
    input: createReadStream(new URL('../Notebooks/Indicators/' + file, import.meta.url)),
    crlfDelay: Infinity,
  });
  const events = [];
  for await (const row of rows) {
    const [id, ticker, variant, policy, signalTime, time, event, action, side,
      price, confidence, stop, reason, result] = row.split(',');
    if (ticker !== symbol || modelId !== variant || strategy !== policy) continue;
    events.push({
      id: Number(id), signalTime: Number(signalTime), time: Number(time), event, action, side,
      price: Number(price), confidence: Number(confidence),
      stop: stop ? Number(stop) : null, reason, result: result ? Number(result) : null,
    });
  }
  return events;
}

function json(response, value, status = 200) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, 'http://localhost');
    if (url.pathname === '/api/catalog') {
      return json(response, [...catalog.keys()].sort().map(symbol => ({
        symbol,
        days: [...catalog.get(symbol).keys()],
      })));
    }
    if (url.pathname === '/api/signals') {
      const symbol = url.searchParams.get('symbol');
      const model = url.searchParams.get('model');
      const strategy = url.searchParams.get('strategy');
      if (!catalog.has(symbol) || !signalSources.has(model)
          || !['timed', 'stop_1pct'].includes(strategy)) {
        return json(response, { error: 'Неизвестный тикер, модель или стратегия.' }, 400);
      }
      try {
        return json(response, await signalsFor(symbol, model, strategy));
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        const [, , stage] = signalSources.get(model);
        return json(response, { error: `Выполните ноутбук ${stage}, чтобы получить CSV сигналов.` }, 404);
      }
    }
    if (url.pathname === '/api/bars' || url.pathname === '/api/direction') {
      const files = catalog.get(url.searchParams.get('symbol'));
      if (!files) return json(response, { error: 'Тикер отсутствует в выгрузке.' }, 404);
      const day = url.searchParams.get('day');
      if (day && !files.has(day)) return json(response, { error: 'Нет данных за эту дату.' }, 404);
      const includeDirection = url.pathname === '/api/direction' || url.searchParams.get('direction') === '1';
      const start = day ? Date.parse(day) : -Infinity;
      const previousDay = day && includeDirection
        ? new Date(start - 86_400_000).toISOString().slice(0, 10) : null;
      const selection = [...files].filter(([date]) => !day || includeDirection || date === day);
      const history = (await Promise.all(selection.map(([date, file]) => barsForDay(date, file))))
        .flat().sort((a, b) => a[0] - b[0]);
      const bars = previousDay ? history.filter(([time]) => time >= start && time < start + 86_400_000) : history;
      if (!includeDirection) return json(response, bars);
      const direction = directionStates(history).filter(([time]) => time >= start && (!day || time < start + 86_400_000));
      return json(response, url.pathname === '/api/direction' ? direction : { bars, direction });
    }
    const asset = assets.get(url.pathname);
    if (!asset) return json(response, { error: 'Страница не найдена.' }, 404);
    const [file, type] = asset;
    const body = await readFile(new URL(file, import.meta.url));
    response.writeHead(200, { 'Content-Type': type + '; charset=utf-8' });
    response.end(body);
  } catch (error) {
    console.error(error);
    json(response, { error: 'Не удалось прочитать данные.' }, 500);
  }
});

const port = Number(process.env.PORT ?? 3000);
server.listen(port, '127.0.0.1', () => {
  console.log(`Market Screen: http://127.0.0.1:${server.address().port}`);
});
