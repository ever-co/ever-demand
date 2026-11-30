import {
	assertValidPromotionInput,
	MAX_PROMO_PRICE,
	MAX_PROMO_PURCHASES_COUNT,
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
	});
});
