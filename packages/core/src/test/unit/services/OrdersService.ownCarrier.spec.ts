import 'reflect-metadata';
import OrderCarrierStatus from '@modules/server.common/enums/OrderCarrierStatus';
import OrderWarehouseStatus from '@modules/server.common/enums/OrderWarehouseStatus';
import { GraphQLAccessGuard } from '../../../graphql/access/graphql-access.guard';
import { TenantContext, TenantCtx } from '../../../tenant/tenant-context';

// Keep the heavy service graph (mongoose models, env, router wiring) out of
// this unit test: only `updateCarrierStatus()` is exercised, against one
// order held in memory, directly and through the GraphQL resolver.
jest.mock('@pyro/io', () => ({
	asyncListener: () => () => undefined,
	observableListener: () => () => undefined,
	routerName: () => () => undefined,
}));
jest.mock('@pyro/db-server', () => ({
	DBService: class {},
	ExistenceEventType: { Updated: 'updated' },
}));
jest.mock('../../../env', () => ({
	env: { STRIPE_SECRET_KEY: 'test-stripe-key' },
}));
jest.mock('../../../helpers/Log', () => ({
	createEverLogger: () => ({ info: jest.fn(), error: jest.fn() }),
}));
jest.mock('../../../services/warehouses', () => ({
	WarehousesService: class {},
	WarehousesProductsService: class {},
}));
jest.mock('../../../services/users', () => ({ UsersService: class {} }));
jest.mock('../../../services/carriers/CarriersService', () => ({
	__esModule: true,
	default: class {},
}));
jest.mock('../../../services/products', () => ({ ProductsService: class {} }));
jest.mock('stripe', () => ({
	__esModule: true,
	default: jest.fn().mockImplementation(() => ({})),
}));

import { OrdersService } from '../../../services/orders/OrdersService';
import { OrderResolver } from '../../../graphql/orders/order.resolver';

const TENANT = '0000000000000000000000aa';
const STORE = '00000000000000000000000a';
const ORDER_ID = '5f1a2b3c4d5e6f7a8b9c0d1e';
const CARRIER_A = '0000000000000000000000c1';
const CARRIER_B = '0000000000000000000000c2';

const carrierA: TenantCtx = {
	tenantId: TENANT,
	actor: { id: CARRIER_A, role: 'carrier' },
};
const carrierB: TenantCtx = {
	tenantId: TENANT,
	actor: { id: CARRIER_B, role: 'carrier' },
};
const ownStore: TenantCtx = {
	tenantId: TENANT,
	actor: { id: STORE, role: 'warehouse' },
};
const staffAdmin: TenantCtx = {
	tenantId: TENANT,
	actor: { id: 'admin1', role: 'admin', tenantRole: 'staff' },
};
/** the server's own calls (no login) */
const server: TenantCtx = { tenantId: TENANT };

/** Everyone but a carrier login, which may change its own orders only. */
const notCarriers: [string, TenantCtx][] = [
	['an admin', staffAdmin],
	["the order's store", ownStore],
	['the server itself (no login)', server],
];

/**
 * Stand-in for the orders collection holding one order. Its findOneAndUpdate
 * applies the filter the way MongoDB does for the operators used here (plain
 * equality and $ne): a write whose filter does not match changes nothing and
 * resolves to null.
 */
function fakeOrdersModel(stored: Record<string, any>) {
	const matches = (filter: Record<string, any>) =>
		Object.keys(filter).every((key) => {
			const condition = filter[key];

			if (
				condition != null &&
				typeof condition === 'object' &&
				'$ne' in condition
			) {
				return stored[key] !== condition.$ne;
			}

			return (
				stored[key] != null && String(stored[key]) === String(condition)
			);
		});

	return {
		findOneAndUpdate: jest.fn((filter: any, updateObj: any) => ({
			lean: () => ({
				exec: async () => {
					if (!matches(filter)) {
						return null;
					}

					Object.assign(stored, updateObj);

					return { ...stored };
				},
			}),
		})),
	};
}

/**
 * A carrier login and the orders of another carrier (T-2987): the carrier app
 * moves its order through the carrier statuses over socket.io
 * (order.updateCarrierStatus) and GraphQL (updateOrderCarrierStatus).
 * Neither call names the carrier, and DeliveryCompleted also marks the order
 * paid and counts a delivery for its carrier, so the service compares the
 * carrier of the order with the login, and refuses an order without a
 * carrier, before it writes anything.
 */
describe("OrdersService.updateCarrierStatus: a carrier login and another carrier's orders", () => {
	let stored: Record<string, any>;
	let model: ReturnType<typeof fakeOrdersModel>;
	let get: jest.Mock;
	let existenceNext: jest.Mock;
	let carriersService: { increaseNumberOfDeliveries: jest.Mock };
	let service: OrdersService;

	// What a read returns: the order at the time of the read, with the
	// getters of the Order entity
	const read = () => ({
		id: ORDER_ID,
		...stored,
		warehouseId: stored.warehouse,
		carrierId: stored.carrier ?? null,
	});

	beforeEach(() => {
		// carrier A is delivering the order
		stored = {
			_id: ORDER_ID,
			warehouse: STORE,
			carrier: CARRIER_A,
			isCancelled: false,
			isPaid: false,
			carrierStatus: OrderCarrierStatus.CarrierStartDelivery,
			warehouseStatus: OrderWarehouseStatus.GivenToCarrier,
		};

		model = fakeOrdersModel(stored);
		carriersService = { increaseNumberOfDeliveries: jest.fn() };
		get = jest.fn(async () => read());
		existenceNext = jest.fn();

		service = new OrdersService(
			{} as any,
			{} as any,
			carriersService as any,
			{} as any,
			{} as any,
			{} as any,
		);

		Object.assign(service as any, {
			_throwIfNotExists: jest.fn(async () => undefined),
			_get: get,
			getCurrent: jest.fn(async () => read()),
			update: jest.fn(async () => {
				throw new Error('unconditional write');
			}),
			Model: model,
			existence: { next: existenceNext },
		});
	});

	const as = <T>(ctx: TenantCtx, fn: () => Promise<T>) =>
		TenantContext.run(ctx, fn);

	const deliver = (ctx: TenantCtx) =>
		as(ctx, () =>
			service.updateCarrierStatus(
				ORDER_ID,
				OrderCarrierStatus.DeliveryCompleted,
			),
		);

	/** Nothing was written: not delivered, not paid, no delivery counted. */
	const nothingWritten = (carrierStatus: OrderCarrierStatus) => {
		expect(stored.isPaid).toBe(false);
		expect(stored.carrierStatus).toBe(carrierStatus);
		expect(stored.deliveryTime).toBeUndefined();
		expect(
			carriersService.increaseNumberOfDeliveries,
		).not.toHaveBeenCalled();
		expect(existenceNext).not.toHaveBeenCalled();
	};

	const notThisCarriersOrder =
		/^Not allowed: order .* is not this carrier's order$/;

	describe("another carrier's order", () => {
		it("refuses carrier B's login on carrier A's order and writes nothing", async () => {
			await expect(deliver(carrierB)).rejects.toThrow(
				notThisCarriersOrder,
			);

			expect(model.findOneAndUpdate).not.toHaveBeenCalled();
			nothingWritten(OrderCarrierStatus.CarrierStartDelivery);
			expect(stored.carrier).toBe(CARRIER_A);
		});

		it('refuses before it tells whether the order is cancelled', async () => {
			stored.isCancelled = true;

			await expect(deliver(carrierB)).rejects.toThrow(
				notThisCarriersOrder,
			);
			expect(model.findOneAndUpdate).not.toHaveBeenCalled();
		});

		it('refuses before it tells whether the status may change', async () => {
			await expect(
				as(carrierB, () =>
					service.updateCarrierStatus(
						ORDER_ID,
						OrderCarrierStatus.CarrierSelectedOrder,
					),
				),
			).rejects.toThrow(notThisCarriersOrder);
			expect(model.findOneAndUpdate).not.toHaveBeenCalled();
		});
	});

	describe('an order without a carrier', () => {
		beforeEach(() => {
			// e.g. after carrier-orders.cancelDelivery
			delete stored.carrier;
			stored.carrierStatus = OrderCarrierStatus.NoCarrier;
		});

		it('refuses a carrier login and writes nothing', async () => {
			await expect(deliver(carrierA)).rejects.toThrow(
				notThisCarriersOrder,
			);

			expect(model.findOneAndUpdate).not.toHaveBeenCalled();
			nothingWritten(OrderCarrierStatus.NoCarrier);
		});

		it.each(notCarriers)(
			'refuses %s and writes nothing',
			async (_who, ctx) => {
				await expect(deliver(ctx)).rejects.toThrow(
					/^Order .* has no carrier, so its carrier status can not change!$/,
				);

				expect(model.findOneAndUpdate).not.toHaveBeenCalled();
				nothingWritten(OrderCarrierStatus.NoCarrier);
			},
		);

		it('refuses a retry too: the order stays open, unpaid and can still be cancelled', async () => {
			await expect(deliver(staffAdmin)).rejects.toThrow(/has no carrier/);
			await expect(deliver(staffAdmin)).rejects.toThrow(/has no carrier/);

			expect(model.findOneAndUpdate).not.toHaveBeenCalled();
			nothingWritten(OrderCarrierStatus.NoCarrier);
		});
	});

	describe('a carrier change between the read and the write', () => {
		it.each([
			['carrier A', carrierA],
			['an admin', staffAdmin],
		])(
			'writes nothing for %s when the carrier gave the order back meanwhile (cancelDelivery)',
			async (_who, ctx) => {
				// the read sees carrier A, then cancelDelivery lands
				get.mockResolvedValueOnce(read());
				delete stored.carrier;
				stored.carrierStatus = OrderCarrierStatus.NoCarrier;

				await expect(deliver(ctx)).rejects.toThrow(
					/^Order .* now has another carrier or none, so its carrier status did not change!$/,
				);

				expect(model.findOneAndUpdate).toHaveBeenCalledTimes(1);
				expect(model.findOneAndUpdate.mock.calls[0][0]).toMatchObject({
					carrier: CARRIER_A,
				});
				nothingWritten(OrderCarrierStatus.NoCarrier);
				expect(stored.carrier).toBeUndefined();
			},
		);

		it('writes nothing when another carrier took the order meanwhile', async () => {
			get.mockResolvedValueOnce(read());
			stored.carrier = CARRIER_B;
			stored.carrierStatus = OrderCarrierStatus.CarrierSelectedOrder;

			await expect(deliver(carrierA)).rejects.toThrow(
				/now has another carrier or none/,
			);

			nothingWritten(OrderCarrierStatus.CarrierSelectedOrder);
			expect(stored.carrier).toBe(CARRIER_B);
		});

		it('still says so when the order was cancelled meanwhile', async () => {
			get.mockResolvedValueOnce(read());
			stored.isCancelled = true;

			await expect(deliver(carrierA)).rejects.toThrow(/is cancelled/);

			nothingWritten(OrderCarrierStatus.CarrierStartDelivery);
		});
	});

	describe("the order's own carrier and the other roles", () => {
		it('lets carrier A deliver its own order, with a write that matches its carrier only', async () => {
			const order = await deliver(carrierA);

			expect(order.carrierStatus).toBe(
				OrderCarrierStatus.DeliveryCompleted,
			);
			expect(order.isPaid).toBe(true);
			expect(model.findOneAndUpdate).toHaveBeenCalledWith(
				{
					_id: ORDER_ID,
					isCancelled: { $ne: true },
					carrier: CARRIER_A,
					carrierStatus: OrderCarrierStatus.CarrierStartDelivery,
				},
				expect.objectContaining({
					carrierStatus: OrderCarrierStatus.DeliveryCompleted,
					isPaid: true,
				}),
				{ new: true },
			);
			expect(
				carriersService.increaseNumberOfDeliveries,
			).toHaveBeenCalledWith(CARRIER_A, 1);
		});

		it.each(notCarriers)(
			"lets %s change the carrier status of the carrier's order",
			async (_who, ctx) => {
				const order = await deliver(ctx);

				expect(order.isPaid).toBe(true);
				expect(stored.carrierStatus).toBe(
					OrderCarrierStatus.DeliveryCompleted,
				);
				expect(
					carriersService.increaseNumberOfDeliveries,
				).toHaveBeenCalledWith(CARRIER_A, 1);
			},
		);
	});

	/**
	 * updateOrderCarrierStatus names the order, not its carrier: the guard
	 * lets the carrier role in, and OrdersService compares the carrier of the
	 * order with the login.
	 */
	describe('over GraphQL (updateOrderCarrierStatus)', () => {
		const args = { orderId: ORDER_ID, status: 'DeliveryCompleted' };

		/** The guard, then the resolver, in the login's context, as Nest runs them. */
		function updateOrderCarrierStatus(ctx: TenantCtx) {
			const resolverArgs = [
				undefined,
				args,
				{},
				{
					fieldName: 'updateOrderCarrierStatus',
					parentType: { name: 'Mutation' },
				},
			];
			const executionContext = {
				getType: () => 'graphql',
				getArgs: () => resolverArgs,
				getArgByIndex: (i: number) => resolverArgs[i],
				getClass: () => OrderResolver,
				getHandler: () => function handler() {},
			} as any;
			const resolver = new OrderResolver(
				service,
				{} as any,
				{} as any,
				{} as any,
				{} as any,
				{} as any,
			);

			return TenantContext.run(ctx, async () => {
				expect(
					new GraphQLAccessGuard().canActivate(executionContext),
				).toBe(true);

				return resolver.updateOrderCarrierStatus(undefined, args);
			});
		}

		it("refuses carrier B's login on carrier A's order, which stays undelivered and unpaid", async () => {
			await expect(updateOrderCarrierStatus(carrierB)).rejects.toThrow(
				notThisCarriersOrder,
			);

			expect(model.findOneAndUpdate).not.toHaveBeenCalled();
			nothingWritten(OrderCarrierStatus.CarrierStartDelivery);
		});

		it('lets carrier A deliver its own order', async () => {
			const order = await updateOrderCarrierStatus(carrierA);

			expect(order.isPaid).toBe(true);
			expect(stored.carrierStatus).toBe(
				OrderCarrierStatus.DeliveryCompleted,
			);
		});
	});
});
