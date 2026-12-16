import express from 'express';
import { handleTelegramAction, handleSessionAssert, handleSessionRevoke, handleSessionContext } from '../controllers/telegramIht.controller.js';
import { handleTelegramMediaRelay } from '../controllers/telegramMedia.controller.js';
import { verifyHermesHMAC } from '../middleware/hermesAuth.middleware.js';
import { verifyIhs } from '../middleware/verifyIhs.middleware.js';
import { verifyTelegramSession } from '../middleware/telegramSession.middleware.js';

/**
 * B2 IHT gateway routes (design §8.1/§8.2, §13).
 *
 * Both endpoints: verifyHermesHMAC (Hermes → backend auth) → verifyIhs
 * (single consumption authority, §3.2/§3.3). Request bodies carry no
 * telegramId — identity comes exclusively from the consumed IHT.
 */
const router = express.Router();

// The action endpoint verifies intent against the registry entry derived
// from the IHT's allowedAction (backend record) inside verifyIhs — not a
// route-pinned entry, so every zone-1 action is supported.
router.post('/telegram/action', verifyHermesHMAC, verifyIhs('action'), handleTelegramAction);
router.post('/telegram/session/assert', verifyHermesHMAC, verifyIhs('session_assert'), handleSessionAssert);
// Session-assertion control plane (design §6.2): operator revocation of a
// single assertion by jti. No IHT involved — HMAC-internal channel only.
router.post('/telegram/session/revoke', verifyHermesHMAC, handleSessionRevoke);
// Minimal session-assertion CONSUMER (design §4 validation sequence):
// HMAC-internal channel + verified assertion → live user context, read-only.
router.post('/telegram/session/context', verifyHermesHMAC, verifyTelegramSession, handleSessionContext);
router.post('/telegram/media', verifyHermesHMAC, handleTelegramMediaRelay);

export default router;
