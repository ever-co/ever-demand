import 'reflect-metadata';

// Keep the heavy service graph (mongoose models, env, router wiring) out of
// this unit test: only `createPromotion()` is exercised, against a stub.
jest.mock('../../../services/products/PromotionService', () => ({
	PromotionService: class {},
}));

import { PromotionResolver } from '../../../graphql/products/promotions/promotion.resolver';

describe('PromotionResolver.createPromotion', () => {
	const createInput = { title: [], promoPrice: 9 } as any;

	it('turns a refused input into a GraphQL error with its message', async () => {
		const resolver = new PromotionResolver({
			createPromotion: jest.fn(async () => ({
				success: false,
				message:
					'Invalid promo price: it must be a number from 0 to 1000000000!',
			})),
		} as any);

		await expect(
			resolver.createPromotion(undefined, { createInput }),
		).rejects.toThrow('Invalid promo price');
	});

	it('answers with the created promotion, so the client gets its id', async () => {
		const promotion = { _id: 'p1', id: 'p1', promoPrice: 9 };
		const resolver = new PromotionResolver({
			createPromotion: jest.fn(async () => ({
				success: true,
				message: 'Successfully created promotion',
				data: promotion,
			})),
		} as any);

		await expect(
			resolver.createPromotion(undefined, { createInput }),
		).resolves.toBe(promotion);
	});
});
