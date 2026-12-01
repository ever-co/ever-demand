/**
 * Upper bound for one stock or sold-count change of a store product. It only
 * exists to reject absurd values; ordinary changes are far below it.
 */
export const MAX_STOCK_CHANGE = 1000000;

/**
 * The quantity of a stock or sold-count change comes straight from a socket
 * request (the store's own apps call these methods), so it must be a whole
 * number between 0 and MAX_STOCK_CHANGE. Without this check a negative
 * quantity passed to a "decrease" would *raise* the stock (the write is
 * `$inc` by `-count`), and NaN or a fraction would be written into the
 * stored counter.
 *
 * @param {unknown} count quantity to add to or take from the counter
 * @throws {Error} when the quantity is not a whole number in the allowed range
 */
export function assertValidStockChange(count: unknown): void {
	if (
		typeof count !== 'number' ||
		!Number.isInteger(count) ||
		count < 0 ||
		count > MAX_STOCK_CHANGE
	) {
		throw new Error(
			`Invalid quantity: it must be a whole number between 0 and ${MAX_STOCK_CHANGE}!`
		);
	}
}
