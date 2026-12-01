import 'reflect-metadata';
import { Types } from 'mongoose';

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

import { WarehousesProductsService } from '../../../services/warehouses/WarehousesProductsService';
import {
	assertValidStockChange,
	MAX_STOCK_CHANGE,
} from '../../../services/warehouses/stockChange';

const STORE_ID = new Types.ObjectId().toHexString();
const PRODUCT_ID = new Types.ObjectId().toHexString();

describe('assertValidStockChange', () => {
	it('keeps accepting whole numbers from 0 to the upper bound', () => {
		// 1,010,000 and 5,000,000: an order line grown by many addProducts
		// calls (10,000 each), which a cancel or a line removal must be able to
		// put back into stock and lower the sold count of
		for (const count of [
			0,
			1,
			2,
			250,
			1010000,
			5000000,
			MAX_STOCK_CHANGE,
		]) {
			expect(() => assertValidStockChange(count)).not.toThrow();
		}
	});

	it('rejects negative, fractional, non-finite and non-number quantities', () => {
		for (const count of [
			-1,
			-1000,
			0.5,
			NaN,
			Infinity,
			-Infinity,
			MAX_STOCK_CHANGE + 1,
			2 ** 60,
			'3',
			null,
			undefined,
			{},
		]) {
			expect(() => assertValidStockChange(count)).toThrow(/Invalid quantity/);
		}
	});
});

describe('WarehousesProductsService refuses an invalid quantity before any write', () => {
	const methods = [
		'decreaseCount',
		'increaseCount',
		'decreaseSoldCount',
		'increaseSoldCount',
	] as const;

	it.each(methods)('%s(-5) would otherwise change the wrong way', async (method) => {
		const warehousesService = {
			updateOne: jest.fn(),
			getCurrent: jest.fn(),
		};
		const service = new WarehousesProductsService(warehousesService as any);

		await expect(service[method](STORE_ID, PRODUCT_ID, -5)).rejects.toThrow(
			/Invalid quantity/
		);
		await expect(service[method](STORE_ID, PRODUCT_ID, NaN)).rejects.toThrow(
			/Invalid quantity/
		);
		await expect(service[method](STORE_ID, PRODUCT_ID, 1.5)).rejects.toThrow(
			/Invalid quantity/
		);

		expect(warehousesService.updateOne).not.toHaveBeenCalled();
		expect(warehousesService.getCurrent).not.toHaveBeenCalled();
	});

	// the counter each method writes, and the sign of its change
	const writes = {
		increaseCount: ['products.$.count', 1],
		increaseSoldCount: ['products.$.soldCount', 1],
		decreaseCount: ['products.$.count', -1],
		decreaseSoldCount: ['products.$.soldCount', -1],
	} as const;

	it.each(methods)(
		'%s of 0 and of 2 still reaches the write, with the right sign',
		async (method) => {
			const [path, sign] = writes[method];

			for (const count of [0, 2]) {
				const warehousesService = {
					updateOne: jest.fn().mockResolvedValue({
						products: [{ productId: PRODUCT_ID }],
					}),
					getCurrent: jest.fn(),
				};
				const service = new WarehousesProductsService(
					warehousesService as any
				);

				await service[method](STORE_ID, PRODUCT_ID, count);

				expect(warehousesService.updateOne).toHaveBeenCalledTimes(1);
				const [, update] = warehousesService.updateOne.mock.calls[0];
				// 0 is written as -0 by a decrease: compare the amounts
				expect(Object.keys(update.$inc)).toEqual([path]);
				expect(update.$inc[path] + 0).toBe(sign * count + 0);
			}
		}
	);
});
