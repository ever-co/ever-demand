import 'reflect-metadata';
import sift from 'sift';
import { of } from 'rxjs';

// Keep the heavy service graph (mongoose models, env, router wiring) out of
// this unit test, as CarriersOrdersService.carrierLogin.spec.ts does. Orders
// and stores live in memory, and the filters the service hands to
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

import CarrierStatus from '@modules/server.common/enums/CarrierStatus';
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

interface SampleCarrier {
	id: string;
	status: CarrierStatus;
	isActive: boolean;
}

const TENANT = '0000000000000000000000aa';
const carrierId = 'carrier-1';
const otherCarrierId = 'carrier-2';
const storeId = 'active-store';
const competitionStoreId = 'competition-store';

const stores = [
	{
		_id: storeId,
		id: storeId,
		carrierCompetition: false,
		isActive: true,
		isDeleted: false,
	},
	{
		_id: competitionStoreId,
		id: competitionStoreId,
		carrierCompetition: true,
		isActive: true,
		isDeleted: false,
	},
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
		warehouse: storeId,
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

/**
 * An admin blocks a carrier (status Blocked: banned from work) or sets it
 * inactive (isActive false: fired). Its carrier app, with the token it still
 * has, must not take new orders (T-3013). Admins and the server's own calls
 * keep giving that carrier orders.
 */
describe('CarriersOrdersService.selectedForDelivery for a blocked or inactive carrier', () => {
	let carrier: SampleCarrier;
	let orders: SampleOrder[];
	let service: CarriersOrdersService;
	let ordersService: { find: jest.Mock; updateMultiple: jest.Mock };

	beforeEach(() => {
		carrier = {
			id: carrierId,
			status: CarrierStatus.Online,
			isActive: true,
		};
		orders = [];

		const matching = <T>(items: T[], conditions: any) => {
			const test = sift(conditions);
			return items.filter((item) => test(item));
		};

		ordersService = {
			find: jest.fn(async (conditions: any) =>
				matching(orders, conditions),
			),
			// Like `DBService.updateMultiple`: write the matching orders, then
			// return them as they are now.
			updateMultiple: jest.fn(async (findObj: any, updateObj: any) => {
				const test = sift(findObj);
				const foundIds = orders
					.filter((order) => test(order))
					.map((order) => order.id);

				orders = orders.map((order) =>
					test(order) ? applyUpdate(order, updateObj) : order,
				);

				return orders.filter((order) => foundIds.includes(order.id));
			}),
		};

		service = new CarriersOrdersService(
			{ get: jest.fn(() => of({ ...carrier })) } as any,
			{} as any,
			ordersService as any,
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

	const refused = (id: string) =>
		`Not allowed: carrier ${id} is blocked or inactive, so it takes no new orders`;

	describe.each([
		['Blocked', { status: CarrierStatus.Blocked, isActive: true }],
		['inactive', { status: CarrierStatus.Online, isActive: false }],
		[
			'inactive and Offline',
			{ status: CarrierStatus.Offline, isActive: false },
		],
		[
			'Blocked and inactive',
			{ status: CarrierStatus.Blocked, isActive: false },
		],
	])('a %s carrier', (_label, state: Partial<SampleCarrier>) => {
		beforeEach(() => {
			Object.assign(carrier, state);
		});

		it('is refused a packed delivery order by its own login, and no order is written', async () => {
			const order = sampleOrder('packed');

			await expect(select(carrierLogin, [order])).rejects.toThrow(
				refused(carrierId),
			);

			expect(ordersService.find).not.toHaveBeenCalled();
			expect(ordersService.updateMultiple).not.toHaveBeenCalled();
			expect(orders).toEqual([order]);
		});

		it("is refused another carrier's order in a competition store by its own login, and no order is written", async () => {
			const order = sampleOrder('contested', {
				warehouse: competitionStoreId,
				carrier: otherCarrierId,
				carrierStatus: OrderCarrierStatus.CarrierSelectedOrder,
			});

			await expect(select(carrierLogin, [order], true)).rejects.toThrow(
				refused(carrierId),
			);

			expect(orders).toEqual([order]);
		});

		it('is refused a free packed order of a competition store by its own login, also with carrierCompetition, and no order is written', async () => {
			const order = sampleOrder('free', {
				warehouse: competitionStoreId,
			});

			await expect(select(carrierLogin, [order], true)).rejects.toThrow(
				refused(carrierId),
			);

			expect(orders).toEqual([order]);
		});

		it('still picks up ("Got product") an order of a competition store it selected before, with its own login', async () => {
			const order = sampleOrder('held', {
				warehouse: competitionStoreId,
				carrier: carrierId,
				carrierStatus: OrderCarrierStatus.CarrierSelectedOrder,
			});

			await select(carrierLogin, [order], true);

			expect(orders[0]).toMatchObject({
				carrier: carrierId,
				carrierStatus: OrderCarrierStatus.CarrierPickedUpOrder,
			});
		});

		it.each([
			['an admin', adminLogin],
			['the server itself (no login)', server],
		])('is still given an order by %s', async (_by, ctx: TenantCtx) => {
			const order = sampleOrder('assigned');

			await select(ctx, [order]);

			expect(orders[0]).toMatchObject(takenBy(carrierId));
		});
	});

	it.each([
		['Offline', CarrierStatus.Offline],
		['Online', CarrierStatus.Online],
	])(
		'lets an active %s carrier take a packed delivery order with its own login',
		async (_label, status: CarrierStatus) => {
			carrier.status = status;
			const order = sampleOrder('packed');

			const result = await select(carrierLogin, [order]);

			expect(result).toMatchObject({ id: carrierId });
			expect(orders[0]).toMatchObject(takenBy(carrierId));
		},
	);
});
