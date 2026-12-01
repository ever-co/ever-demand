import 'reflect-metadata';

// Keep the heavy service graph (mongoose models, env, router wiring) out of
// this unit test: removeUserOrders runs against a stub orders model.
jest.mock('../../../services/warehouses', () => ({
	WarehousesOrdersService: class {},
	getStoreOrdersFingObj: () => ({}),
}));
jest.mock('../../../services/orders', () => ({ OrdersService: class {} }));

import { WarehouseOrdersResolver } from '../../../graphql/warehouses-orders/warehouses-orders.resolver';

/**
 * removeUserOrders reads its `userId` as an ObjectId. One that is not 24 hex
 * characters made `new ObjectId(userId)` throw a BSON error; now the call is
 * refused with a clear error before any write (T-3045).
 */
describe('WarehouseOrdersResolver.removeUserOrders: the customer id (T-3045)', () => {
	const STORE_ID = '00000000000000000000000a';
	const USER_ID = '5f1a2b3c4d5e6f7a8b9c0d1e';
	let updateMany: jest.Mock;
	let resolver: WarehouseOrdersResolver;

	beforeEach(() => {
		updateMany = jest.fn(() => ({
			exec: async () => ({ matchedCount: 1, modifiedCount: 1 }),
		}));
		const orders = { Model: { updateMany } } as any;
		resolver = new WarehouseOrdersResolver({} as any, orders);
	});

	it.each([
		['abc'],
		// 12 characters: ObjectId.isValid() takes them as 12 raw bytes
		['abcdefghijkl'],
		['5f1a2b3c4d5e6f7a8b9c0d1z'],
		['5f1a2b3c4d5e6f7a8b9c0d1e0'],
		[''],
	])("refuses the user id '%s' and soft-deletes nothing", async (userId) => {
		await expect(
			resolver.removeUserOrders(undefined, { storeId: STORE_ID, userId }),
		).rejects.toThrow(
			new Error(
				`Invalid user id '${userId}': expected a 24-character hex ObjectId string`,
			),
		);

		expect(updateMany).not.toHaveBeenCalled();
	});

	it("soft-deletes the store's orders of a customer with a valid id", async () => {
		await expect(
			resolver.removeUserOrders(undefined, {
				storeId: STORE_ID,
				userId: USER_ID,
			}),
		).resolves.toEqual({ number: 1, modified: 1 });

		expect(updateMany).toHaveBeenCalledTimes(1);
		const [filter, update] = updateMany.mock.calls[0];
		expect(String(filter['user._id'])).toBe(USER_ID);
		expect(filter.warehouse).toBe(STORE_ID);
		expect(filter.isDeleted).toBe(false);
		expect(update).toEqual({ isDeleted: true });
	});
});
