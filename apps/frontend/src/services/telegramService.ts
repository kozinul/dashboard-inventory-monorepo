import axios from '@/lib/axios';

/**
 * Telegram pairing API (Architecture B — B1/B2 working tree).
 *
 * Endpoints (mounted under /api/v1 by the backend):
 *   POST /pairing/generate            — authenticated web user, self-only
 *   POST /telegram/pairing/unlink    — authenticated web user, self-only
 * The /pair link step happens Telegram-side: the user sends
 * `/pair <rawToken>` to the bot; the backend's webhook issues the
 * pairing IHT and Hermes calls /telegram/pairing/link.
 */
export interface PairingTokenResponse {
    success: boolean;
    rawToken: string;
    expiresAt: string;
}

export const telegramService = {
    /**
     * Mint a 5-minute, single-use pairing token for the authenticated
     * user. Returns the plaintext rawToken exactly once — persist it in
     * UI state only; the server stores just its SHA-256 hash.
     */
    generatePairingToken: async (userId: string): Promise<PairingTokenResponse> => {
        const response = await axios.post<PairingTokenResponse>('/pairing/generate', { userId });
        return response.data;
    },

    /**
     * Unlink the Telegram account. Also revokes every live session
     * assertion issued to this user (backend wiring).
     */
    unlinkTelegram: async (userId: string): Promise<{ success: boolean }> => {
        const response = await axios.post<{ success: boolean }>('/telegram/pairing/unlink', { userId });
        return response.data;
    },
};
