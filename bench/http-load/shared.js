// Shared route handler so every variant does exactly the same work per request.
function registerRoutes(app, log) {
  app.get('/users/:id', (req, res) => {
    log(`fetched user ${req.params.id}`);
    res.json({
      id: req.params.id,
      name: 'Ada',
      plan: 'pro',
      wallets: [{ currency: 'NGN', balance: 125000 }],
    });
  });
  app.get('/health', (_req, res) => res.json({ ok: true }));
}

const PORT = Number(process.env.PORT ?? 3100);
const SINK = process.env.SINK ?? 'http://127.0.0.1:4318';
const SERVICE_NAME = 'bench-http-load';

module.exports = { registerRoutes, PORT, SINK, SERVICE_NAME };
