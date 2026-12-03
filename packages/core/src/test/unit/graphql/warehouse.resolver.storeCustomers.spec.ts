import 'reflect-metadata';
import { of } from 'rxjs';

// Keep the heavy service graph out of this unit test (see the sibling spec).
jest.mock('../../../services/warehouses', () => ({
	WarehousesCarriersService: class {},
	WarehousesOrdersService: class {},
	WarehousesService: class {},
	WarehousesUsersService: class {},
	WarehousesProductsService: class {},
}));
jest.mock('../../../services/devices', () => ({ DevicesService: class {} }));
jest.mock('../../../services/orders', () => ({ OrdersService: class {} }));
jest.mock('../../../services/users', () => ({ UsersService: class {} }));
jest.mock('../../../services/geo-locations', () => ({
	GeoLocationsWarehousesService: class {},
}));
jest.mock('@pyro/db-server/model', () => ({ getModel: () => ({}) }));

import { WarehouseResolver } from '../../../graphql/warehouses/warehouse.resolver';
import { TenantContext } from '../../../tenant/tenant-context';
import type { TenantCtx } from '../../../tenant/tenant-context';

/** getStoreCustomers / countStoreCustomers: a store login passes its own store id only (T-3096). */
describe('WarehouseResolver store customers', () => {
	const tenantId = '0000000000000000000000aa';
	const as = <R>(actor: TenantCtx['actor'], fn: () => R) =>
		TenantContext.run({ tenantId, actor }, fn);
	const storeA = { id: 'storeA', role: 'warehouse' } as const;
	const admin = { id: 'a', role: 'admin', tenantRole: 'owner' } as const;

	let getPromise: jest.Mock;
	let getOrders: jest.Mock;
	let resolver: WarehouseResolver;

	beforeEach(() => {
		getPromise = jest.fn(async () => [{ id: 'c1' }]);
		getOrders = jest.fn(() =>
			of([
				{ user: { _id: 'c1' } },
				{ user: { _id: 'c1' } },
				{ user: { _id: 'c2' } },
			]),
		);

		resolver = new WarehouseResolver(
			{} as any,
			{} as any,
			{ get: getOrders } as any,
			{ getPromise } as any,
			{} as any,
			{} as any,
			{} as any,
			{} as any,
			{} as any,
		);
	});

	it('lists the customers of its own store for a store login, and for an admin on any store', async () => {
		await expect(
			as(storeA, () =>
				resolver.getStoreCustomers(undefined, { storeId: 'storeA' }),
			),
		).resolves.toEqual([{ id: 'c1' }]);
		expect(getPromise).toHaveBeenCalledWith('storeA');

		await as(admin, () =>
			resolver.getStoreCustomers(undefined, { storeId: 'storeB' }),
		);
		expect(getPromise).toHaveBeenLastCalledWith('storeB');
	});

	it("refuses a store login on another store's customers, without reading them", async () => {
		await expect(
			as(storeA, () =>
				resolver.getStoreCustomers(undefined, { storeId: 'storeB' }),
			),
		).rejects.toThrow("Store with id 'storeB' does not exists!");

		expect(getPromise).not.toHaveBeenCalled();
	});

	it('counts the distinct customers of its own store for a store login, and for an admin on any store', async () => {
		await expect(
			as(storeA, () =>
				resolver.countStoreCustomers(undefined, { storeId: 'storeA' }),
			),
		).resolves.toBe(2);

		await expect(
			as(admin, () =>
				resolver.countStoreCustomers(undefined, { storeId: 'storeB' }),
			),
		).resolves.toBe(2);
		expect(getOrders).toHaveBeenLastCalledWith('storeB');
	});

	it("refuses a store login on another store's customer count, without reading orders", async () => {
		await expect(
			as(storeA, () =>
				resolver.countStoreCustomers(undefined, { storeId: 'storeB' }),
			),
		).rejects.toThrow("Store with id 'storeB' does not exists!");

		expect(getOrders).not.toHaveBeenCalled();
	});
});
