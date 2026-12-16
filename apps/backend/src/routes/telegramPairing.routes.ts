import express from 'express';
import {
    generatePairingToken,
    linkTelegram,
    unlinkTelegram
} from '../controllers/telegramPairing.controller.js';
import { protect } from '../middleware/auth.middleware.js';
import { verifyHermesHMAC } from '../middleware/hermesAuth.middleware.js';
import { verifyIhs } from '../middleware/verifyIhs.middleware.js';
import { COMMAND_REGISTRY } from '../config/commandRegistry.js';

const router = express.Router();

// Generate pairing token (requires authenticated Inventory Web user)
router.post('/pairing/generate', protect, generatePairingToken);

// B2: Link Telegram account — IHT-based (design §8.3): verifyHermesHMAC →
// verifyIhs (pairing purpose) → controller. telegramId is NEVER taken from
// the request body; it is extracted from the consumed IHT's verified sub claim.
const pairingEntry = COMMAND_REGISTRY.find(e => e.registryKey === 'pairing');
router.post('/telegram/pairing/link', verifyHermesHMAC, verifyIhs('pairing_link', pairingEntry), linkTelegram);

// Unlink Telegram (requires authenticated Inventory Web user)
router.post('/telegram/pairing/unlink', protect, unlinkTelegram);

export default router;
