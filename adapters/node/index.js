// Сборка локального адаптера: ровно { api, db, fetch, kv, tasks, now }.
import { createDb } from './db.js';
import { createKv } from './kv.js';
import { createTasks } from './tasks.js';
import { createApi } from '../shared/telegram-api.js';

export function createNodeAdapter({ dbFile, token, log, onMigrate }) {
  const db = createDb(dbFile, { onMigrate });
  const now = () => Date.now();
  const kv = createKv(db, now);
  const tasks = createTasks(log);
  const api = createApi({ fetch: globalThis.fetch, token });

  return {
    adapter: { api, db, fetch: globalThis.fetch, kv, tasks, now },
    tasks,
    close() {
      tasks.stop();
      db.close();
    },
  };
}
