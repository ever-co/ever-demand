import {
	assertValidPromotionInput,
	MAX_PROMO_PRICE,
	MAX_PROMO_PURCHASES_COUNT,
	promotionWindowDependency,
} from './promotionValidation';

describe('assertValidPromotionInput', () => {
	it('accepts what the merchant app sends today', () => {
		expect(() =>
			assertValidPromotionInput({
				promoPrice: 9,
				purchasesCount: 0,
				activeFrom: '2026-12-01T00:00:00.000Z',
				activeTo: '2026-12-31T00:00:00.000Z',
			})
		).not.toThrow();
	});

	it('accepts an input with no price, counter or dates', () => {
		expect(() => assertValidPromotionInput({})).not.toThrow();
		expect(() =>
			assertValidPromotionInput({
				promoPrice: null,
				activeFrom: null,
				activeTo: null,
			})
		).not.toThrow();
	});

	it('keeps allowing a free promotion and the maximum price', () => {
		expect(() => assertValidPromotionInput({ promoPrice: 0 })).not.toThrow();
		expect(() =>
			assertValidPromotionInput({ promoPrice: MAX_PROMO_PRICE })
		).not.toThrow();
	});

	it('keeps allowing a window that starts and ends at the same time', () => {
		const day = new Date('2026-12-01T00:00:00.000Z');
		expect(() =>
			assertValidPromotionInput({ activeFrom: day, activeTo: day })
		).not.toThrow();
	});

	it('keeps allowing a window with only one end', () => {
		expect(() =>
			assertValidPromotionInput({ activeFrom: new Date() })
		).not.toThrow();
		expect(() =>
			assertValidPromotionInput({ activeTo: new Date() })
		).not.toThrow();
	});

	it('rejects a promo price that is negative, not finite or too large', () => {
		for (const bad of [-1, NaN, Infinity, '5', {}, MAX_PROMO_PRICE + 1]) {
			expect(() => assertValidPromotionInput({ promoPrice: bad })).toThrow(
				'Invalid promo price'
			);
		}
	});

	it('rejects a purchases count that is not a whole number in range', () => {
		for (const bad of [-1, 1.5, NaN, '3', MAX_PROMO_PURCHASES_COUNT + 1]) {
			expect(() =>
				assertValidPromotionInput({ purchasesCount: bad })
			).toThrow('Invalid purchases count');
		}
	});

	it('rejects a date that cannot be parsed', () => {
		expect(() =>
			assertValidPromotionInput({ activeFrom: 'not a date' })
		).toThrow('Invalid activeFrom');
		expect(() =>
			assertValidPromotionInput({ activeTo: new Date('nope') })
		).toThrow('Invalid activeTo');
		expect(() => assertValidPromotionInput({ activeTo: {} })).toThrow(
			'Invalid activeTo'
		);
	});

	it('rejects a window that ends before it starts', () => {
		expect(() =>
			assertValidPromotionInput({
				activeFrom: '2026-12-31T00:00:00.000Z',
				activeTo: '2026-12-01T00:00:00.000Z',
			})
		).toThrow('Invalid active period');
	});

	describe('partial update against the stored promotion', () => {
		const existing = {
			activeFrom: new Date('2026-12-10T00:00:00.000Z'),
			activeTo: new Date('2026-12-20T00:00:00.000Z'),
		};

		it('rejects moving the end before the stored start', () => {
			expect(() =>
				assertValidPromotionInput(
					{ activeTo: '2026-12-01T00:00:00.000Z' },
					existing
				)
			).toThrow('Invalid active period');
		});

		it('rejects moving the start after the stored end', () => {
			expect(() =>
				assertValidPromotionInput(
					{ activeFrom: '2026-12-25T00:00:00.000Z' },
					existing
				)
			).toThrow('Invalid active period');
		});

		it('accepts a change that keeps the window in order', () => {
			expect(() =>
				assertValidPromotionInput(
					{ activeTo: '2026-12-31T00:00:00.000Z' },
					existing
				)
			).not.toThrow();
		});

		it('accepts an update that leaves the dates alone', () => {
			expect(() =>
				assertValidPromotionInput({ promoPrice: 4 }, existing)
			).not.toThrow();
		});

		it('accepts clearing the end while moving the start past it', () => {
			expect(() =>
				assertValidPromotionInput(
					{ activeFrom: '2026-12-25T00:00:00.000Z', activeTo: null },
					existing
				)
			).not.toThrow();
		});

		it('accepts clearing the start while moving the end before it', () => {
			expect(() =>
				assertValidPromotionInput(
					{ activeFrom: null, activeTo: '2026-12-01T00:00:00.000Z' },
					existing
				)
			).not.toThrow();
		});

		it('accepts clearing both dates', () => {
			expect(() =>
				assertValidPromotionInput(
					{ activeFrom: null, activeTo: null },
					existing
				)
			).not.toThrow();
		});
	});
});

describe('promotionWindowDependency', () => {
	const existing = {
		activeFrom: new Date('2026-12-10T00:00:00.000Z'),
		activeTo: new Date('2026-12-20T00:00:00.000Z'),
	};

	it('depends on the stored start when only the end is changed', () => {
		expect(
			promotionWindowDependency({ activeTo: '2026-12-31' }, existing)
		).toEqual({ field: 'activeFrom', value: existing.activeFrom });
	});

	it('depends on the stored end when only the start is changed', () => {
		expect(
			promotionWindowDependency({ activeFrom: '2026-12-11' }, existing)
		).toEqual({ field: 'activeTo', value: existing.activeTo });
	});

	it('matches a missing stored date as null', () => {
		expect(
			promotionWindowDependency({ activeTo: '2026-12-31' }, {})
		).toEqual({ field: 'activeFrom', value: null });
	});

	it('depends on nothing when both dates are sent or none is', () => {
		expect(
			promotionWindowDependency(
				{ activeFrom: '2026-12-11', activeTo: '2026-12-31' },
				existing
			)
		).toBeNull();
		expect(promotionWindowDependency({ promoPrice: 3 }, existing)).toBeNull();
	});

	it('depends on nothing when the one date sent clears it', () => {
		expect(promotionWindowDependency({ activeTo: null }, existing)).toBeNull();
		expect(
			promotionWindowDependency({ activeFrom: null }, existing)
		).toBeNull();
	});

	it('depends on nothing when one date is cleared and the other is set', () => {
		expect(
			promotionWindowDependency(
				{ activeFrom: '2026-12-25', activeTo: null },
				existing
			)
		).toBeNull();
	});
});
