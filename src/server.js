import { createApp } from './app.js';
import { migrate, pool } from './db.js';
import { config } from './config.js';

await migrate();
const server = createApp().listen(config.port, () => console.log(`IT Operations Console is running on port ${config.port}`));
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => server.close(() => pool.end()));
