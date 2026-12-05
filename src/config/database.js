import 'dotenv/config';

import { neon, neonConfig } from '@neondatabase/serverless';
import { drizzle } from 'drizzle-orm/neon-http';

if (process.env.NODE_ENV === 'development') {
  // Send queries over plain HTTP to the Neon Local container. By default the
  // driver posts to https://<host>/sql, which only works for Neon Cloud.
  neonConfig.fetchEndpoint = 'http://neon-local:5432/sql';
  // The next two only affect the driver's WebSocket mode (Pool and Client),
  // which this app doesn't use: it queries through neon() over HTTP. They come
  // from Neon's Local docs (Neon Local has no WebSocket support, so Pool
  // queries are sent over HTTP too) and are kept in case a Pool is added.
  neonConfig.useSecureWebSocket = false;
  neonConfig.poolQueryViaFetch = true;
}

const sql = neon(process.env.DATABASE_URL);

const db = drizzle(sql);

export { db, sql };
