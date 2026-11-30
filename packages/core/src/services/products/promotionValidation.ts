/**
 * Server-side checks for the numbers and dates of a promotion. The merchant
 * app already enforces them in its form, but the API is open to any client
 * and used to store whatever it was sent: a negative or NaN promo price, or a
 * window that ends before it starts (a promotion that can never be active).
 */

/** Upper bound for a promo price, so a typo cannot store an absurd value. */
export const MAX_PROMO_PRICE = 1_000_000_000;

/** Upper bound for the purchases counter. */
export const MAX_PROMO_PURCHASES_COUNT = 1_000_000_000;

interface PromotionNumbersAndDates {
	promoPrice?: unknown;
	purchasesCount?: unknown;
	activeFrom?: unknown;
	activeTo?: unknown;
}

function isUnset(value: unknown): boolean {
	return value === undefined || value === null;
}

function toTime(value: unknown): number {
	if (value instanceof Date) {
		return value.getTime();
	}

	if (typeof value === 'string' || typeof value === 'number') {
		return new Date(value).getTime();
	}

	return Number.NaN;
}

/**
 * Throws a clear error when the fields of a promotion create or update input
 * are out of range. Fields that are absent (undefined or null) are not
 * checked, so a partial update stays valid. For the active window, an absent
 * (undefined) date is taken from `existing`, while a null date clears that
 * end of the window and is never compared.
 */
export function assertValidPromotionInput(
	input: PromotionNumbersAndDates,
	existing?: PromotionNumbersAndDates
): void {
	const { promoPrice, purchasesCount } = input;

	if (!isUnset(promoPrice)) {
		if (
			typeof promoPrice !== 'number' ||
			!Number.isFinite(promoPrice) ||
			promoPrice < 0 ||
			promoPrice > MAX_PROMO_PRICE
		) {
			throw new Error(
				`Invalid promo price: it must be a number from 0 to ${MAX_PROMO_PRICE}!`
			);
		}
	}

	if (!isUnset(purchasesCount)) {
		if (
			typeof purchasesCount !== 'number' ||
			!Number.isInteger(purchasesCount) ||
			purchasesCount < 0 ||
			purchasesCount > MAX_PROMO_PURCHASES_COUNT
		) {
			throw new Error(
				`Invalid purchases count: it must be a whole number from 0 to ${MAX_PROMO_PURCHASES_COUNT}!`
			);
		}
	}

	for (const field of ['activeFrom', 'activeTo'] as const) {
		if (!isUnset(input[field]) && Number.isNaN(toTime(input[field]))) {
			throw new Error(`Invalid ${field}: it must be a valid date!`);
		}
	}

	// `undefined` means "leave as stored"; `null` means "clear the date",
	// which removes that end of the window, so there is nothing to compare.
	const from =
		input.activeFrom === undefined ? existing?.activeFrom : input.activeFrom;
	const to =
		input.activeTo === undefined ? existing?.activeTo : input.activeTo;

	if (!isUnset(from) && !isUnset(to) && toTime(to) < toTime(from)) {
		throw new Error(
			'Invalid active period: activeTo must not be before activeFrom!'
		);
	}
}

/**
 * When an update changes only one end of the active window (and does not
 * clear it), the check above depends on the stored value of the other end.
 * Returns that other end, so the write can be made conditional on it still
 * being the same, and a concurrent edit of the other end cannot slip a
 * reversed window in between the check and the write. Returns null when the
 * update does not depend on a stored date.
 */
export function promotionWindowDependency(
	input: PromotionNumbersAndDates,
	existing: PromotionNumbersAndDates
): { field: 'activeFrom' | 'activeTo'; value: unknown } | null {
	const fromSet = !isUnset(input.activeFrom);
	const toSet = !isUnset(input.activeTo);

	if (fromSet && input.activeTo === undefined) {
		return { field: 'activeTo', value: existing.activeTo ?? null };
	}

	if (toSet && input.activeFrom === undefined) {
		return { field: 'activeFrom', value: existing.activeFrom ?? null };
	}

	return null;
}
