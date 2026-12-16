import express from 'express';
import { handleTelegramWebhook } from '../controllers/telegramWebhook.controller.js';

const router = express.Router();

// Independent Telegram Webhook Ingress (no JWT auth, requires X-Telegram-Bot-Api-Secret-Token)
router.post('/telegram/webhook', handleTelegramWebhook);

export default router;
