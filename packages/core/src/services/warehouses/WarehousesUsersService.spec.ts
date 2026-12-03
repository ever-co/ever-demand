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
const mockUserFind = jest.fn();
jest.mock('@pyro/db-server/model', () => ({
	getModel: () => ({ find: mockUserFind }),
}));
jest.mock('../orders', () => ({ OrdersService: class {} }));
jest.mock('./WarehousesOrdersService', () => ({
	WarehousesOrdersService: class {},
}));
jest.mock('./WarehousesService', () => ({ WarehousesService: class {} }));

import { NEVER, Subject } from 'rxjs';
import User from '@modules/server.common/entities/User';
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
		mockUserFind.mockReset();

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

	describe('the customers list', () => {
		const idA = '0000000000000000000000a1';
		const idB = '0000000000000000000000b2';

		/** orders hold the customer ids, the users collection the customers */
		function stubReads(orderUserIds: string[], users: object[]) {
			distinct.mockReturnValue({ exec: async () => orderUserIds });
			mockUserFind.mockReturnValue({
				lean: () => ({ exec: async () => users }),
			});
			getExistence.mockReturnValue(NEVER);
			throwIfNotExists.mockResolvedValue(undefined);
		}

		it("lists the store's customers as User objects, for the store and for an admin", async () => {
			stubReads(
				[idA, idB],
				[
					{ _id: idA, firstName: 'Ann' },
					{ _id: idB, firstName: 'Bob' },
				],
			);

			for (const [actor, id] of [
				[storeA, 'storeA'],
				[admin, 'storeB'],
			] as const) {
				const users = await as(actor, () => service.getPromise(id));

				expect(users.every((u) => u instanceof User)).toBe(true);
				expect(users.map((u) => u.id)).toEqual([idA, idB]);
				expect(users.map((u) => u.firstName)).toEqual(['Ann', 'Bob']);
			}

			expect(distinct).toHaveBeenLastCalledWith('user._id', {
				warehouse: 'storeB',
				isDeleted: { $eq: false },
			});
			expect(mockUserFind).toHaveBeenLastCalledWith({
				_id: { $in: [idA, idB] },
				isDeleted: { $eq: false },
			});
		});

		it('does not drop an order change that arrives while a read is pending', async () => {
			const events = new Subject<unknown>();
			getExistence.mockReturnValue(events);

			// the first read is slow and sees A only; the second sees A and B
			let release!: () => void;
			const slow = new Promise<string[]>((resolve) => {
				release = () => resolve([idA]);
			});
			distinct
				.mockReturnValueOnce({ exec: () => slow })
				.mockReturnValue({ exec: async () => [idA, idB] });
			mockUserFind.mockImplementation((filter: any) => ({
				lean: () => ({
					exec: async () =>
						filter._id.$in.map((_id: string) => ({ _id })),
				}),
			}));

			const emitted: string[][] = [];
			const subscription = as(admin, () => service.get('storeA')).subscribe(
				(users) => emitted.push(users.map((u) => u.id)),
			);

			// B orders while the first read is still pending
			events.next({});
			release();
			await new Promise((resolve) => setTimeout(resolve, 10));
			subscription.unsubscribe();

			expect(emitted[emitted.length - 1]).toEqual([idA, idB]);
		});

		it('lists nothing, without reading the users, for a store without orders', async () => {
			stubReads([], []);

			await expect(
				as(storeA, () => service.getPromise('storeA')),
			).resolves.toEqual([]);

			expect(mockUserFind).not.toHaveBeenCalled();
		});
	});
});
