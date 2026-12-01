/**
 * Upper bound for one stock or sold-count change of a store product: the
 * largest whole number a counter holds exactly. It is deliberately not lower:
 * a cancelled order puts a whole order line back into stock, and a line grows
 * with every `addProducts` call (each is capped, their sum is not), so a
 * lower bound could refuse the restock of a large order and lose its stock.
 */
export const MAX_STOCK_CHANGE = Number.MAX_SAFE_INTEGER;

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
