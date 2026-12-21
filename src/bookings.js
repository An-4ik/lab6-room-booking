import { DatabaseSync } from 'node:sqlite';

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function validateRoom(room) {
  if (typeof room !== 'string' || !/^[A-Z][0-9]{3}$/.test(room)) {
    throw new ApiError(400, 'Укажите аудиторию в формате A101 (латинская буква и три цифры).');
  }
}

function validateDate(date) {
  if (typeof date !== 'string' || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(date) ||
      !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date) {
    throw new ApiError(400, 'Укажите существующую дату в формате ГГГГ-ММ-ДД.');
  }
}

export function validateBooking(input) {
  const keys = ['room', 'date', 'start', 'end', 'title'];
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => !keys.includes(key))) {
    throw new ApiError(400, 'Ожидается объект с полями room, date, start, end и title.');
  }
  const { room, date, start, end, title } = input;
  validateRoom(room);
  validateDate(date);
  const time = /^([01]\d|2[0-3]):[0-5]\d$/;
  if (![start, end].every(t => typeof t === 'string' && time.test(t)) || start >= end) {
    throw new ApiError(400, 'Время указывается в формате ЧЧ:ММ. Начало должно быть раньше окончания.');
  }
  if (typeof title !== 'string' || !title.trim() || Array.from(title).length > 100) {
    throw new ApiError(400, 'Название занятия должно содержать от 1 до 100 символов.');
  }
  return { room, date, start, end, title: title.trim() };
}

export function openBookings(filename) {
  const db = new DatabaseSync(filename, { timeout: 5000 });
  db.exec( `
    CREATE TABLE IF NOT EXISTS bookings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      room TEXT NOT NULL,
      date TEXT NOT NULL,
      start TEXT NOT NULL,
      end TEXT NOT NULL,
      title TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS by_room_date ON bookings(room, date, start);
  `);

  // Проверка и запись в одном SQL-запросе. Соседние интервалы разрешены.
  const insert = db.prepare(`
    INSERT INTO bookings(room, date, start, end, title)
    SELECT $room, $date, $start, $end, $title
    WHERE NOT EXISTS (
      SELECT 1 FROM bookings WHERE room = $room AND date = $date
      AND start < $end AND end > $start
    )
    RETURNING *
  `);
  const select = db.prepare(`
    SELECT * FROM bookings
    WHERE ($room IS NULL OR room = $room) AND ($date IS NULL OR date = $date)
    ORDER BY date, start, room
  `);
  const find = db.prepare('SELECT * FROM bookings WHERE id = ?');
  const remove = db.prepare('DELETE FROM bookings WHERE id = ?');

  return {
    create(input) {
      const row = insert.get(validateBooking(input));
      if (!row) throw new ApiError(409, 'Аудитория уже занята в это время.');
      return row;
    },
    list(params) {
      for (const key of params.keys()) {
        if (!['room', 'date'].includes(key) || params.getAll(key).length !== 1) {
          throw new ApiError(400, 'Допустимы только одиночные параметры room и date.');
        }
      }
      const room = params.get('room');
      const date = params.get('date');
      if (room !== null) validateRoom(room);
      if (date !== null) validateDate(date);
      return select.all({ room, date });
    },
    get: id => find.get(id),
    cancel: id => remove.run(id).changes > 0,
    close: () => db.close(),
  };
}
