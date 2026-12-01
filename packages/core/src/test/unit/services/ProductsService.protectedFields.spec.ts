import 'reflect-metadata';
import { of } from 'rxjs';

// Keep the heavy service graph (mongoose models, env, router wiring) out of
// this unit test: the DBService base is a stub that records what
// `update()` and `save()` would write.
const mockDb = {
	update: jest.fn(),
	get: jest.fn(),
};

jest.mock('@pyro/io', () => ({
	asyncListener: () => () => undefined,
	observableListener: () => () => undefined,
	routerName: () => () => undefined,
	serialization: () => () => undefined,
}));
jest.mock('@pyro/db-server', () => ({
	DBService: class {
		update(id, updateObject) {
			return mockDb.update(id, updateObject);
		}
		get(id) {
			return mockDb.get(id);
		}
	},
}));
jest.mock('../../../helpers/Log', () => ({
	createEverLogger: () => ({ info: jest.fn(), error: jest.fn() }),
}));

import { ProductsService } from '../../../services/products/ProductsService';

/**
 * product.update and product.save are open to every store login (the
 * catalog is shared by the stores of a tenant), but only an admin removes a
 * product (removeProductsByIds). A store login used to send
 * `{ isDeleted: true }` and remove any catalog product, or
 * `{ $unset: { images: 1 } }` and break the nearby product feed (T-3046).
 */
describe('ProductsService.update and save protected fields', () => {
	const productId = '0000000000000000000000p1';
	const title = [{ locale: 'en-US', value: 'New title' }];

	let service: ProductsService;

	beforeEach(() => {
		mockDb.update.mockReset();
		mockDb.update.mockImplementation(async (_id, obj) => obj);
		mockDb.get.mockReset();
		mockDb.get.mockReturnValue(of({ id: productId, isDeleted: false }));

		service = new ProductsService();
	});

	it('update() writes the title only: no isDeleted, no $ operator', async () => {
		await service.update(productId, {
			isDeleted: true,
			$unset: { images: 1 },
			title,
		} as any);

		expect(mockDb.update.mock.calls).toEqual([[productId, { title }]]);
	});

	it('update() does not write the timestamps, the tenant or the ids', async () => {
		await service.update(productId, {
			title,
			_id: '0000000000000000000000p2',
			id: '0000000000000000000000p2',
			tenantId: '0000000000000000000000aa',
			_createdAt: '2020-01-01T00:00:00.000Z',
			_updatedAt: '2020-01-01T00:00:00.000Z',
			$set: { isDeleted: true },
		} as any);

		expect(mockDb.update.mock.calls).toEqual([[productId, { title }]]);
	});

	it('save() with isDeleted true leaves the product not deleted', async () => {
		// a socket client's product, as the `serialization` of save() passes
		// it on: an object with the id of the stored product
		const product = {
			_id: productId,
			get id() {
				return productId;
			},
			title,
			images: [],
			isDeleted: true,
			$unset: { images: 1 },
		};

		await service.save(product as any);

		expect(mockDb.update.mock.calls).toEqual([
			[productId, { title, images: [] }],
		]);
	});

	it('save() of the GraphQL saveProduct input keeps the normal fields', async () => {
		// product.resolver.ts saveProduct sets `id` from `_id`
		await service.save({
			_id: productId,
			id: productId,
			title,
			description: [{ locale: 'en-US', value: 'Description' }],
			isProductAvailable: false,
			isDeleted: true,
		} as any);

		expect(mockDb.update.mock.calls).toEqual([
			[
				productId,
				{
					title,
					description: [{ locale: 'en-US', value: 'Description' }],
					isProductAvailable: false,
				},
			],
		]);
	});

	it('still refuses a removed product', async () => {
		mockDb.get.mockReturnValue(of({ id: productId, isDeleted: true }));

		await expect(
			service.update(productId, { title } as any),
		).rejects.toThrow(`Product with id '${productId}' does not exists!`);
		expect(mockDb.update).not.toHaveBeenCalled();
	});
});
