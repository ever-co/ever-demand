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

/**
 * getOrder reads an order by its id, which is guessable. Who may read which
 * order is decided by OrdersService.get (its customer, its store, its
 * assigned carrier or an order offered to a carrier, admins any; one answer
 * for an order that is not there): see OrdersService.orderAccess.spec.ts and
 * order-ownership.e2e-spec.ts. The resolver passes its answer on, and its
 * error, unchanged (T-3084, T-3089).
 */
describe('OrderResolver.getOrder: the answer of OrdersService.get', () => {
	const orderOfA = { id: 'o1', user: { id: 'customerA' } };

	const resolverOf = (get: jest.Mock) =>
		new OrderResolver(
			{ get } as any,
			{} as any,
			{} as any,
			{} as any,
			{} as any,
			{} as any,
		);

	it('gives the order the service reads, for the id asked', async () => {
		const get = jest.fn(() => of(orderOfA));

		await expect(resolverOf(get).getOrder(undefined, { id: 'o1' })).resolves.toBe(
			orderOfA,
		);
		expect(get).toHaveBeenCalledWith('o1');
	});

	it("passes on the service's refusal, so nothing of the order is given", async () => {
		const get = jest.fn(() =>
			throwError(() => new Error('Not allowed: this is not your order')),
		);

		await expect(
			resolverOf(get).getOrder(undefined, { id: 'o1' }),
		).rejects.toThrow(/this is not your order/);
	});

	it("passes on the service's error for an order id it does not know", async () => {
		const get = jest.fn(() =>
			throwError(() => new Error("Order with id 'o1' does not exists!")),
		);

		await expect(
			resolverOf(get).getOrder(undefined, { id: 'o1' }),
		).rejects.toThrow(/does not exists/);
	});
});
