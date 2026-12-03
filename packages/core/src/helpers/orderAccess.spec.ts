const assertStoreMayOrderFor = jest.fn();

jest.mock('./storeCustomer', () => ({
	assertStoreMayOrderFor: (...args: unknown[]) =>
		assertStoreMayOrderFor(...args),
}));

import { TenantContext } from '../tenant/tenant-context';
import type { TenantCtx } from '../tenant/tenant-context';
import {
	assertMayCreateOrder,
	assertOrderAccess,
	ORDER_CUSTOMER_ONLY,
	ORDER_NOT_ALLOWED_MESSAGE,
	ORDER_PARTIES,
	ORDER_READERS,
} from './orderAccess';

/**
 * Who may act on an order: its customer, its store, its assigned carrier
 * (reads only), an admin (T-3089).
 */
describe('orderAccess', () => {
	const t = '0000000000000000000000aa';
	const as = <R>(actor: TenantCtx['actor'], fn: () => R) =>
		TenantContext.run({ tenantId: t, actor }, fn);

	const customerA = { id: 'customerA', role: 'user' } as const;
	const customerB = { id: 'customerB', role: 'user' } as const;
	const storeS1 = { id: 'storeS1', role: 'warehouse' } as const;
	const storeS2 = { id: 'storeS2', role: 'warehouse' } as const;
	const carrierC1 = { id: 'carrierC1', role: 'carrier' } as const;
	const carrierC2 = { id: 'carrierC2', role: 'carrier' } as const;
	const admin = { id: 'a', role: 'admin', tenantRole: 'staff' } as const;

	/** customer A's order at store S1, carried by C1 (the Order entity's getters) */
	const order = {
		user: { id: 'customerA' },
		warehouseId: 'storeS1',
		carrierId: 'carrierC1',
	};

	beforeEach(() => {
		assertStoreMayOrderFor.mockReset();
	});

	describe('assertOrderAccess', () => {
		const allowed = (actor: TenantCtx['actor'], parties = ORDER_READERS) =>
			as(actor, () => {
				try {
					assertOrderAccess(order, parties);
					return true;
				} catch (err: any) {
					expect(err.message).toBe(ORDER_NOT_ALLOWED_MESSAGE);
					return false;
				}
			});

		it('reads: the customer, the store and the assigned carrier of the order, and admins', () => {
			for (const actor of [customerA, storeS1, carrierC1, admin]) {
				expect([actor.role, allowed(actor)]).toEqual([actor.role, true]);
			}
		});

		it('reads: not another customer, another store or another carrier', () => {
			for (const actor of [customerB, storeS2, carrierC2]) {
				expect([actor.role, allowed(actor)]).toEqual([actor.role, false]);
			}
		});

		it('changes: the customer, the store and admins, never the carrier', () => {
			expect(allowed(customerA, ORDER_PARTIES)).toBe(true);
			expect(allowed(storeS1, ORDER_PARTIES)).toBe(true);
			expect(allowed(admin, ORDER_PARTIES)).toBe(true);
			expect(allowed(carrierC1, ORDER_PARTIES)).toBe(false);
			expect(allowed(customerB, ORDER_PARTIES)).toBe(false);
			expect(allowed(storeS2, ORDER_PARTIES)).toBe(false);
		});

		it('pays and confirms: the customer and admins only, not even its store', () => {
			expect(allowed(customerA, ORDER_CUSTOMER_ONLY)).toBe(true);
			expect(allowed(admin, ORDER_CUSTOMER_ONLY)).toBe(true);
			expect(allowed(storeS1, ORDER_CUSTOMER_ONLY)).toBe(false);
			expect(allowed(carrierC1, ORDER_CUSTOMER_ONLY)).toBe(false);
			expect(allowed(customerB, ORDER_CUSTOMER_ONLY)).toBe(false);
		});

		it('reads the customer from `_id` too, and refuses an order without a customer, store or carrier', () => {
			as(customerA, () =>
				expect(() =>
					assertOrderAccess({ user: { _id: 'customerA' } }, ORDER_PARTIES),
				).not.toThrow(),
			);
			as(customerA, () =>
				expect(() => assertOrderAccess({ user: null }, ORDER_PARTIES)).toThrow(
					ORDER_NOT_ALLOWED_MESSAGE,
				),
			);
			as(carrierC1, () =>
				expect(() =>
					assertOrderAccess({ carrierId: null }, ORDER_READERS),
				).toThrow(ORDER_NOT_ALLOWED_MESSAGE),
			);
		});

		it('does not take a value that only prints as the id of the login', () => {
			as(customerA, () =>
				expect(() =>
					assertOrderAccess({ user: { id: ['customerA'] } }, ORDER_PARTIES),
				).toThrow(ORDER_NOT_ALLOWED_MESSAGE),
			);
			as(storeS1, () =>
				expect(() =>
					assertOrderAccess({ warehouseId: ['storeS1'] }, ORDER_PARTIES),
				).toThrow(ORDER_NOT_ALLOWED_MESSAGE),
			);
		});

		it('answers an order that is not there like the order of somebody else, for every login but admins', () => {
			for (const actor of [customerA, storeS1, carrierC1]) {
				as(actor, () =>
					expect(() => assertOrderAccess(null, ORDER_READERS)).toThrow(
						ORDER_NOT_ALLOWED_MESSAGE,
					),
				);
			}

			as(admin, () =>
				expect(() => assertOrderAccess(null, ORDER_READERS)).not.toThrow(),
			);
		});

		it('leaves the server own calls (no login) alone', () => {
			expect(() => assertOrderAccess(order, ORDER_CUSTOMER_ONLY)).not.toThrow();
			expect(() => assertOrderAccess(null, ORDER_CUSTOMER_ONLY)).not.toThrow();
			as(undefined, () =>
				expect(() => assertOrderAccess(order, ORDER_PARTIES)).not.toThrow(),
			);
		});
	});

	describe('assertMayCreateOrder', () => {
		it('lets a customer login order for itself, never for another customer', async () => {
			await as(customerA, () =>
				expect(assertMayCreateOrder('customerA', 'storeS1')).resolves.toBeUndefined(),
			);
			await as(customerA, () =>
				expect(assertMayCreateOrder('customerB', 'storeS1')).rejects.toThrow(
					/Not allowed/,
				),
			);
			expect(assertStoreMayOrderFor).not.toHaveBeenCalled();
		});

		it('lets a store login order at its own store for a customer the store may order for', async () => {
			assertStoreMayOrderFor.mockResolvedValue(undefined);

			await as(storeS1, () =>
				expect(assertMayCreateOrder('customerA', 'storeS1')).resolves.toBeUndefined(),
			);
			expect(assertStoreMayOrderFor).toHaveBeenCalledWith('customerA', 'storeS1');
		});

		it('refuses a store login at another store, without a customer lookup', async () => {
			for (const warehouseId of ['storeS2', undefined, ['storeS1']]) {
				await as(storeS1, () =>
					expect(assertMayCreateOrder('customerA', warehouseId)).rejects.toThrow(
						/Not allowed: this is not your store/,
					),
				);
			}

			expect(assertStoreMayOrderFor).not.toHaveBeenCalled();
		});

		it('refuses a store login for a customer that is not its own', async () => {
			assertStoreMayOrderFor.mockRejectedValue(
				new Error('Not allowed: this customer has no order at your store'),
			);

			await as(storeS1, () =>
				expect(assertMayCreateOrder('customerB', 'storeS1')).rejects.toThrow(
					/Not allowed/,
				),
			);
		});

		it('refuses a carrier login', async () => {
			await as(carrierC1, () =>
				expect(assertMayCreateOrder('customerA', 'storeS1')).rejects.toThrow(
					/Not allowed/,
				),
			);
		});

		it('leaves admins and the server own calls alone', async () => {
			await as(admin, () =>
				expect(assertMayCreateOrder('customerB', 'storeS2')).resolves.toBeUndefined(),
			);
			await expect(
				assertMayCreateOrder('customerB', 'storeS2'),
			).resolves.toBeUndefined();
			expect(assertStoreMayOrderFor).not.toHaveBeenCalled();
		});
	});
});
