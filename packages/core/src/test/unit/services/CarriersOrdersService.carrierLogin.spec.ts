import 'reflect-metadata';
import sift from 'sift';
import { of } from 'rxjs';

// Keep the heavy service graph (mongoose models, env, router wiring) out of
// this unit test, as CarriersOrdersService.selectAndCancel.spec.ts does.
// Orders and stores live in memory, and the filters the service hands to
// `ordersService` and `warehousesService` are applied to them with sift, the
// way MongoDB would apply them.
jest.mock('@pyro/io', () => ({
	asyncListener: () => () => undefined,
	observableListener: () => () => undefined,
	routerName: () => () => undefined,
}));
jest.mock('@pyro/db-server', () => ({
	DBService: class {},
	ExistenceEventType: { Created: 0, Updated: 1, Removed: 2 },
}));
jest.mock('../../../env', () => ({
	env: { STRIPE_SECRET_KEY: 'test-stripe-key' },
}));
jest.mock('../../../helpers/Log', () => ({
	createEverLogger: () => ({ info: jest.fn(), error: jest.fn() }),
}));
jest.mock('stripe', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('../../../services/warehouses', () => ({
	WarehousesService: class {},
	WarehousesProductsService: class {},
	WarehousesOrdersService: class {},
}));
jest.mock('../../../services/geo-locations', () => ({
	GeoLocationsOrdersService: class {},
}));
jest.mock('../../../services/users', () => ({ UsersService: class {} }));
jest.mock('../../../services/carriers/CarriersService', () => ({
	__esModule: true,
	default: class {},
}));
jest.mock('../../../services/products', () => ({ ProductsService: class {} }));

import DeliveryType from '@modules/server.common/enums/DeliveryType';
import OrderCarrierStatus from '@modules/server.common/enums/OrderCarrierStatus';
import OrderWarehouseStatus from '@modules/server.common/enums/OrderWarehouseStatus';
import { CarriersOrdersService } from '../../../services/carriers/CarriersOrdersService';
import { TenantContext, TenantCtx } from '../../../tenant/tenant-context';

interface SampleOrder {
	_id: string;
	id: string;
	warehouse: string;
	warehouseId: string;
	carrier?: string;
	carrierId: string | null;
	carrierStatus: OrderCarrierStatus;
	warehouseStatus: OrderWarehouseStatus;
	orderType: DeliveryType;
	isCancelled: boolean;
	isDeleted: boolean;
}

interface SampleStore {
	_id: string;
	id: string;
	carrierCompetition: boolean;
	isActive: boolean;
	isDeleted: boolean;
}

const TENANT = '0000000000000000000000aa';
const carrierId = 'carrier-1';
const otherCarrierId = 'carrier-2';
const activeStoreId = 'active-store';
const inactiveStoreId = 'inactive-store';
const deletedStoreId = 'deleted-store';
const competitionStoreId = 'competition-store';
const inactiveCompetitionStoreId = 'inactive-competition-store';

const store = (
	id: string,
	overrides: Partial<Omit<SampleStore, '_id' | 'id'>> = {},
): SampleStore => ({
	_id: id,
	id,
	carrierCompetition: false,
	isActive: true,
	isDeleted: false,
	...overrides,
});

const stores: SampleStore[] = [
	store(activeStoreId),
	store(inactiveStoreId, { isActive: false }),
	store(deletedStoreId, { isDeleted: true }),
	store(competitionStoreId, { carrierCompetition: true }),
	store(inactiveCompetitionStoreId, {
		carrierCompetition: true,
		isActive: false,
	}),
];

/** The carrier app: carrier 1's login. */
const carrierLogin: TenantCtx = {
	tenantId: TENANT,
	actor: { id: carrierId, role: 'carrier' },
};
const adminLogin: TenantCtx = {
	tenantId: TENANT,
	actor: { id: 'admin-1', role: 'admin', tenantRole: 'staff' },
};
/** the server's own calls (no login) */
const server: TenantCtx = { tenantId: TENANT };

/**
 * An order the carrier app offers (GeoLocationsOrdersService
 * .getOrdersForWork): a delivery order its active store has packed, without
 * a carrier.
 */
function sampleOrder(
	id: string,
	overrides: Partial<
		Omit<SampleOrder, '_id' | 'id' | 'warehouseId' | 'carrierId'>
	> = {},
): SampleOrder {
	const order = {
		warehouse: activeStoreId,
		carrierStatus: OrderCarrierStatus.NoCarrier,
		warehouseStatus: OrderWarehouseStatus.PackagingFinished,
		orderType: DeliveryType.Delivery,
		isCancelled: false,
		isDeleted: false,
		...overrides,
	};

	return {
		...order,
		_id: id,
		id,
		warehouseId: order.warehouse,
		carrierId: order.carrier || null,
	};
}

/** A copy of the order with the update applied, the way MongoDB applies it. */
function applyUpdate(order: SampleOrder, updateObj: any): SampleOrder {
	const updated: any = { ...order, ...updateObj };
	updated.carrierId = updated.carrier || null;

	return updated;
}

describe('CarriersOrdersService.selectedForDelivery with a carrier login', () => {
	const carrier = { id: carrierId };

	let orders: SampleOrder[];
	let beforeWrite: () => void;
	let service: CarriersOrdersService;
	let updateMultiple: jest.Mock;

	beforeEach(() => {
		orders = [];
		// Runs between the read and the write of an update, to stand for
		// another call that lands in between.
		beforeWrite = () => undefined;

		const matching = <T>(items: T[], conditions: any) => {
			const test = sift(conditions);
			return items.filter((item) => test(item));
		};

		// Like `DBService.updateMultiple`: read the matching orders, write with
		// the same filter, then return the orders it read as they are now.
		updateMultiple = jest.fn(async (findObj: any, updateObj: any) => {
			const foundIds = matching(orders, findObj).map((order) => order.id);

			beforeWrite();

			const test = sift(findObj);
			orders = orders.map((order) =>
				test(order) ? applyUpdate(order, updateObj) : order,
			);

			return orders.filter((order) => foundIds.includes(order.id));
		});

		service = new CarriersOrdersService(
			{ get: jest.fn(() => of(carrier)) } as any,
			{} as any,
			{
				find: jest.fn(async (conditions: any) =>
					matching(orders, conditions),
				),
				updateMultiple,
			} as any,
			{} as any,
			{} as any,
			{
				find: jest.fn(async (conditions: any) =>
					matching(stores, conditions),
				),
			} as any,
		);
	});

	/** Calls selectedForDelivery as `ctx` on the given orders. */
	function select(
		ctx: TenantCtx,
		given: SampleOrder[],
		carrierCompetition?: boolean,
	) {
		orders = given;

		return TenantContext.run(ctx, () =>
			service.selectedForDelivery(
				carrierId,
				given.map((order) => order.id),
				carrierCompetition,
			),
		);
	}

	const takenBy = (id: string) => ({
		carrier: id,
		carrierStatus: OrderCarrierStatus.CarrierSelectedOrder,
	});

	it('takes a packed delivery order of an active store', async () => {
		const order = sampleOrder('packed');

		await select(carrierLogin, [order]);

		expect(orders[0]).toMatchObject(takenBy(carrierId));
	});

	it.each([
		[
			'an order its store has not packed yet',
			{ warehouseStatus: OrderWarehouseStatus.NoStatus },
		],
		[
			'an order its store is still packing',
			{ warehouseStatus: OrderWarehouseStatus.PackagingStarted },
		],
		[
			'an order the store already handed to the customer',
			{ warehouseStatus: OrderWarehouseStatus.GivenToCustomer },
		],
		['a takeaway order', { orderType: DeliveryType.Takeaway }],
		['an order of an inactive store', { warehouse: inactiveStoreId }],
		['an order of a deleted store', { warehouse: deletedStoreId }],
	])(
		'refuses %s and leaves it unchanged',
		async (_label, overrides: Partial<SampleOrder>) => {
			const order = sampleOrder('not-offered', overrides);

			await expect(select(carrierLogin, [order])).rejects.toThrow(
				'Orders are no longer available',
			);

			expect(orders).toEqual([order]);
		},
	);

	it('takes only the offered orders of a mixed request', async () => {
		const packed = sampleOrder('packed');
		const unpacked = sampleOrder('unpacked', {
			warehouseStatus: OrderWarehouseStatus.NoStatus,
		});
		const takeaway = sampleOrder('takeaway', {
			orderType: DeliveryType.Takeaway,
		});
		const inactive = sampleOrder('inactive', {
			warehouse: inactiveStoreId,
		});

		await select(carrierLogin, [packed, unpacked, takeaway, inactive]);

		expect(orders).toEqual([
			applyUpdate(packed, takenBy(carrierId)),
			unpacked,
			takeaway,
			inactive,
		]);
	});

	it('refuses the order when its store hands it to the customer before the write', async () => {
		const order = sampleOrder('handed-over');

		beforeWrite = () => {
			orders = orders.map((current) => ({
				...current,
				warehouseStatus: OrderWarehouseStatus.GivenToCustomer,
			}));
		};

		await expect(select(carrierLogin, [order])).rejects.toThrow(
			'Orders are no longer available',
		);

		expect(orders[0]).toMatchObject({
			carrierId: null,
			carrierStatus: OrderCarrierStatus.NoCarrier,
		});
	});

	it('keeps an order an admin already gave this carrier, packed or not', async () => {
		const order = sampleOrder('assigned', {
			carrier: carrierId,
			carrierStatus: OrderCarrierStatus.CarrierSelectedOrder,
			warehouseStatus: OrderWarehouseStatus.NoStatus,
		});

		await select(carrierLogin, [order]);

		expect(orders[0]).toMatchObject(takenBy(carrierId));
	});

	describe('in a store where carriers compete for orders', () => {
		const contested = (
			overrides: Partial<
				Omit<SampleOrder, '_id' | 'id' | 'warehouseId' | 'carrierId'>
			> = {},
		) =>
			sampleOrder('contested', {
				warehouse: competitionStoreId,
				carrier: otherCarrierId,
				carrierStatus: OrderCarrierStatus.CarrierSelectedOrder,
				...overrides,
			});

		it("picks up another carrier's selected order that is packed for delivery", async () => {
			await select(carrierLogin, [contested()], true);

			expect(orders[0]).toMatchObject({
				carrier: carrierId,
				carrierStatus: OrderCarrierStatus.CarrierPickedUpOrder,
			});
		});

		it.each([
			[
				'its store has not packed yet',
				{ warehouseStatus: OrderWarehouseStatus.AllocationStarted },
			],
			['for takeaway', { orderType: DeliveryType.Takeaway }],
			['of an inactive store', { warehouse: inactiveCompetitionStoreId }],
		])(
			"refuses another carrier's selected order %s",
			async (_label, overrides: Partial<SampleOrder>) => {
				const order = contested(overrides);

				await expect(
					select(carrierLogin, [order], true),
				).rejects.toThrow('Orders are no longer available');

				expect(orders).toEqual([order]);
			},
		);
	});

	describe.each([
		['an admin', adminLogin],
		['the server itself (no login)', server],
	])('called by %s', (_label, ctx: TenantCtx) => {
		it('still assigns an unpacked takeaway order of an inactive store', async () => {
			const order = sampleOrder('any', {
				warehouse: inactiveStoreId,
				warehouseStatus: OrderWarehouseStatus.NoStatus,
				orderType: DeliveryType.Takeaway,
			});

			await select(ctx, [order]);

			expect(orders[0]).toMatchObject(takenBy(carrierId));
		});

		it("still lets a carrier pick up another carrier's unpacked order in a competition store", async () => {
			const order = sampleOrder('contested', {
				warehouse: inactiveCompetitionStoreId,
				carrier: otherCarrierId,
				carrierStatus: OrderCarrierStatus.CarrierSelectedOrder,
				warehouseStatus: OrderWarehouseStatus.NoStatus,
			});

			await select(ctx, [order], true);

			expect(orders[0]).toMatchObject({
				carrier: carrierId,
				carrierStatus: OrderCarrierStatus.CarrierPickedUpOrder,
			});
		});
	});
});
