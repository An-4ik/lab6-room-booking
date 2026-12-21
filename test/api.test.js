import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import SwaggerParser from '@apidevtools/swagger-parser';
import { createApp } from '../src/app.js';

const lesson = {
  room: 'A101', date: '2027-03-15', start: '09:00', end: '10:30', title: 'Практикум по сетям',
};

async function launch(t, file) {
  const app = createApp(file);
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  const base = 'http://127.0.0.1:' + app.address().port;
  const close = async () => {
    if (!app.listening) return;
    app.close();
    await once(app, 'close');
  };
  t.after(close);
  const request = (path, method = 'GET', body, type = 'application/json') =>
    fetch(base + path, { method, body, headers: { 'Content-Type': type } });
  const book = (fields = {}) => request('/bookings', 'POST', JSON.stringify({ ...lesson, ...fields }));
  return { request, book, close };
}

async function expectError(response, status) {
  assert.equal(response.status, status);
  assert.match((await response.json()).error, /\S/);
}

test('Сервер отвечает на проверку работоспособности', async t => {
  const { request } = await launch(t);
  const res = await request('/health');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { status: 'ok' });
});

test('Создание, чтение, отмена и повторная бронь интервала', async t => {
  const { book, request } = await launch(t);
  assert.deepEqual(await (await request('/bookings')).json(), []);
  const res = await book({ title: '  ' + lesson.title + '  ' });
  assert.equal(res.status, 201);
  const row = await res.json();
  assert.deepEqual(row, { id: 1, ...lesson });
  const path = res.headers.get('Location');
  assert.equal(path, '/bookings/1');
  assert.deepEqual(await (await request(path)).json(), row);
  const cancelled = await request(path, 'DELETE');
  assert.equal(cancelled.status, 204);
  assert.equal(await cancelled.text(), '');
  await expectError(await request(path), 404);
  await expectError(await request(path, 'DELETE'), 404);
  assert.equal((await (await book()).json()).id, 2);
});

test('Совпадение, вложение, охват и частичные пересечения дают 409', async t => {
  const { book, request } = await launch(t);
  assert.equal((await book()).status, 201);
  for (const [start, end] of [
    ['09:00', '10:30'], ['09:15', '10:00'], ['08:00', '11:00'],
    ['08:30', '09:01'], ['10:29', '11:00'],
  ]) {
    await expectError(await book({ start, end }), 409);
  }
  assert.equal((await (await request('/bookings')).json()).length, 1);
});

test('Соседние занятия разрешены с обеих сторон интервала', async t => {
  const { book } = await launch(t);
  assert.equal((await book()).status, 201);
  assert.equal((await book({ start: '08:00', end: '09:00' })).status, 201);
  assert.equal((await book({ start: '10:30', end: '11:30' })).status, 201);
});

test('Одновременные запросы создают ровно одну бронь', async t => {
  const { book } = await launch(t);
  const responses = await Promise.all(Array.from({ length: 5 }, () => book()));
  assert.deepEqual(responses.map(r => r.status).sort(), [201, 409, 409, 409, 409]);
});

test('Разные дни и аудитории независимы, список отсортирован и фильтруется', async t => {
  const { request, book } = await launch(t);
  const ids = async query => (await (await request('/bookings' + query)).json()).map(b => b.id);
  for (const fields of [{ date: '2027-03-16' }, { room: 'B101' }, {}, { start: '07:30', end: '08:00' }]) {
    assert.equal((await book(fields)).status, 201);
  }
  assert.deepEqual(await ids(''), [4, 3, 2, 1]);
  assert.deepEqual(await ids('?room=A101'), [4, 3, 1]);
  assert.deepEqual(await ids('?date=2027-03-15'), [4, 3, 2]);
  assert.deepEqual(await ids('?room=A101&date=2027-03-15'), [4, 3]);
  assert.deepEqual(await ids('?room=C102'), []);
});

test('Некорректные поля, даты, пустые названия и выход за границы суток', async t => {
  const { book, request } = await launch(t);
  for (const fields of [
    { room: undefined }, { room: 'a101' }, { room: 1234 }, { room: 'А101' }, { date: '2027-02-29' },
    { date: '2027-04-31' }, { date: '2027-13-01' }, { date: null }, { start: '9:00' },
    { end: '24:00' }, { start: '10:30' }, { end: '00:00' }, { title: '   ' },
    { title: 'я'.repeat(101) }, { title: 5 }, { id: 1 },
  ]) await expectError(await book(fields), 400);
  assert.deepEqual(await (await request('/bookings')).json(), []);
  assert.equal((await book({ date: '2028-02-29', title: 'я'.repeat(100) })).status, 201);
});

test('Фильтры и идентификаторы проверяются до обращения к базе', async t => {
  const { request } = await launch(t);
  for (const suffix of ['?room=', '?date=01-01', '?x=a', '?room=A101&room=B101',
    '/0', '/1.5', '/-1', '/abc', '/9007199254740992']) {
    await expectError(await request('/bookings' + suffix), 400);
  }
});

test('Кодировка, синтаксис JSON, размер и тип запроса', async t => {
  const { request } = await launch(t);
  for (const body of ['{', '', 'null', '[]', '1', Buffer.from([0xff])]) {
    await expectError(await request('/bookings', 'POST', body), 400);
  }
  await expectError(await request('/bookings', 'POST', '{}', 'text/plain'), 415);
  await expectError(await request('/bookings', 'POST', 'я'.repeat(4097)), 413);
});

test('Неизвестный путь даёт 404, неподдерживаемый метод даёт 405 и Allow', async t => {
  const { request } = await launch(t);
  await expectError(await request('/missing'), 404);
  for (const [path, allow] of [['/bookings', 'GET, POST'], ['/bookings/1', 'GET, DELETE'], ['/health', 'GET']]) {
    const res = await request(path, 'PUT');
    await expectError(res, 405);
    assert.equal(res.headers.get('Allow'), allow);
  }
});

test('Файловая база сохраняет данные после перезапуска', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'booking-'));
  const file = join(dir, 'test.sqlite');
  const first = await launch(t, file);
  try {
    assert.equal((await first.book()).status, 201);
    await first.close();
    const second = await launch(t, file);
    try {
      assert.deepEqual(await (await second.request('/bookings/1')).json(), { id: 1, ...lesson });
      await expectError(await second.book(), 409);
    } finally {
      await second.close();
    }
  } finally {
    await first.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Swagger UI загружает валидный OpenAPI, пример запроса работает', async t => {
  const { request } = await launch(t);
  const html = await (await request('/')).text();
  assert.match(html, /SwaggerUIBundle/);
  assert.match(html, /openapi\.json/);
  const api = await SwaggerParser.validate(await (await request('/openapi.json')).json());
  assert.deepEqual(Object.keys(api.paths).sort(), ['/bookings', '/bookings/{id}', '/health']);
  const example = api.components.schemas.NewBooking.example;
  const res = await request('/bookings', 'POST', JSON.stringify(example));
  assert.equal(res.status, 201);
  assert.deepEqual(await res.json(), api.components.schemas.Booking.example);
});
