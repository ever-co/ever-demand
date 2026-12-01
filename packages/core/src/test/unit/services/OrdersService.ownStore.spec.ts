import 'reflect-metadata';
import OrderCarrierStatus from '@modules/server.common/enums/OrderCarrierStatus';
import OrderWarehouseStatus from '@modules/server.common/enums/OrderWarehouseStatus';
import { TenantContext, TenantCtx } from '../../../tenant/tenant-context';

// Keep the heavy service graph (mongoose models, env, router wiring) out of
// this unit test: only `paid()` and `updateWarehouseStatus()` are exercised.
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

const TENANT = '0000000000000000000000aa';
const STORE_A = '00000000000000000000000a';
const STORE_B = '00000000000000000000000b';
const ORDER_ID = '5f1a2b3c4d5e6f7a8b9c0d1e';
const CARRIER = '00000000000000000000000c';

const storeA: TenantCtx = {
	tenantId: TENANT,
	actor: { id: STORE_A, role: 'warehouse' },
};
const storeB: TenantCtx = {
	tenantId: TENANT,
	actor: { id: STORE_B, role: 'warehouse' },
};
const staffAdmin: TenantCtx = {
	tenantId: TENANT,
	actor: { id: 'admin1', role: 'admin', tenantRole: 'staff' },
};
/** the server's own calls (no login), e.g. the fake-data generator */
const server: TenantCtx = { tenantId: TENANT };

/**
 * A store login and the orders of another store (T-2967): the merchant app
 * marks orders paid and moves their store status over socket.io
 * (order.paid, order.updateWarehouseStatus) and GraphQL
 * (updateOrderWarehouseStatus). Neither call names the store, so the service
 * compares the store of the order with the login.
 */
describe("OrdersService: a store login and another store's orders", () => {
	let stored: Record<string, any>;
	let findOneAndUpdate: jest.Mock;
	let service: OrdersService;

	beforeEach(() => {
		// an order of store B
		stored = {
			_id: ORDER_ID,
			warehouse: STORE_B,
			isCancelled: false,
			isPaid: false,
			warehouseStatus: OrderWarehouseStatus.PackagingStarted,
		};

		findOneAndUpdate = jest.fn((_filter: any, updateObj: any) => ({
			lean: () => ({
				exec: async () => {
					Object.assign(stored, updateObj);
					return { ...stored };
				},
			}),
		}));

		service = new OrdersService(
			{} as any,
			{} as any,
			{} as any,
			{} as any,
			{} as any,
			{} as any,
		);

		// What a read returns: the order at the time of the read
		const read = async () => ({
			id: ORDER_ID,
			...stored,
			warehouseId: stored.warehouse,
			carrierId: stored.carrier ?? null,
		});

		(service as any)._throwIfNotExists = jest.fn(async () => undefined);
		(service as any)._get = jest.fn(read);
		(service as any).getCurrent = jest.fn(read);
		(service as any).update = jest.fn(async () => {
			throw new Error('unconditional write');
		});
		(service as any).Model = { findOneAndUpdate };
		(service as any).existence = { next: jest.fn() };
	});

	const as = <T>(ctx: TenantCtx, fn: () => Promise<T>) =>
		TenantContext.run(ctx, fn);

	const unchanged = () => {
		expect(findOneAndUpdate).not.toHaveBeenCalled();
		expect(stored.isPaid).toBe(false);
		expect(stored.warehouseStatus).toBe(
			OrderWarehouseStatus.PackagingStarted,
		);
	};

	describe('paid', () => {
		it("refuses store A's login on store B's order and writes nothing", async () => {
			await expect(
				as(storeA, () => service.paid(ORDER_ID)),
			).rejects.toThrow(
				/^Not allowed: order .* belongs to another store$/,
			);

			unchanged();
		});

		it('refuses before it tells whether the order is cancelled', async () => {
			stored.isCancelled = true;

			await expect(
				as(storeA, () => service.paid(ORDER_ID)),
			).rejects.toThrow(/^Not allowed/);
			expect(findOneAndUpdate).not.toHaveBeenCalled();
		});

		it.each([
			['store B, its own order', storeB],
			['an admin', staffAdmin],
			['the server itself (no login)', server],
		])('marks the order paid for %s', async (_who, ctx) => {
			const order = await as(ctx, () => service.paid(ORDER_ID));

			expect(order.isPaid).toBe(true);
			expect(stored.isPaid).toBe(true);
		});
	});

	describe('updateWarehouseStatus', () => {
		it("refuses store A's login on store B's order and writes nothing", async () => {
			await expect(
				as(storeA, () =>
					service.updateWarehouseStatus(
						ORDER_ID,
						OrderWarehouseStatus.GivenToCustomer,
					),
				),
			).rejects.toThrow(
				/^Not allowed: order .* belongs to another store$/,
			);

			unchanged();
		});

		it('refuses before it tells whether the status may change', async () => {
			await expect(
				as(storeA, () =>
					service.updateWarehouseStatus(
						ORDER_ID,
						OrderWarehouseStatus.NoStatus,
					),
				),
			).rejects.toThrow(/^Not allowed/);

			unchanged();
		});

		it.each([
			['store B, its own order (the merchant app)', storeB],
			['an admin', staffAdmin],
			['the server itself (no login)', server],
		])('changes the status for %s', async (_who, ctx) => {
			const order = await as(ctx, () =>
				service.updateWarehouseStatus(
					ORDER_ID,
					OrderWarehouseStatus.PackagingFinished,
				),
			);

			expect(order.warehouseStatus).toBe(
				OrderWarehouseStatus.PackagingFinished,
			);
			expect(stored.warehouseStatus).toBe(
				OrderWarehouseStatus.PackagingFinished,
			);
		});
	});

	/**
	 * The socket listener order.updateCarrierStatus is open to store logins
	 * too, and DeliveryCompleted marks the order paid.
	 */
	describe('updateCarrierStatus', () => {
		beforeEach(() => {
			stored.carrier = CARRIER;
			stored.carrierStatus = OrderCarrierStatus.NoCarrier;
		});

		it("refuses store A's login on store B's order and writes nothing", async () => {
			await expect(
				as(storeA, () =>
					service.updateCarrierStatus(
						ORDER_ID,
						OrderCarrierStatus.DeliveryCompleted,
					),
				),
			).rejects.toThrow(
				/^Not allowed: order .* belongs to another store$/,
			);

			unchanged();
			expect(stored.carrierStatus).toBe(OrderCarrierStatus.NoCarrier);
		});

		it.each([
			['store B, its own order', storeB],
			['an admin', staffAdmin],
			[
				'a carrier',
				{
					tenantId: TENANT,
					actor: { id: CARRIER, role: 'carrier' },
				} as TenantCtx,
			],
			['the server itself (no login)', server],
		])('changes the carrier status for %s', async (_who, ctx) => {
			const order = await as(ctx, () =>
				service.updateCarrierStatus(
					ORDER_ID,
					OrderCarrierStatus.CarrierSelectedOrder,
				),
			);

			expect(order.carrierStatus).toBe(
				OrderCarrierStatus.CarrierSelectedOrder,
			);
			expect(stored.carrierStatus).toBe(
				OrderCarrierStatus.CarrierSelectedOrder,
			);
		});
	});
});
