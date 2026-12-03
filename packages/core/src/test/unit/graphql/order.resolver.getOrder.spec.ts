import 'reflect-metadata';
import { of, throwError } from 'rxjs';

// Keep the heavy service graph (mongoose models, env, router wiring) out of
// this unit test: getOrder runs against a stub orders service.
jest.mock('../../../services/carriers/CarriersService', () => ({
	__esModule: true,
	default: class {},
}));
jest.mock('../../../services/warehouses', () => ({
	WarehousesService: class {},
}));
jest.mock('../../../services/orders', () => ({ OrdersService: class {} }));
jest.mock('../../../services/users', () => ({ UsersService: class {} }));
jest.mock('../../../services/products', () => ({ ProductsService: class {} }));
jest.mock('../../../services/fake-data/FakeOrdersService', () => ({
	FakeOrdersService: class {},
}));
jest.mock('../../../auth/guards/fake-data.guard', () => ({
	FakeDataGuard: class {},
}));

import { OrderResolver } from '../../../graphql/orders/order.resolver';
import { TenantContext } from '../../../tenant/tenant-context';
import type { TenantCtx } from '../../../tenant/tenant-context';

/**
 * getOrder reads an order by its id, which is guessable: a customer login
 * reads its own orders only (T-3084), a store login the orders of its store
 * and a carrier login the orders assigned to it (T-3089). Admins and calls
 * without a login (the server's own) keep their access.
 */
describe('OrderResolver.getOrder: its customer, store, assigned carrier and admins only (T-3084, T-3089)', () => {
	const t = '0000000000000000000000aa';
	const orderOfA = {
		id: 'o1',
		user: { id: 'customerA' },
		warehouseId: 'storeS1',
		carrierId: 'carrierC1',
	};
	let resolver: OrderResolver;

	const as = (actor: TenantCtx['actor']) =>
		TenantContext.run({ tenantId: t, actor }, () =>
			resolver.getOrder(undefined, { id: 'o1' }),
		);

	beforeEach(() => {
		const orders = { get: jest.fn(() => of(orderOfA)) } as any;
		resolver = new OrderResolver(
			orders,
			{} as any,
			{} as any,
			{} as any,
			{} as any,
			{} as any,
		);
	});

	it('gives a customer its own order', async () => {
		await expect(as({ id: 'customerA', role: 'user' })).resolves.toBe(
			orderOfA,
		);
	});

	it("refuses another customer's login on the order", async () => {
		await expect(as({ id: 'customerB', role: 'user' })).rejects.toThrow(
			/this is not your order/,
		);
	});

	it('refuses a customer login on an order that is not there, with the same error', async () => {
		const orders = { get: jest.fn(() => of(null)) } as any;
		resolver = new OrderResolver(
			orders,
			{} as any,
			{} as any,
			{} as any,
			{} as any,
			{} as any,
		);

		await expect(as({ id: 'customerB', role: 'user' })).rejects.toThrow(
			/this is not your order/,
		);
	});

	it("passes on the service's error for an order id it does not know (the service answers a login that is not an admin like another's order)", async () => {
		const orders = {
			get: jest.fn(() =>
				throwError(
					() => new Error("Order with id 'o1' does not exists!"),
				),
			),
		} as any;
		resolver = new OrderResolver(
			orders,
			{} as any,
			{} as any,
			{} as any,
			{} as any,
			{} as any,
		);

		await expect(
			as({ id: 'a', role: 'admin', tenantRole: 'staff' }),
		).rejects.toThrow(/does not exists/);
	});

	it.each([
		['an admin', { id: 'a', role: 'admin', tenantRole: 'staff' }],
		['the store of the order', { id: 'storeS1', role: 'warehouse' }],
		['the assigned carrier', { id: 'carrierC1', role: 'carrier' }],
	] as const)('gives the order to %s', async (_who, actor) => {
		await expect(as(actor as TenantCtx['actor'])).resolves.toBe(orderOfA);
	});

	it.each([
		['another store', { id: 'storeS2', role: 'warehouse' }],
		['another carrier', { id: 'carrierC2', role: 'carrier' }],
	] as const)('refuses %s with the same error (T-3089)', async (_who, actor) => {
		await expect(as(actor as TenantCtx['actor'])).rejects.toThrow(
			/this is not your order/,
		);
	});

	it('keeps the access of the server own calls (no login)', async () => {
		await expect(resolver.getOrder(undefined, { id: 'o1' })).resolves.toBe(
			orderOfA,
		);
	});
});
