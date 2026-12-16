import { Request, Response, NextFunction } from 'express';
import {
    verifySessionAssertion,
    ResolvedSessionUser
} from '../services/telegramSession.service.js';
import { getMergedPermissionsFromDb, Permission } from '../config/rolePermissions.config.js';
/**
 * verifyTelegramSession — the consumer for Telegram session assertions.
 *
 * Mount where an inventory route should accept a presented session
 * assertion instead of a web-UI JWT:
 *
 *     router.get('/inventory', verifyTelegramSession, handler)
 *
 * The assertion arrives as `Authorization: Bearer <assertion>` (or, for the
 * HMAC-internal transport, in the request body as `sessionAssertion`). The
 * middleware NEVER trusts a role / branch / permission claim: it re-resolves
 * the live User and attaches the CURRENT branch scope + merged permissions.
 *
 * On success it populates:
 *   - req.user                 — the live User document (no password)
 *   - req.sessionPermissions   — merged permissions for the user's current role
 *   - req.sessionBranchId      — the user's current branch scope (null = global)
 * and continues to the downstream RBAC middleware.
 *
 * On any failure it answers 401 with a stable `reason` and does NOT proceed.
 */

declare global {
    namespace Express {
        interface Request {
            sessionPermissions?: Permission[];
            sessionBranchId?: unknown;
        }
    }
}

function extractAssertion(req: Request): string | undefined {
    const auth = req.headers.authorization;
    if (auth && auth.startsWith('Bearer ')) {
        return auth.slice('Bearer '.length).trim();
    }
    const body = req.body as { sessionAssertion?: unknown } | undefined;
    if (body && typeof body.sessionAssertion === 'string' && body.sessionAssertion) {
        return body.sessionAssertion;
    }
    return undefined;
}

export function verifyTelegramSession(req: Request, res: Response, next: NextFunction) {
    const assertion = extractAssertion(req);
    if (!assertion) {
        res.status(401);
        res.json({ success: false, error: 'session_validation_failed', reason: 'missing_session_assertion' });
        return;
    }

    return verifySessionAssertion(assertion, (user: ResolvedSessionUser) =>
        getMergedPermissionsFromDb(user.role, user.useCustomPermissions ? user.customPermissions : undefined)
    ).then((verified) => {
        req.user = verified.user;
        req.sessionPermissions = verified.permissions;
        req.sessionBranchId = verified.branchId;
        next();
    }).catch((err: any) => {
        // Fail closed: never proceed without a fully-verified, live user.
        res.status(401);
        res.json({ success: false, error: 'session_validation_failed', reason: err.reason ?? 'session_validation_failed' });
    });
}
