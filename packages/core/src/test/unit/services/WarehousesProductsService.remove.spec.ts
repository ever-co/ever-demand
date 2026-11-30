import 'reflect-metadata';
import { of } from 'rxjs';
import { Types } from 'mongoose';

// How remove() writes: the warehouse service (and its mongoose model) is a
// stub that records the writes. The e2e suite runs the same calls against
// MongoDB (test/e2e/store-products-remove.e2e-spec.ts).
jest.mock('@pyro/io', () => ({
	asyncListener: () => () => undefined,
	observableListener: () => () => undefined,
	routerName: () => () => undefined,
	serialization: () => () => undefined,
}));
jest.mock('../../../helpers/Log', () => ({
	createEverLogger: () => ({ info: jest.fn(), error: jest.fn() }),
}));
jest.mock('../../../services/warehouses/WarehousesService', () => ({
	WarehousesService: class {},
}));

import WarehouseProduct from '@modules/server.common/entities/WarehouseProduct';
import { WarehousesProductsService } from '../../../services/warehouses/WarehousesProductsService';

const STORE_ID = new Types.ObjectId().toHexString();
const KEPT_ID = new Types.ObjectId().toHexString();
const REMOVED_ID = new Types.ObjectId().toHexString();
const OTHER_REMOVED_ID = new Types.ObjectId().toHexString();

/** A warehouse product as the store holds it, with the product populated. */
function warehouseProduct(productId: string, count: number, soldCount = 0) {
	return new WarehouseProduct({
		_id: new Types.ObjectId().toHexString(),
		price: 1500,
		initialPrice: 1800,
		count,
		soldCount,
		isManufacturing: true,
		isCarrierRequired: true,
		isDeliveryRequired: true,
		isProductAvailable: true,
		product: {
			_id: productId,
			title: [{ locale: 'en-US', value: 'Pizza' }],
			description: [],
			details: [],
			images: [],
			categories: [],
		},
	} as any);
}

describe('WarehousesProductsService.remove (regression: removing a product wrote back every product of an old read)', () => {
	let warehousesService: {
		get: jest.Mock;
		getCurrent: jest.Mock;
		throwIfNotExists: jest.Mock;
		updateOne: jest.Mock;
		updateMultiple: jest.Mock;
		update: jest.Mock;
		_save: jest.Mock;
	};
	let service: WarehousesProductsService;

	beforeEach(() => {
		// the store as the service reads it, and as it is after the $pull
		const before = {
			id: STORE_ID,
			isDeleted: false,
			products: [
				warehouseProduct(KEPT_ID, 8, 2),
				warehouseProduct(REMOVED_ID, 5),
				warehouseProduct(OTHER_REMOVED_ID, 3),
			],
		};
		const after = { ...before, products: [before.products[0]] };

		warehousesService = {
			get: jest.fn(() => of(after)),
			getCurrent: jest.fn(async () => after),
			throwIfNotExists: jest.fn().mockResolvedValue(undefined),
			updateOne: jest.fn(async () => after),
			updateMultiple: jest.fn(async () => [after]),
			update: jest.fn(async () => after),
			_save: jest.fn(async () => after),
		};

		service = new WarehousesProductsService(warehousesService as any);
	});

	it('removes the products with one $pull by product id on the store, and writes no products array', async () => {
		await service.remove(STORE_ID, [REMOVED_ID, OTHER_REMOVED_ID]);

		// no read-modify-write of the whole store
		expect(warehousesService._save).not.toHaveBeenCalled();
		expect(warehousesService.update).not.toHaveBeenCalled();
		expect(warehousesService.updateMultiple).not.toHaveBeenCalled();

		expect(warehousesService.updateOne).toHaveBeenCalledTimes(1);
		const [findObj, updateObj] = warehousesService.updateOne.mock.calls[0];

		// the store, while it is not deleted
		expect(findObj).toEqual({
			_id: new Types.ObjectId(STORE_ID),
			isDeleted: { $eq: false },
		});

		// only the $pull: no `products` array, no other field
		expect(Object.keys(updateObj)).toEqual(['$pull']);
		expect(Object.keys(updateObj.$pull)).toEqual(['products']);

		const ids = updateObj.$pull.products.product.$in;
		expect(ids).toHaveLength(2);
		for (const id of ids) {
			// ObjectIds: a string would never match the stored refs in a $pull
			expect(id).toBeInstanceOf(Types.ObjectId);
		}
		expect(ids.map(String)).toEqual([REMOVED_ID, OTHER_REMOVED_ID]);
	});

	it("returns the store's products after the write", async () => {
		const products = await service.remove(STORE_ID, [
			REMOVED_ID,
			OTHER_REMOVED_ID,
		]);

		expect(products.map((p) => p.productId)).toEqual([KEPT_ID]);
		expect(products[0].count).toBe(8);
		expect(products[0].soldCount).toBe(2);
	});

	it.each([
		['not an ObjectId', ['not-an-id']],
		['one bad id among good ones', [REMOVED_ID, 'not-an-id']],
		['an object', [{ $ne: null }]],
	])(
		'refuses a bad product id (%s) before any write',
		async (_name, productsIds) => {
			await expect(
				service.remove(STORE_ID, productsIds as any),
			).rejects.toThrow(/There is no product with the id/);

			expect(warehousesService.updateOne).not.toHaveBeenCalled();
			expect(warehousesService._save).not.toHaveBeenCalled();
		},
	);

	it('refuses a list of ids that is not an array before any write', async () => {
		await expect(
			service.remove(STORE_ID, REMOVED_ID as any),
		).rejects.toThrow(/products ids/);

		expect(warehousesService.updateOne).not.toHaveBeenCalled();
		expect(warehousesService._save).not.toHaveBeenCalled();
	});

	it('refuses a bad store id before any write', async () => {
		await expect(
			service.remove('not-a-store-id', [REMOVED_ID]),
		).rejects.toThrow('There is no warehouse with the id not-a-store-id!');

		expect(warehousesService.updateOne).not.toHaveBeenCalled();
		expect(warehousesService._save).not.toHaveBeenCalled();
	});

	it('throws when the write matched no store (missing or deleted)', async () => {
		warehousesService.updateOne.mockResolvedValue(null);

		await expect(service.remove(STORE_ID, [REMOVED_ID])).rejects.toThrow(
			`There is no warehouse with the id ${STORE_ID}!`,
		);
	});
});
