import 'reflect-metadata';
import { ForbiddenException } from '@nestjs/common';
import { TenantContext, TenantCtx } from '../../../tenant/tenant-context';

// Keep the heavy service graph (mongoose models, env, router wiring) out of
// this unit test: the resolver runs against a stub of the service.
jest.mock('../../../services/products/PromotionService', () => ({
	PromotionService: class {},
}));

import { PromotionResolver } from '../../../graphql/products/promotions/promotion.resolver';

const TENANT = '0000000000000000000000aa';
const STORE_A = '00000000000000000000000a';
const STORE_B = '00000000000000000000000b';

const storeA: TenantCtx = {
	tenantId: TENANT,
	actor: { id: STORE_A, role: 'warehouse' },
};
const staffAdmin: TenantCtx = {
	tenantId: TENANT,
	actor: { id: 'admin1', role: 'admin', tenantRole: 'staff' },
};

/** Stored promotions by id: p-a1 / p-a2 of store A, p-b1 of store B. */
const STORED: Record<string, { id: string; warehouse: string }> = {
	'p-a1': { id: 'p-a1', warehouse: STORE_A },
	'p-a2': { id: 'p-a2', warehouse: STORE_A },
	'p-b1': { id: 'p-b1', warehouse: STORE_B },
};

/** A stub of PromotionService that records every write. */
function service() {
	return {
		createPromotion: jest.fn(async (input) => ({
			success: true,
			message: 'Successfully created promotion',
			data: { id: 'new', ...input },
		})),
		updatePromotion: jest.fn(async (id, input) => ({ id, ...input })),
		throwIfNotExists: jest.fn(async (id: string) => {
			if (!STORED[id]) {
				throw new Error(`Promotion with id '${id}' does not exist!`);
			}
			return STORED[id];
		}),
		remove: jest.fn(async () => undefined),
		find: jest.fn(async ({ _id }: { _id: { $in: string[] } }) =>
			_id.$in.filter((id) => STORED[id]).map((id) => STORED[id]),
		),
		removeMultipleByIds: jest.fn(async () => undefined),
	};
}

function run<R>(ctx: TenantCtx, fn: () => Promise<R>): Promise<R> {
	return TenantContext.run(ctx, fn);
}

const input = (warehouse?: unknown) =>
	({
		title: [{ locale: 'en-US', value: 'Promo' }],
		promoPrice: 9,
		...(warehouse === undefined ? {} : { warehouse }),
	}) as any;

describe("a store login and another store's promotions (T-2968)", () => {
	describe('createPromotion', () => {
		it.each([
			['for another store', { _id: STORE_B }],
			['without a store', undefined],
			['with an empty store', { _id: null }],
			['with the store id in an array', { _id: [STORE_A] }],
		])(
			'refuses a store login %s and stores nothing',
			async (_n, warehouse) => {
				const promotions = service();
				const resolver = new PromotionResolver(promotions as any);

				await expect(
					run(storeA, () =>
						resolver.createPromotion(undefined, {
							createInput: input(warehouse),
						}),
					),
				).rejects.toThrow(
					new ForbiddenException('Not allowed: createPromotion'),
				);
				expect(promotions.createPromotion).not.toHaveBeenCalled();
			},
		);

		it('lets a store login create a promotion of its own store', async () => {
			const promotions = service();
			const resolver = new PromotionResolver(promotions as any);

			await run(storeA, () =>
				resolver.createPromotion(undefined, {
					createInput: input({ _id: STORE_A }),
				}),
			);
			expect(promotions.createPromotion).toHaveBeenCalledTimes(1);
		});

		it('lets an admin create a promotion of any store of the tenant', async () => {
			const promotions = service();
			const resolver = new PromotionResolver(promotions as any);

			await run(staffAdmin, () =>
				resolver.createPromotion(undefined, {
					createInput: input({ _id: STORE_B }),
				}),
			);
			expect(promotions.createPromotion).toHaveBeenCalledTimes(1);
		});
	});

	describe('updatePromotion', () => {
		it.each([
			["another store's promotion", 'p-b1', { promoPrice: 0 }],
			[
				"another store's promotion to its own store",
				'p-b1',
				{ warehouse: { _id: STORE_A } },
			],
			[
				'its own promotion to another store',
				'p-a1',
				{ warehouse: { _id: STORE_B } },
			],
			['its own promotion to no store', 'p-a1', { warehouse: null }],
		])(
			'refuses a store login on %s and writes nothing',
			async (_n, id, updateInput) => {
				const promotions = service();
				const resolver = new PromotionResolver(promotions as any);

				await expect(
					run(storeA, () =>
						resolver.updatePromotion(undefined, {
							id,
							updateInput,
						}),
					),
				).rejects.toThrow(
					new ForbiddenException('Not allowed: updatePromotion'),
				);
				expect(promotions.updatePromotion).not.toHaveBeenCalled();
			},
		);

		it.each([
			['a partial update', { promoPrice: 4 }],
			['the full update of the merchant app', input({ _id: STORE_A })],
		])(
			'lets a store login make %s of its own promotion',
			async (_n, updateInput) => {
				const promotions = service();
				const resolver = new PromotionResolver(promotions as any);

				await run(storeA, () =>
					resolver.updatePromotion(undefined, {
						id: 'p-a1',
						updateInput,
					}),
				);
				expect(promotions.updatePromotion).toHaveBeenCalledWith(
					'p-a1',
					updateInput,
				);
			},
		);

		it("lets an admin change and move another store's promotion", async () => {
			const promotions = service();
			const resolver = new PromotionResolver(promotions as any);
			const updateInput = { promoPrice: 1, warehouse: { _id: STORE_A } };

			await run(staffAdmin, () =>
				resolver.updatePromotion(undefined, {
					id: 'p-b1',
					updateInput,
				}),
			);
			expect(promotions.updatePromotion).toHaveBeenCalledWith(
				'p-b1',
				updateInput,
			);
		});
	});

	describe('removePromotion', () => {
		it("refuses a store login on another store's promotion", async () => {
			const promotions = service();
			const resolver = new PromotionResolver(promotions as any);

			await expect(
				run(storeA, () =>
					resolver.removePromotion(undefined, { id: 'p-b1' }),
				),
			).rejects.toThrow(
				new ForbiddenException('Not allowed: removePromotion'),
			);
			expect(promotions.remove).not.toHaveBeenCalled();
		});

		it('lets a store login remove its own promotion', async () => {
			const promotions = service();
			const resolver = new PromotionResolver(promotions as any);

			await run(storeA, () =>
				resolver.removePromotion(undefined, { id: 'p-a1' }),
			);
			expect(promotions.remove).toHaveBeenCalledWith('p-a1');
		});

		it("lets an admin remove another store's promotion", async () => {
			const promotions = service();
			const resolver = new PromotionResolver(promotions as any);

			await run(staffAdmin, () =>
				resolver.removePromotion(undefined, { id: 'p-b1' }),
			);
			expect(promotions.remove).toHaveBeenCalledWith('p-b1');
		});
	});

	describe('removePromotionsByIds', () => {
		it.each([
			['only', ['p-b1']],
			['among its own', ['p-a1', 'p-b1', 'p-a2']],
		])(
			"refuses a store login on another store's promotion %s, removing nothing",
			async (_n, ids) => {
				const promotions = service();
				const resolver = new PromotionResolver(promotions as any);

				await expect(
					run(storeA, () =>
						resolver.removePromotionsByIds(undefined, { ids }),
					),
				).rejects.toThrow(
					new ForbiddenException(
						'Not allowed: removePromotionsByIds',
					),
				);
				expect(promotions.removeMultipleByIds).not.toHaveBeenCalled();
			},
		);

		it('lets a store login remove its own promotions', async () => {
			const promotions = service();
			const resolver = new PromotionResolver(promotions as any);

			await run(storeA, () =>
				resolver.removePromotionsByIds(undefined, {
					ids: ['p-a1', 'p-a2', 'p-gone'],
				}),
			);
			expect(promotions.removeMultipleByIds).toHaveBeenCalledWith([
				'p-a1',
				'p-a2',
			]);
		});

		it('lets an admin remove the promotions of every store', async () => {
			const promotions = service();
			const resolver = new PromotionResolver(promotions as any);

			await run(staffAdmin, () =>
				resolver.removePromotionsByIds(undefined, {
					ids: ['p-a1', 'p-b1'],
				}),
			);
			expect(promotions.removeMultipleByIds).toHaveBeenCalledWith([
				'p-a1',
				'p-b1',
			]);
		});
	});
});
