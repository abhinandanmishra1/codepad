import { Router } from 'express';
import { canIsolate } from '../../executor/isolation.js';

const router = Router();

router.get('/', (req, res) => {
  res.json({
    status: 'ok',
    isolation: canIsolate ? 'on' : 'off',
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
  });
});

export default router;
