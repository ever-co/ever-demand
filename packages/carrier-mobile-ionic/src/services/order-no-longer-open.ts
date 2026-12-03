/**
 * Whether a read of the carrier's current order was refused because the order
 * is no longer this carrier's to open: another carrier took it, or it is no
 * longer offered for work (cancelled, given back). The API answers that with
 * "Not allowed" (T-3089), and an order that is gone with "does not exists".
 * Any other error (the connection, the server) is not that answer.
 */
export function isOrderNoLongerOpen(err: unknown): boolean {
	const message = String(
		(err as { message?: unknown } | null)?.message ?? '',
	);

	return /^Not allowed|does not exist/.test(message);
}
