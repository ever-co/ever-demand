const exists = jest.fn();

jest.mock('@pyro/db-server/model', () => ({
	getModel: () => ({ exists }),
}));

import { TenantContext } from '../tenant/tenant-context';
import type { TenantCtx } from '../tenant/tenant-context';
import { assertStoreCustomer, storeOfLogin } from './storeCustomer';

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
