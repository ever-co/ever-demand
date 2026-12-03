import 'reflect-metadata';

// Only the ownership check of the two listeners is exercised, against stub services.
jest.mock('@pyro/io', () => ({
	observableListener: () => () => undefined,
	asyncListener: () => () => undefined,
	routerName: () => () => undefined,
}));
jest.mock('../../helpers/Log', () => ({
	createEverLogger: () => ({}),
}));
jest.mock('@pyro/db-server/model', () => ({ getModel: () => ({}) }));
jest.mock('../orders', () => ({ OrdersService: class {} }));
jest.mock('./WarehousesOrdersService', () => ({
	WarehousesOrdersService: class {},
}));
jest.mock('./WarehousesService', () => ({ WarehousesService: class {} }));

import { TenantContext } from '../../tenant/tenant-context';
import type { TenantCtx } from '../../tenant/tenant-context';
import { WarehousesUsersService } from './WarehousesUsersService';

/** warehouse-users.get / getPromise: a store login lists its own store's customers only (T-3096). */
describe('WarehousesUsersService store ownership', () => {
	const tenantId = '0000000000000000000000aa';
	const as = <R>(actor: TenantCtx['actor'], fn: () => R) =>
		TenantContext.run({ tenantId, actor }, fn);
	const storeA = { id: 'storeA', role: 'warehouse' } as const;
	const admin = { id: 'a', role: 'admin', tenantRole: 'owner' } as const;

	let getExistence: jest.Mock;
	let distinct: jest.Mock;
	let throwIfNotExists: jest.Mock;
	let service: WarehousesUsersService;

	beforeEach(() => {
		getExistence = jest.fn();
		distinct = jest.fn();
		// stops the call right after the ownership check, with its own message
		throwIfNotExists = jest.fn(async () => {
			throw Error('store lookup reached');
		});

		service = new WarehousesUsersService(
			{ getExistence } as any,
			{ Model: { distinct } } as any,
			{ throwIfNotExists } as any,
		);
	});

	it("refuses a store login on another store's id with the answer for a missing store, without reading anything", async () => {
		const message = "Store with id 'storeB' does not exists!";

		await expect(
			as(storeA, () => service.getPromise('storeB')),
		).rejects.toThrow(message);

		// the observable listener errors on subscription, before any query
		await expect(
			as(storeA, () => service.get('storeB')).toPromise(),
		).rejects.toThrow(message);

		expect(throwIfNotExists).not.toHaveBeenCalled();
		expect(getExistence).not.toHaveBeenCalled();
		expect(distinct).not.toHaveBeenCalled();
	});

	it('refuses a store login on an id that is not its own plain string', async () => {
		for (const id of [
			undefined,
			null,
			['storeA'],
			{ $ne: null },
		] as any[]) {
			await expect(
				as(storeA, () => service.getPromise(id)),
			).rejects.toThrow(/does not exists/);
		}

		expect(throwIfNotExists).not.toHaveBeenCalled();
	});

	it('lets a store login reach its own store, and an admin any store', async () => {
		// passing the ownership check shows as the store lookup being reached
		await expect(
			as(storeA, () => service.getPromise('storeA')),
		).rejects.toThrow('store lookup reached');
		expect(throwIfNotExists).toHaveBeenLastCalledWith('storeA');

		await expect(
			as(admin, () => service.getPromise('storeB')),
		).rejects.toThrow('store lookup reached');
		expect(throwIfNotExists).toHaveBeenLastCalledWith('storeB');
	});
});
