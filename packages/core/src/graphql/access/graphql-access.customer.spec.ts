jest.mock('../../tenant/tenant-directory', () => ({
	tenantDirectory: { getDefaultTenantId: () => 'platform-tenant' },
}));

import { GRAPHQL_ACCESS } from './graphql-access';
import { isAllowed } from './graphql-access.guard';
import type { TenantCtx } from '../../tenant/tenant-context';
import { TenantContext } from '../../tenant/tenant-context';
import {
	assertOwnCustomer,
	assertOwnCustomerOrder,
} from '../../helpers/ownCustomer';

/** customer operations and the argument that holds the customer id (T-3084) */
const ownCustomerOps: Record<string, string> = {
	user: 'id',
	updateUser: 'id',
	addUserRegistrationInfo: 'id',
	getOrders: 'userId',
	updateUserEmail: 'userId',
	generateOrdersByCustomerId: 'customerId',
};

const t = '0000000000000000000000aa';
const customerA: TenantCtx = {
	tenantId: t,
	actor: { id: 'customerA', role: 'user' },
};
const admin: TenantCtx = {
	tenantId: t,
	actor: { id: 'a', role: 'admin', tenantRole: 'staff' },
};
const store: TenantCtx = {
	tenantId: t,
	actor: { id: 'storeA', role: 'warehouse' },
};
const carrier: TenantCtx = {
	tenantId: t,
	actor: { id: 'carrierA', role: 'carrier' },
};
const anonymous: TenantCtx = { tenantId: t };

describe("customer data: the customer's own record only (T-3084)", () => {
	it("lets a customer login work on its own record, never another customer's", () => {
		for (const [op, arg] of Object.entries(ownCustomerOps)) {
			expect([
				op,
				isAllowed(GRAPHQL_ACCESS[op], customerA, { [arg]: 'customerA' }),
			]).toEqual([op, true]);
			expect([
				op,
				isAllowed(GRAPHQL_ACCESS[op], customerA, { [arg]: 'customerB' }),
			]).toEqual([op, false]);
			// no customer id, or one that is not a plain id
			expect([op, isAllowed(GRAPHQL_ACCESS[op], customerA)]).toEqual([
				op,
				false,
			]);
			expect([
				op,
				isAllowed(GRAPHQL_ACCESS[op], customerA, { [arg]: ['customerA'] }),
			]).toEqual([op, false]);
		}
	});

	it('lets admins (any tenant role) work on every customer of their tenant', () => {
		for (const [op, arg] of Object.entries(ownCustomerOps)) {
			expect([
				op,
				isAllowed(GRAPHQL_ACCESS[op], admin, { [arg]: 'customerB' }),
			]).toEqual([op, true]);
		}
	});

	it('refuses anonymous, store and carrier logins', () => {
		for (const [op, arg] of Object.entries(ownCustomerOps)) {
			for (const ctx of [anonymous, store, carrier]) {
				expect([
					op,
					isAllowed(GRAPHQL_ACCESS[op], ctx, { [arg]: 'customerA' }),
				]).toEqual([op, false]);
			}
		}
	});

	it('reads an order by id for the customer, staff and admins, never anonymously (the resolver ties it to the customer)', () => {
		for (const ctx of [customerA, admin, store, carrier]) {
			expect(isAllowed(GRAPHQL_ACCESS.getOrder, ctx, { id: 'o1' })).toBe(
				true,
			);
		}

		expect(isAllowed(GRAPHQL_ACCESS.getOrder, anonymous, { id: 'o1' })).toBe(
			false,
		);
	});

	it('creates an order for the customer login, stores and admins, never anonymously or for a carrier (the service ties it to the customer)', () => {
		const args = { createInput: { userId: 'customerB' } };

		for (const ctx of [customerA, admin, store]) {
			expect(isAllowed(GRAPHQL_ACCESS.createOrder, ctx, args)).toBe(true);
		}

		expect(isAllowed(GRAPHQL_ACCESS.createOrder, anonymous, args)).toBe(false);
		expect(isAllowed(GRAPHQL_ACCESS.createOrder, carrier, args)).toBe(false);
	});

	it('pays an order for the customer login and admins only, never anonymously, a store or a carrier (the service ties it to the order, T-3089)', () => {
		const args = { orderId: 'o1', cardId: 'c1' };

		for (const ctx of [customerA, admin]) {
			expect(isAllowed(GRAPHQL_ACCESS.payOrderWithStripe, ctx, args)).toBe(
				true,
			);
		}

		for (const ctx of [anonymous, store, carrier]) {
			expect(isAllowed(GRAPHQL_ACCESS.payOrderWithStripe, ctx, args)).toBe(
				false,
			);
		}
	});

	it('keeps registration, login and the existence checks open', () => {
		for (const op of [
			'registerUser',
			'registerUserWithToken',
			'userLogin',
			'isUserExists',
			'isUserEmailExists',
			// needs the current password; UsersAuthService checks a customer login
			'updateUserPassword',
		]) {
			expect([op, isAllowed(GRAPHQL_ACCESS[op], anonymous)]).toEqual([
				op,
				true,
			]);
		}
	});

	it('keeps the storefront browsing open', () => {
		for (const op of [
			'products',
			'product',
			'getAllActiveStores',
			'getStoreProducts',
			'geoLocationProducts',
			'warehouse',
		]) {
			expect([op, isAllowed(GRAPHQL_ACCESS[op], anonymous)]).toEqual([
				op,
				true,
			]);
		}
	});
});

describe('assertOwnCustomer / assertOwnCustomerOrder', () => {
	const inContext = <R>(ctx: TenantCtx, fn: () => R) =>
		TenantContext.run(ctx, fn);

	it('refuses a customer login on another customer, an id that is not a string, and a missing id', () => {
		inContext(customerA, () => {
			expect(() => assertOwnCustomer('customerA')).not.toThrow();
			expect(() => assertOwnCustomer('customerB')).toThrow(/Not allowed/);
			expect(() => assertOwnCustomer(undefined)).toThrow(/Not allowed/);
			expect(() => assertOwnCustomer(['customerA'])).toThrow(/Not allowed/);
		});
	});

	it('leaves admins, stores, carriers and calls without a login alone', () => {
		for (const ctx of [admin, store, carrier, anonymous]) {
			inContext(ctx, () => {
				expect(() => assertOwnCustomer('customerB')).not.toThrow();
				expect(() =>
					assertOwnCustomerOrder({ user: { id: 'customerB' } }),
				).not.toThrow();
				expect(() => assertOwnCustomerOrder(null)).not.toThrow();
			});
		}

		// the server's own calls run outside any context
		expect(() => assertOwnCustomer('customerB')).not.toThrow();
		expect(() =>
			assertOwnCustomerOrder({ user: { id: 'customerB' } }),
		).not.toThrow();
	});

	it("lets a customer login read its own order, never another customer's, and answers the same for a missing order", () => {
		inContext(customerA, () => {
			expect(() =>
				assertOwnCustomerOrder({ user: { id: 'customerA' } }),
			).not.toThrow();
			expect(() =>
				assertOwnCustomerOrder({ user: { _id: 'customerA' } }),
			).not.toThrow();
			expect(() =>
				assertOwnCustomerOrder({ user: { id: 'customerB' } }),
			).toThrow(/this is not your order/);
			expect(() => assertOwnCustomerOrder({ user: null })).toThrow(
				/this is not your order/,
			);
			expect(() => assertOwnCustomerOrder(null)).toThrow(
				/this is not your order/,
			);
		});
	});
});
