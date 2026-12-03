const exists = jest.fn();
const distinct = jest.fn();

jest.mock('@pyro/db-server/model', () => ({
	getModel: () => ({ exists, distinct }),
}));

import { TenantContext } from '../tenant/tenant-context';
import type { TenantCtx } from '../tenant/tenant-context';
import {
	assertOwnStore,
	assertStoreCustomer,
	assertStoreMayOrderFor,
	storeCustomerIds,
	storeOfLogin,
	WALK_IN_WINDOW_MS,
} from './storeCustomer';

/** Store logins on customer records: their own store's customers only (T-3084). */
describe('assertStoreCustomer / storeOfLogin', () => {
	const t = '0000000000000000000000aa';
	const customer = '0000000000000000000000c1';
	const as = <R>(actor: TenantCtx['actor'], fn: () => R) =>
		TenantContext.run({ tenantId: t, actor }, fn);
	const store = { id: 'storeA', role: 'warehouse' } as const;

	beforeEach(() => {
		exists.mockReset();
	});

	it('lets a store login work on a customer with an order at its store', async () => {
		exists.mockReturnValue({ exec: async () => ({ _id: 'o1' }) });

		await as(store, () =>
			expect(assertStoreCustomer(customer)).resolves.toBeUndefined(),
		);

		const [filter] = exists.mock.calls[0];
		expect(String(filter['user._id'])).toBe(customer);
		expect(filter.warehouse).toBe('storeA');
		expect(filter.isDeleted).toEqual({ $eq: false });
	});

	it('refuses a store login on a customer without an order at its store', async () => {
		exists.mockReturnValue({ exec: async () => null });

		await as(store, () =>
			expect(assertStoreCustomer(customer)).rejects.toThrow(
				/Not allowed/,
			),
		);
	});

	it('refuses a store login on an id that is not a plain ObjectId, without a query', async () => {
		for (const id of [undefined, null, ['x'], { $ne: null }, 'not-an-id']) {
			await as(store, () =>
				expect(assertStoreCustomer(id)).rejects.toThrow(/Not allowed/),
			);
		}

		expect(exists).not.toHaveBeenCalled();
	});

	it('leaves admins, customers, carriers and the server alone', async () => {
		for (const actor of [
			{ id: 'a', role: 'admin', tenantRole: 'staff' },
			{ id: customer, role: 'user' },
			{ id: 'c', role: 'carrier' },
			undefined,
		] as TenantCtx['actor'][]) {
			await as(actor, () =>
				expect(assertStoreCustomer('x')).resolves.toBeUndefined(),
			);
			expect(as(actor, () => storeOfLogin())).toBeUndefined();
		}

		await expect(assertStoreCustomer('x')).resolves.toBeUndefined();
		expect(exists).not.toHaveBeenCalled();
	});

	it('names the store of a store login', () => {
		expect(as(store, () => storeOfLogin())).toBe('storeA');
	});
});

/** A store login passes its own store id only to the store-scoped customer lists (T-3096). */
describe('assertOwnStore', () => {
	const t = '0000000000000000000000aa';
	const as = <R>(actor: TenantCtx['actor'], fn: () => R) =>
		TenantContext.run({ tenantId: t, actor }, fn);
	const store = { id: 'storeA', role: 'warehouse' } as const;

	it('lets a store login pass its own store id', () => {
		expect(() => as(store, () => assertOwnStore('storeA'))).not.toThrow();
	});

	it("refuses a store login on another store's id, with the answer for a missing store", () => {
		expect(() => as(store, () => assertOwnStore('storeB'))).toThrow(
			"Store with id 'storeB' does not exists!",
		);
	});

	it('refuses a store login on a missing id or an id that is not a plain string', () => {
		for (const id of [undefined, null, ['storeA'], { $ne: null }, 5, '']) {
			expect(() => as(store, () => assertOwnStore(id))).toThrow(
				/does not exists/,
			);
		}
	});

	it('leaves admins, customers, carriers and the server alone', () => {
		for (const actor of [
			{ id: 'a', role: 'admin', tenantRole: 'staff' },
			{ id: 'c1', role: 'user' },
			{ id: 'c', role: 'carrier' },
			undefined,
		] as TenantCtx['actor'][]) {
			expect(() =>
				as(actor, () => assertOwnStore('storeB')),
			).not.toThrow();
		}

		expect(() => assertOwnStore('storeB')).not.toThrow();
	});
});

/** A store orders for its own customers, and for a customer just registered (T-3089). */
describe('assertStoreMayOrderFor / storeCustomerIds', () => {
	const customer = '0000000000000000000000c1';
	const found = { exec: async () => ({ _id: 'x' }) };
	const none = { exec: async () => null };

	beforeEach(() => {
		exists.mockReset();
		distinct.mockReset();
	});

	it('lets a store order for a customer with an order at the store, without the walk-in lookups', async () => {
		exists.mockReturnValueOnce(found);

		await expect(
			assertStoreMayOrderFor(customer, 'storeA'),
		).resolves.toBeUndefined();

		expect(exists).toHaveBeenCalledTimes(1);
		expect(exists.mock.calls[0][0].warehouse).toBe('storeA');
	});

	it('lets a store order for a customer that registered within the window and has no order at all', async () => {
		const before = Date.now();
		exists
			.mockReturnValueOnce(none) // no order at the store
			.mockReturnValueOnce(found) // registered recently
			.mockReturnValueOnce(none); // no order anywhere

		await expect(
			assertStoreMayOrderFor(customer, 'storeA'),
		).resolves.toBeUndefined();

		const recent = exists.mock.calls[1][0];
		expect(String(recent._id)).toBe(customer);
		expect(recent.isDeleted).toEqual({ $eq: false });
		expect(recent._createdAt.$gte.getTime()).toBeGreaterThanOrEqual(
			before - WALK_IN_WINDOW_MS,
		);
		expect(recent._createdAt.$gte.getTime()).toBeLessThanOrEqual(
			Date.now() - WALK_IN_WINDOW_MS + 1000,
		);

		const anyOrder = exists.mock.calls[2][0];
		expect(String(anyOrder['user._id'])).toBe(customer);
		// no store in the filter: an order at any store counts
		expect(anyOrder.warehouse).toBeUndefined();
	});

	it('refuses a customer of another store: registered long ago, or with an order elsewhere', async () => {
		// registered before the window
		exists.mockReturnValueOnce(none).mockReturnValueOnce(none);
		await expect(assertStoreMayOrderFor(customer, 'storeA')).rejects.toThrow(
			/Not allowed/,
		);

		// registered recently, but ordered at another store
		exists
			.mockReturnValueOnce(none)
			.mockReturnValueOnce(found)
			.mockReturnValueOnce(found);
		await expect(assertStoreMayOrderFor(customer, 'storeA')).rejects.toThrow(
			/Not allowed/,
		);
	});

	it('refuses an id that is not a plain ObjectId, without a query', async () => {
		for (const id of [undefined, null, ['x'], { $ne: null }, 'not-an-id']) {
			await expect(assertStoreMayOrderFor(id, 'storeA')).rejects.toThrow(
				/Not allowed/,
			);
		}

		expect(exists).not.toHaveBeenCalled();
	});

	it("lists the ids of a store's customers from its orders that are not deleted", async () => {
		distinct.mockReturnValue({ exec: async () => ['u1', 'u2'] });

		await expect(storeCustomerIds('storeA')).resolves.toEqual(['u1', 'u2']);

		expect(distinct).toHaveBeenCalledWith('user._id', {
			warehouse: 'storeA',
			isDeleted: { $eq: false },
		});
	});
});
