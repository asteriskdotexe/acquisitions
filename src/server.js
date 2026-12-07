import app from './app.js';

const PORT = process.env.PORT || 3000;

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`Listening on http://localhost:${PORT}`);
});

// In the container, node is the main process (PID 1), and PID 1 ignores
// SIGTERM unless the app handles it, so `docker stop` would wait 10 seconds
// and then kill it. Stop taking new connections, let open requests finish,
// then exit.
process.on('SIGTERM', () => {
  server.close(() => process.exit(0));
});
