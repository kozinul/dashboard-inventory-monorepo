# RANCANGAN: Integrasi Event/Rental Telegram (Batch 3)

## 1. Lingkup
- Memungkinkan `/rental create <eventId> <action>` (misal: confirm/cancel) via Telegram.
- Memungkinkan `/event list` (ringkasan event aktif).

## 2. Command Registry (Zone-1)
- `/event list`: Read-only, RBAC `events:view`.
- `/rental confirm <eventId>`: Write (deferred), RBAC `rental:confirm`.
- `/rental cancel <eventId>`: Write (deferred), RBAC `rental:cancel`.

## 3. Alur Write (Transactional)
- **Pattern:** `preWriteLedger` (replay guard) -> `rental.service.confirm()` -> `operationEvidence` (log event ID + status change) -> `completeLedger`.
- **Deduplikasi:** Menggunakan `eventId` sebagai `businessKeyInput` di ledger untuk mencegah dua kali konfirmasi/pembatalan event yang sama.

## 4. Keamanan
- Handoff memvalidasi `eventId` milik cabang user (branch-scope restriction).
- Tidak mengizinkan `supply` atau `asset` diubah via Telegram (hanya status event).

## 5. Prasyarat
- `IdentityHandoff` sudah terhubung (pairing selesai).
- `User` memiliki role dengan izin `rental`.

---
Siap lanjut ke implementasi? Kita mulai dengan memperbarui `commandRegistry.ts`.
