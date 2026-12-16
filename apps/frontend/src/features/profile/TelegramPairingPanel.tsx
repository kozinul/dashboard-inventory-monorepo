import { useCallback, useEffect, useRef, useState } from 'react';
import { useAuthStore } from '@/store/authStore';
import { userService } from '@/services/userService';
import { telegramService } from '@/services/telegramService';
import { showSuccessToast, showErrorToast } from '@/utils/swal';

/**
 * Telegram pairing panel (Architecture B — B1/B2).
 *
 * Flow: user generates a 5-minute single-use token here, copies it, and
 * sends `/pair <token>` to the inventory bot on Telegram. The backend's
 * webhook issues a pairing IHT; Hermes links the Telegram identity to
 * this account. The server persists only the token's SHA-256 hash.
 */
export function TelegramPairingPanel() {
    const { user } = useAuthStore();
    const [telegramId, setTelegramId] = useState<string | null>(null);
    const [pendingExpiry, setPendingExpiry] = useState<number | null>(null); // ms epoch
    const [rawToken, setRawToken] = useState<string | null>(null);
    const [now, setNow] = useState(Date.now());
    const [busy, setBusy] = useState(false);
    const [loaded, setLoaded] = useState(false);
    const tokenRef = useRef<string | null>(null);

    // Fresh user document: linked telegramId + any pending pairing expiry
    // (survives a page reload mid-pairing window).
    useEffect(() => {
        if (!user?._id) return;
        let cancelled = false;
        userService.getById(user._id)
            .then((u: any) => {
                if (cancelled) return;
                setTelegramId(u.telegramId ?? null);
                setPendingExpiry(u.telegramPairingExpiresAt ? new Date(u.telegramPairingExpiresAt).getTime() : null);
            })
            .catch(() => {})
            .finally(() => {
                if (!cancelled) setLoaded(true);
            });
        return () => {
            cancelled = true;
        };
    }, [user?._id]);

    // 1-second tick while a token window or the linked state is shown.
    useEffect(() => {
        if (rawToken === null) return;
        const t = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(t);
    }, [rawToken]);

    const tokenLive = rawToken !== null && pendingExpiry !== null && pendingExpiry > now;
    const secondsLeft = tokenLive ? Math.max(0, Math.ceil((pendingExpiry! - now) / 1000)) : 0;

    const handleGenerate = useCallback(async () => {
        if (!user?._id || busy) return;
        setBusy(true);
        try {
            const res = await telegramService.generatePairingToken(user._id);
            tokenRef.current = res.rawToken;
            setRawToken(res.rawToken);
            setPendingExpiry(new Date(res.expiresAt).getTime());
            setNow(Date.now());
        } catch (error: any) {
            showErrorToast(error.response?.data?.message || 'Failed to generate pairing token');
        } finally {
            setBusy(false);
        }
    }, [user?._id, busy]);

    const handleCopy = useCallback(async () => {
        if (!tokenRef.current) return;
        try {
            await navigator.clipboard.writeText(tokenRef.current);
            showSuccessToast('Pairing token copied');
        } catch {
            showErrorToast('Copy failed — select and copy manually');
        }
    }, []);

    const handleUnlink = useCallback(async () => {
        if (!user?._id || busy) return;
        setBusy(true);
        try {
            await telegramService.unlinkTelegram(user._id);
            setTelegramId(null);
            setRawToken(null);
            setPendingExpiry(null);
            showSuccessToast('Telegram unlinked');
        } catch (error: any) {
            showErrorToast(error.response?.data?.message || 'Failed to unlink Telegram');
        } finally {
            setBusy(false);
        }
    }, [user?._id, busy]);

    if (!loaded) return null;

    return (
        <section className="mt-12">
            <div className="flex items-center gap-4 mb-6">
                <div className="size-8 rounded bg-primary/20 flex items-center justify-center text-primary">
                    <span className="material-symbols-outlined text-xl">chat</span>
                </div>
                <div className="flex flex-col gap-1">
                    <h3 className="text-2xl font-bold text-white tracking-tight">Telegram</h3>
                    <p className="text-slate-400 text-sm">
                        {telegramId
                            ? 'Linked Telegram account for mobile asset lookups and maintenance.'
                            : 'Link your Telegram account for mobile asset lookups and maintenance.'}
                    </p>
                </div>
            </div>

            {telegramId ? (
                <div className="space-y-4">
                    <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-4 text-sm">
                        <span className="text-emerald-400 font-semibold">Linked:</span>{' '}
                        <span className="text-white">Telegram user #{telegramId}</span>
                    </div>
                    <button
                        type="button"
                        onClick={handleUnlink}
                        disabled={busy}
                        className="px-4 py-2 rounded-lg text-sm font-medium bg-slate-800 text-slate-300 hover:bg-red-500/20 hover:text-red-400 disabled:opacity-50 transition-colors"
                    >
                        Unlink Telegram
                    </button>
                </div>
            ) : tokenLive ? (
                <div className="space-y-4">
                    <div className="rounded-lg border border-primary/30 bg-primary/10 p-4">
                        <div className="flex items-center justify-between mb-2 text-sm">
                            <span className="text-slate-400">
                                Send this to the inventory bot: <code className="text-white font-mono">/pair</code>{' '}
                                <span className="text-amber-400 font-semibold">+ the token below</span>
                            </span>
                            <span className={`font-mono text-sm ${secondsLeft <= 30 ? 'text-red-400' : 'text-slate-400'}`}>
                                {Math.floor(secondsLeft / 60)}:{String(secondsLeft % 60).padStart(2, '0')} left
                            </span>
                        </div>
                        <div className="flex items-center gap-3">
                            <code className="flex-1 rounded bg-slate-950/60 border border-slate-800 p-3 font-mono text-xs break-all text-emerald-300 select-all">
                                {rawToken}
                            </code>
                            <button
                                type="button"
                                onClick={handleCopy}
                                className="shrink-0 px-4 py-2 rounded-lg text-sm font-medium bg-primary text-white hover:opacity-90 transition-opacity"
                            >
                                Copy
                            </button>
                        </div>
                        <p className="mt-3 text-xs text-slate-500">
                            The token expires in 5 minutes and can be used once. It is shown only here — the
                            server keeps just its hash.
                        </p>
                    </div>
                    <button
                        type="button"
                        onClick={handleGenerate}
                        disabled={busy || !tokenLive}
                        className="px-4 py-2 rounded-lg text-sm font-medium bg-slate-800 text-slate-300 hover:bg-slate-700 disabled:opacity-50 transition-colors"
                    >
                        Generate a new token
                    </button>
                </div>
            ) : (
                <div className="space-y-4">
                    <button
                        type="button"
                        onClick={handleGenerate}
                        disabled={busy}
                        className="px-4 py-2 rounded-lg text-sm font-medium bg-primary text-white hover:opacity-90 disabled:opacity-50 transition-opacity"
                    >
                        Generate pairing token
                    </button>
                    {pendingExpiry !== null && !tokenLive && (
                        <p className="text-xs text-slate-500">
                            Previous pairing token expired — generate a new one to continue.
                        </p>
                    )}
                </div>
            )}
        </section>
    );
}
