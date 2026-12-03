import 'reflect-metadata';
import { of } from 'rxjs';

// Keep the heavy service graph (mongoose models, env, router wiring) out of
// this unit test: only the access checks of the order listeners are exercised.
jest.mock('@pyro/io', () => ({
	asyncListener: () => () => undefined,
	observableListener: () => () => undefined,
	routerName: () => () => undefined,
}));
jest.mock('@pyro/db-server', () => ({ ExistenceEventType: {} }));
jest.mock('../../../helpers/Log', () => ({
	createEverLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }),
}));
jest.mock('../../../services/warehouses/WarehousesService', () => ({
	WarehousesService: class {},
}));
jest.mock('../../../services/warehouses/WarehousesProductsService', () => ({
	WarehousesProductsService: class {},
}));
jest.mock('../../../services/products', () => ({ ProductsService: class {} }));
jest.mock('../../../services/orders', () => ({ OrdersService: class {} }));
jest.mock('../../../services/users', () => ({ UsersService: class {} }));
// whether a store may order for a customer (its customers, a new customer)
const mockAssertStoreMayOrderFor = jest.fn();
jest.mock('../../../helpers/storeCustomer', () => ({
	assertStoreMayOrderFor: (...args: unknown[]) =>
		mockAssertStoreMayOrderFor(...args),
}));

import { WarehousesOrdersService } from '../../../services/warehouses/WarehousesOrdersService';
import { TenantContext } from '../../../tenant/tenant-context';
import type { TenantCtx } from '../../../tenant/tenant-context';
import { ORDER_NOT_ALLOWED_MESSAGE } from '../../../helpers/orderAccess';

const T = '0000000000000000000000aa';
const as = <R>(actor: TenantCtx['actor'], fn: () => R) =>
	TenantContext.run({ tenantId: T, actor }, fn);

type Who = [string, TenantCtx['actor']];

const customerA: Who = ['customer A', { id: 'customerA', role: 'user' }];
const customerB: Who = ['customer B', { id: 'customerB', role: 'user' }];
const storeS1: Who = ['store S1', { id: 'storeS1', role: 'warehouse' }];
const storeS2: Who = ['store S2', { id: 'storeS2', role: 'warehouse' }];
const carrierC1: Who = [
	'the assigned carrier',
	{ id: 'carrierC1', role: 'carrier' },
];
const admin: Who = [
	'an admin',
	{ id: 'a', role: 'admin', tenantRole: 'staff' },
];

/**
 * Who may create, complete, add to and cancel an order over socket.io
 * (warehouse-orders.*) and GraphQL (createOrder): the customer for itself, the
 * store for its own customers at its own store, admins; never another
 * customer, another store, a carrier (T-3089).
 */
describe('WarehousesOrdersService: who may order, add to, complete and cancel (T-3089)', () => {
	let order: any;
	let ordersService: {
		get: jest.Mock;
		update: jest.Mock;
		cancel: jest.Mock;
		create: jest.Mock;
		updateOne: jest.Mock;
		refundLostStripeCharges: jest.Mock;
	};
	let usersService: { get: jest.Mock; throwIfNotExists: jest.Mock };
	let warehousesService: { get: jest.Mock; throwIfNotExists: jest.Mock };
	let productsService: { throwIfNotExists: jest.Mock };
	let service: WarehousesOrdersService;

	beforeEach(() => {
		mockAssertStoreMayOrderFor.mockReset();
		mockAssertStoreMayOrderFor.mockResolvedValue(undefined);

		// customer A's order at store S1, carried by carrier C1
		order = {
			id: 'o1',
			user: { id: 'customerA' },
			warehouseId: 'storeS1',
			carrierId: 'carrierC1',
			isCancelled: false,
			isConfirmed: false,
			products: [],
		};

		ordersService = {
			get: jest.fn(() => of(order)),
			update: jest.fn(async () => order),
			cancel: jest.fn(async () => ({ ...order, isCancelled: true })),
			create: jest.fn(async (o) => ({ id: 'o2', ...o })),
			updateOne: jest.fn(async () => order),
			refundLostStripeCharges: jest.fn(async () => undefined),
		};
		usersService = {
			get: jest.fn(() => of({ id: 'customerA' })),
			throwIfNotExists: jest.fn(async () => undefined),
		};
		warehousesService = {
			// a store with 5 of the product p1
			get: jest.fn(() =>
				of({
					id: 'storeS1',
					products: [
						{ productId: 'p1', price: 10, count: 5, product: { id: 'p1' } },
					],
				}),
			),
			throwIfNotExists: jest.fn(async () => undefined),
		};
		productsService = { throwIfNotExists: jest.fn(async () => undefined) };

		service = new WarehousesOrdersService(
			warehousesService as any,
			productsService as any,
			{
				add: jest.fn(async () => []),
				decreaseSoldCount: jest.fn(async () => undefined),
				decreaseCount: jest.fn(async () => undefined),
				increaseCount: jest.fn(async () => undefined),
				increaseSoldCount: jest.fn(async () => undefined),
			} as any,
			ordersService as any,
			usersService as any,
		);
		jest.spyOn(service, 'getNextOrderNumber').mockResolvedValue(1);
	});

	/**
	 * 'done' when the call succeeded, `denied: <message>` when an access check
	 * stopped it, else `failed: <message>`: another error is never taken for a
	 * pass (the stubs let a call that passes the checks run through).
	 */
	const outcome = async (actor: TenantCtx['actor'], call: () => Promise<unknown>) => {
		try {
			await as(actor, call);
			return 'done';
		} catch (err: any) {
			return /Not allowed/.test(err.message)
				? `denied: ${err.message}`
				: `failed: ${err.message}`;
		}
	};

	describe('create / createByProductType (warehouse-orders, createOrder)', () => {
		const create = (userId: string, warehouseId: string) => () =>
			service.create({
				userId,
				warehouseId,
				products: [{ productId: 'p1', count: 1 }],
			} as any);
		const createByProductType = (userId: string, warehouseId: string) => () =>
			service.createByProductType(userId, warehouseId, 'p1');

		describe.each([
			['create', create],
			['createByProductType', createByProductType],
		] as const)('%s', (_name, call) => {
			it('lets customer A order for itself, at any store', async () => {
				expect(await outcome(customerA[1], call('customerA', 'storeS2'))).toBe(
					'done',
				);
				expect(ordersService.create).toHaveBeenCalledTimes(1);
			});

			it('refuses customer B ordering for customer A, before any lookup', async () => {
				expect(await outcome(customerB[1], call('customerA', 'storeS1'))).toMatch(
					/^denied: Not allowed: this is not your customer record/,
				);
				expect(usersService.throwIfNotExists).not.toHaveBeenCalled();
				expect(ordersService.create).not.toHaveBeenCalled();
			});

			it('lets store S1 order at its own store for a customer it may order for', async () => {
				expect(await outcome(storeS1[1], call('customerA', 'storeS1'))).toBe(
					'done',
				);
				expect(ordersService.create).toHaveBeenCalledTimes(1);
				expect(mockAssertStoreMayOrderFor).toHaveBeenCalledWith(
					'customerA',
					'storeS1',
				);
			});

			it('refuses store S2 ordering at store S1, before any lookup', async () => {
				expect(await outcome(storeS2[1], call('customerA', 'storeS1'))).toMatch(
					/^denied: Not allowed: this is not your store/,
				);
				expect(mockAssertStoreMayOrderFor).not.toHaveBeenCalled();
				expect(usersService.throwIfNotExists).not.toHaveBeenCalled();
				expect(ordersService.create).not.toHaveBeenCalled();
			});

			it('refuses a store ordering for a customer that is not its own', async () => {
				mockAssertStoreMayOrderFor.mockRejectedValue(
					new Error('Not allowed: this customer has no order at your store'),
				);

				expect(await outcome(storeS1[1], call('customerB', 'storeS1'))).toMatch(
					/^denied: Not allowed: this customer has no order at your store/,
				);
				expect(ordersService.create).not.toHaveBeenCalled();
			});

			it('refuses a carrier', async () => {
				expect(await outcome(carrierC1[1], call('customerA', 'storeS1'))).toMatch(
					/^denied: Not allowed/,
				);
				expect(ordersService.create).not.toHaveBeenCalled();
			});

			it('lets an admin order for any customer at any store, and the server its own calls', async () => {
				expect(await outcome(admin[1], call('customerB', 'storeS2'))).toBe(
					'done',
				);
				expect(await outcome(undefined, call('customerB', 'storeS2'))).toBe(
					'done',
				);
				expect(ordersService.create).toHaveBeenCalledTimes(2);
				expect(mockAssertStoreMayOrderFor).not.toHaveBeenCalled();
			});
		});
	});

	describe('userComplete / addMore / cancel (an order by its id)', () => {
		const calls: Record<string, () => Promise<unknown>> = {
			userComplete: () => service.userComplete('o1'),
			addMore: () => service.addMore('storeS1', 'customerA', 'o1', []),
			cancel: () => service.cancel('o1'),
		};

		describe.each(Object.keys(calls))('%s', (name) => {
			it.each([customerA, storeS1, admin])(
				'lets %s through',
				async (_who, actor) => {
					expect(await outcome(actor, calls[name])).toBe('done');
				},
			);

			it.each([customerB, storeS2, carrierC1])(
				'refuses %s with the answer of an order that is not there, and writes nothing',
				async (_who, actor) => {
					expect(await outcome(actor, calls[name])).toBe(
						`denied: ${ORDER_NOT_ALLOWED_MESSAGE}`,
					);
					expect(ordersService.update).not.toHaveBeenCalled();
					expect(ordersService.updateOne).not.toHaveBeenCalled();
					expect(ordersService.cancel).not.toHaveBeenCalled();
				},
			);

			it('refuses a login that is not an admin on an order that is not there, with the same error', async () => {
				ordersService.get.mockReturnValue(of(null));

				for (const [, actor] of [customerA, storeS1, carrierC1]) {
					expect(await outcome(actor, calls[name])).toBe(
						`denied: ${ORDER_NOT_ALLOWED_MESSAGE}`,
					);
				}
			});

			it("keeps the server's own calls (no login) working", async () => {
				expect(await outcome(undefined, calls[name])).toBe('done');
			});
		});

		it('refuses the assigned carrier on cancel although it may read the order', async () => {
			await expect(as(carrierC1[1], calls.cancel)).rejects.toThrow(
				ORDER_NOT_ALLOWED_MESSAGE,
			);
			expect(ordersService.cancel).not.toHaveBeenCalled();
		});
	});
});
