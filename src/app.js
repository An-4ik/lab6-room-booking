import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { ApiError, openBookings } from './bookings.js';

const html = readFileSync(new URL('../docs/index.html', import.meta.url));
const spec = readFileSync(new URL('../docs/openapi.json', import.meta.url));
const json = 'application/json; charset=utf-8';

async function readJson(req) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new ApiError(415, 'Требуется Content-Type: application/json.');
  }
  let bytes = 0;
  const chunks = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > 8192) throw new ApiError(413, 'Превышен лимит 8192 байта.');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new ApiError(400, 'Некорректный JSON или кодировка UTF-8.');
  }
}

export function createApp(filename = ':memory:') {
  const bookings = openBookings(filename);
  const server = createServer(async (req, res) => {
    function send(status, value, headers = {}) {
      res.writeHead(status, { ...(value === undefined ? {} : { 'Content-Type': json }), ...headers });
      res.end(Buffer.isBuffer(value) ? value : JSON.stringify(value));
    }
    function methodNotAllowed(allow) {
      send(405, { error: 'Метод не поддерживается.' }, { Allow: allow });
    }

    try {
      const { pathname, searchParams } = new URL('http://localhost' + req.url);
      if (['/', '/openapi.json', '/health'].includes(pathname)) {
        if (req.method !== 'GET') return methodNotAllowed('GET');
        if (pathname === '/') return send(200, html, { 'Content-Type': 'text/html; charset=utf-8' });
        if (pathname === '/openapi.json') return send(200, spec);
        return send(200, { status: 'ok' });
      }

      if (pathname === '/bookings') {
        if (req.method === 'GET') return send(200, bookings.list(searchParams));
        if (req.method !== 'POST') return methodNotAllowed('GET, POST');
        const row = bookings.create(await readJson(req));
        return send(201, row, { Location: '/bookings/' + row.id });
      }

      const match = pathname.match(/^\/bookings\/([^/]+)$/);
      if (!match) throw new ApiError(404, 'Маршрут не найден.');
      const id = Number(match[1]);
      if (!/^[1-9]\d*$/.test(match[1]) || !Number.isSafeInteger(id)) {
        throw new ApiError(400, 'Нужен положительный целочисленный идентификатор.');
      }
      if (req.method === 'GET') {
        const row = bookings.get(id);
        if (row) return send(200, row);
      } else if (req.method === 'DELETE') {
        if (bookings.cancel(id)) return send(204);
      } else {
        return methodNotAllowed('GET, DELETE');
      }
      throw new ApiError(404, 'Бронь не найдена.');
    } catch (error) {
      if (error instanceof ApiError) return send(error.status, { error: error.message });
      console.error(error);
      send(500, { error: 'Внутренняя ошибка сервера.' });
    }
  });
  server.once('close', bookings.close);
  return server;
}
