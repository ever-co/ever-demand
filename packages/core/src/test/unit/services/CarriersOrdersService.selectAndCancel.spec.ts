import 'reflect-metadata';
import sift from 'sift';
import { of } from 'rxjs';

// Keep the heavy service graph (mongoose models, env, router wiring) out of
// this unit test, as CarriersOrdersService.updateStatus.spec.ts does. Orders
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
import OrderCarrierStatus from '@modules/server.common/enums/OrderCarrierStatus';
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
	isCancelled: boolean;
	isDeleted: boolean;
	user?: any;
	deliveryTimeEstimate?: number;
}

interface SampleStore {
	_id: string;
	id: string;
	carrierCompetition: boolean;
}

interface SampleCarrier {
	_id: string;
	id: string;
	status: CarrierStatus;
}

const carrierId = 'carrier-1';
const otherCarrierId = 'carrier-2';
const plainStoreId = 'plain-store';
const competitionStoreId = 'competition-store';

const stores: SampleStore[] = [
	{ _id: plainStoreId, id: plainStoreId, carrierCompetition: false },
	{
		_id: competitionStoreId,
		id: competitionStoreId,
		carrierCompetition: true,
	},
];

function sampleOrder(
	id: string,
	overrides: Partial<
		Omit<SampleOrder, '_id' | 'id' | 'warehouseId' | 'carrierId'>
	> = {}
): SampleOrder {
	const order = {
		warehouse: plainStoreId,
		carrierStatus: OrderCarrierStatus.NoCarrier,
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

/**
 * A copy of the order with `$set` fields and `$unset` applied, the way
 * MongoDB applies an update. The order passed in is not changed.
 */
function applyUpdate(order: SampleOrder, updateObj: any): SampleOrder {
	const { $unset, ...set } = updateObj;
	const updated: any = { ...order, ...set };

	Object.keys($unset || {}).forEach((key) => delete updated[key]);
	updated.carrierId = updated.carrier || null;

	return updated;
}

describe('CarriersOrdersService.selectedForDelivery and cancelDelivery', () => {
	const carrier: { id: string; geoLocation?: any } = { id: carrierId };

	let orders: SampleOrder[];
	/** The carrier's record, as `carriersService` stores it */
	let storedCarrier: SampleCarrier;
	let beforeWrite: () => void;
	let service: CarriersOrdersService;
	let find: jest.Mock;
	let updateMultiple: jest.Mock;
	let updateMultipleByIds: jest.Mock;
	let updateCarrier: jest.Mock;

	beforeEach(() => {
		orders = [];
		storedCarrier = {
			_id: carrierId,
			id: carrierId,
			status: CarrierStatus.Offline,
		};
		delete carrier.geoLocation;
		// Runs between the read and the write of an update, to stand for
		// another carrier's call that lands in between.
		beforeWrite = () => undefined;

		const matching = <T>(items: T[], conditions: any) => {
			const test = sift(conditions);
			return items.filter((item) => test(item));
		};

		find = jest.fn(async (conditions: any) => matching(orders, conditions));

		// Like `DBService.updateMultiple`: read the matching orders, write with
		// the same filter, then return the orders it read as they are now.
		updateMultiple = jest.fn(async (findObj: any, updateObj: any) => {
			const foundIds = matching(orders, findObj).map((order) => order.id);

			beforeWrite();

			const test = sift(findObj);
			orders = orders.map((order) =>
				test(order) ? applyUpdate(order, updateObj) : order
			);

			return orders.filter((order) => foundIds.includes(order.id));
		});

		updateMultipleByIds = jest.fn(async (ids: string[], updateObj: any) => {
			beforeWrite();

			orders = orders.map((order) =>
				ids.includes(order.id) ? applyUpdate(order, updateObj) : order
			);

			return orders.filter((order) => ids.includes(order.id));
		});

		updateCarrier = jest.fn(async () => carrier);

		const setCarrierStatus = (status: CarrierStatus) => {
			storedCarrier = { ...storedCarrier, status };
			return { ...storedCarrier };
		};

		const carriersService = {
			get: jest.fn(() => of(carrier)),
			throwIfNotExists: jest.fn(async () => undefined),
			update: updateCarrier,
			getCurrent: jest.fn(async () => ({ ...storedCarrier })),
			// The rules of `CarriersService.updateStatus` (T-3003, tested in
			// CarriersService.updateStatus.spec.ts): admins and the server
			// write any status, a carrier login is refused while Blocked.
			updateStatus: jest.fn(
				async (_id: string, status: CarrierStatus) => {
					if (
						TenantContext.actor()?.role === 'carrier' &&
						storedCarrier.status === CarrierStatus.Blocked
					) {
						throw new Error(
							`Not allowed: carrier ${carrierId} is blocked, only an admin unblocks it`
						);
					}

					return setCarrierStatus(status);
				}
			),
			// Like `DBService.updateOne`: one write that checks `findObj`, and
			// the carrier after it, or null when the write matched nothing.
			updateOne: jest.fn(async (findObj: any, updateObj: any) => {
				if (!sift(findObj)(storedCarrier)) {
					return null;
				}

				return setCarrierStatus((updateObj.$set ?? updateObj).status);
			}),
		};

		const warehousesService = {
			find: jest.fn(async (conditions: any) =>
				matching(stores, conditions)
			),
		};

		service = new CarriersOrdersService(
			carriersService as any,
			{} as any,
			{ find, updateMultiple, updateMultipleByIds } as any,
			{} as any,
			{} as any,
			warehousesService as any
		);
	});

	describe('selectedForDelivery', () => {
		async function select(
			order: SampleOrder,
			carrierCompetition?: boolean
		) {
			orders = [order];

			return service.selectedForDelivery(
				carrierId,
				[order.id],
				carrierCompetition
			);
		}

		function lastSelectCall() {
			expect(updateMultiple).toHaveBeenCalledTimes(1);

			const [findObj, updateObj] = updateMultiple.mock.calls[0];

			return {
				updateObj,
				matches: (order: SampleOrder) => sift(findObj)(order),
			};
		}

		it('assigns an order no carrier has taken yet', async () => {
			const order = sampleOrder('free');

			await select(order);

			const { matches, updateObj } = lastSelectCall();
			expect(matches(order)).toBe(true);
			expect(updateObj).toEqual({
				carrier: carrierId,
				carrierStatus: OrderCarrierStatus.CarrierSelectedOrder,
			});
		});

		it('accepts an order the same carrier already selected', async () => {
			const order = sampleOrder('mine', {
				carrier: carrierId,
				carrierStatus: OrderCarrierStatus.CarrierSelectedOrder,
			});

			await select(order);

			expect(lastSelectCall().matches(order)).toBe(true);
		});

		it.each([
			['a cancelled order', { isCancelled: true }],
			['a deleted order', { isDeleted: true }],
			[
				'a delivered order',
				{
					carrier: carrierId,
					carrierStatus: OrderCarrierStatus.DeliveryCompleted,
				},
			],
			[
				'an order already picked up',
				{
					carrier: otherCarrierId,
					carrierStatus: OrderCarrierStatus.CarrierPickedUpOrder,
				},
			],
			[
				"another carrier's selected order in a store without competition",
				{
					carrier: otherCarrierId,
					carrierStatus: OrderCarrierStatus.CarrierSelectedOrder,
				},
			],
		])(
			'rejects %s and changes nothing',
			async (_label, overrides: Partial<SampleOrder>) => {
				const order = sampleOrder('taken', overrides);

				await expect(select(order)).rejects.toThrow(
					'Orders are no longer available'
				);

				expect(lastSelectCall().matches(order)).toBe(false);
				expect(updateMultipleByIds).not.toHaveBeenCalled();
			}
		);

		it("lets a carrier take another carrier's selected order in a competition store", async () => {
			const order = sampleOrder('contested', {
				warehouse: competitionStoreId,
				carrier: otherCarrierId,
				carrierStatus: OrderCarrierStatus.CarrierSelectedOrder,
			});

			await select(order, true);

			const { matches, updateObj } = lastSelectCall();
			expect(matches(order)).toBe(true);
			expect(updateObj).toEqual({
				carrier: carrierId,
				carrierStatus: OrderCarrierStatus.CarrierPickedUpOrder,
			});
		});

		describe('delivery time estimate', () => {
			const geoLocation = (lng: number, lat: number) => ({
				loc: { type: 'Point', coordinates: [lng, lat] },
			});

			beforeEach(() => {
				carrier.geoLocation = geoLocation(0, 0);
			});

			it('is stored when a competition pick-up takes the order', async () => {
				const order = sampleOrder('contested', {
					warehouse: competitionStoreId,
					user: { geoLocation: geoLocation(0, 0.01) },
				});

				await select(order, true);

				expect(orders[0].carrierStatus).toBe(
					OrderCarrierStatus.CarrierPickedUpOrder
				);
				expect(orders[0].deliveryTimeEstimate).toBeGreaterThan(0);
			});

			it('is not stored when a carrier only selects the order', async () => {
				const order = sampleOrder('free', {
					user: { geoLocation: geoLocation(0, 0.01) },
				});

				await select(order);

				expect(updateMultiple).toHaveBeenCalledTimes(1);
				expect(orders[0].deliveryTimeEstimate).toBeUndefined();
			});
		});

		it("does not let a late carrier overwrite the competition winner's pick-up", async () => {
			const order = sampleOrder('won', {
				warehouse: competitionStoreId,
				carrier: otherCarrierId,
				carrierStatus: OrderCarrierStatus.CarrierPickedUpOrder,
			});

			await expect(select(order, true)).rejects.toThrow(
				'Orders are no longer available'
			);

			expect(lastSelectCall().matches(order)).toBe(false);
		});

		it('rejects the carrier that loses a race for the same free order', async () => {
			const order = sampleOrder('raced', {
				warehouse: competitionStoreId,
			});

			// The other carrier picks the order up after this call read it
			// and before it writes.
			beforeWrite = () => {
				orders = orders.map((current) =>
					applyUpdate(current, {
						carrier: otherCarrierId,
						carrierStatus: OrderCarrierStatus.CarrierPickedUpOrder,
					})
				);
			};

			await expect(select(order, true)).rejects.toThrow(
				'Orders are no longer available'
			);

			expect(orders[0].carrier).toBe(otherCarrierId);
		});

		it('updates only the orders still available when some are not', async () => {
			const free = sampleOrder('free');
			const delivered = sampleOrder('delivered', {
				carrier: carrierId,
				carrierStatus: OrderCarrierStatus.DeliveryCompleted,
			});
			orders = [free, delivered];

			await service.selectedForDelivery(carrierId, [
				free.id,
				delivered.id,
			]);

			const { matches } = lastSelectCall();
			expect(matches(free)).toBe(true);
			expect(matches(delivered)).toBe(false);
		});
	});

	describe('cancelDelivery', () => {
		// cancelDelivery hands the order ids to skipOrders, which only takes
		// 24-character hex ObjectId strings and stores them in lower case.

		/** Cancels the order and returns it as it is afterwards. */
		async function cancel(order: SampleOrder) {
			orders = [order];

			await service.cancelDelivery(carrierId, [order.id]);

			return orders[0];
		}

		function skippedOrderIds(): string[] {
			expect(updateCarrier).toHaveBeenCalledTimes(1);

			return updateCarrier.mock.calls[0][1].$addToSet.skippedOrderIds
				.$each;
		}

		it.each([
			['selected', OrderCarrierStatus.CarrierSelectedOrder],
			['picked up', OrderCarrierStatus.CarrierPickedUpOrder],
			['in delivery', OrderCarrierStatus.CarrierStartDelivery],
		])(
			'unassigns an order of the carrier that is %s',
			async (_label, carrierStatus: OrderCarrierStatus) => {
				const order = sampleOrder('5f1a2b3c4d5e6f7a8b9c0d01', {
					carrier: carrierId,
					carrierStatus,
				});

				const after = await cancel(order);

				expect(after.carrier).toBeUndefined();
				expect(after.carrierStatus).toBe(OrderCarrierStatus.NoCarrier);
				expect(skippedOrderIds()).toEqual([order.id.toLowerCase()]);
			}
		);

		it('clears the delivery time estimate of an order it gives back', async () => {
			// skipOrders only takes real ObjectId strings
			const order = sampleOrder('5f1a2b3c4d5e6f7a8b9c0d1e', {
				carrier: carrierId,
				carrierStatus: OrderCarrierStatus.CarrierStartDelivery,
				deliveryTimeEstimate: 900,
			});

			const after = await cancel(order);

			expect(after.carrierStatus).toBe(OrderCarrierStatus.NoCarrier);
			expect(after.deliveryTimeEstimate).toBe(0);
		});

		it("leaves another carrier's order alone", async () => {
			const order = sampleOrder('5f1a2b3c4d5e6f7a8b9c0d02', {
				carrier: otherCarrierId,
				carrierStatus: OrderCarrierStatus.CarrierSelectedOrder,
			});

			expect(await cancel(order)).toEqual(order);
		});

		it('leaves a delivered order alone', async () => {
			const order = sampleOrder('5f1a2b3c4d5e6f7a8b9c0d03', {
				carrier: carrierId,
				carrierStatus: OrderCarrierStatus.DeliveryCompleted,
			});

			expect(await cancel(order)).toEqual(order);
		});

		it('leaves an order alone that another carrier takes before the write', async () => {
			const order = sampleOrder('5f1a2b3c4d5e6f7a8b9c0d04', {
				warehouse: competitionStoreId,
				carrier: carrierId,
				carrierStatus: OrderCarrierStatus.CarrierSelectedOrder,
			});

			beforeWrite = () => {
				orders = orders.map((current) =>
					applyUpdate(current, {
						carrier: otherCarrierId,
						carrierStatus: OrderCarrierStatus.CarrierPickedUpOrder,
					})
				);
			};

			const after = await cancel(order);

			expect(after.carrier).toBe(otherCarrierId);
			expect(after.carrierStatus).toBe(
				OrderCarrierStatus.CarrierPickedUpOrder
			);
		});

		it('still skips a competition order the carrier gives up without taking it', async () => {
			// In a competition store the carrier app offers Cancel on a free
			// order (drive-to-warehouse and get-product). The order must stop
			// being offered to this carrier, as it was before the filter.
			const order = sampleOrder('5f1a2b3c4d5e6f7a8b9c0d05', {
				warehouse: competitionStoreId,
			});

			expect(await cancel(order)).toEqual(order);
			expect(skippedOrderIds()).toEqual([order.id.toLowerCase()]);
		});

		describe("the carrier's status", () => {
			const TENANT = '0000000000000000000000aa';

			// The admin app cancels a carrier's delivery to free its orders
			// (carrier-orders-status), the carrier app its own
			// (drive-to-warehouse); the server's own calls have no login.
			const callers: [string, TenantCtx][] = [
				[
					'an admin',
					{
						tenantId: TENANT,
						actor: {
							id: 'admin1',
							role: 'admin',
							tenantRole: 'staff',
						},
					},
				],
				[
					'the carrier itself',
					{
						tenantId: TENANT,
						actor: { id: carrierId, role: 'carrier' },
					},
				],
				['the server', { tenantId: TENANT }],
			];

			/**
			 * `ctx` cancels the delivery of an order the carrier selected.
			 * Returns the carrier the call answers and the order afterwards.
			 */
			async function cancelAs(ctx: TenantCtx) {
				const order = sampleOrder('5f1a2b3c4d5e6f7a8b9c0d06', {
					carrier: carrierId,
					carrierStatus: OrderCarrierStatus.CarrierSelectedOrder,
				});
				orders = [order];

				const returned = await TenantContext.run(ctx, () =>
					service.cancelDelivery(carrierId, [order.id])
				);

				return { returned, order: orders[0] };
			}

			it.each(callers)(
				'stays Blocked when %s cancels its delivery, and the order is free',
				async (_label, ctx: TenantCtx) => {
					storedCarrier.status = CarrierStatus.Blocked;

					const { returned, order } = await cancelAs(ctx);

					expect(returned.status).toBe(CarrierStatus.Blocked);
					expect(storedCarrier.status).toBe(CarrierStatus.Blocked);
					expect(order.carrier).toBeUndefined();
					expect(order.carrierStatus).toBe(
						OrderCarrierStatus.NoCarrier
					);
					expect(skippedOrderIds()).toEqual([order.id]);
				}
			);

			it.each(callers)(
				'stays Blocked when an admin blocks the carrier while %s cancels its delivery',
				async (_label, ctx: TenantCtx) => {
					// the block lands while the orders are given back
					beforeWrite = () => {
						storedCarrier.status = CarrierStatus.Blocked;
					};

					const { returned, order } = await cancelAs(ctx);

					expect(returned.status).toBe(CarrierStatus.Blocked);
					expect(storedCarrier.status).toBe(CarrierStatus.Blocked);
					expect(order.carrierStatus).toBe(
						OrderCarrierStatus.NoCarrier
					);
				}
			);

			it.each(
				callers.flatMap(([label, ctx]) =>
					[CarrierStatus.Offline, CarrierStatus.Online].map(
						(status) =>
							[label, CarrierStatus[status], status, ctx] as const
					)
				)
			)(
				'goes Online when %s cancels the delivery of a carrier that is %s',
				async (_label, _statusLabel, status, ctx: TenantCtx) => {
					storedCarrier.status = status;

					const { returned, order } = await cancelAs(ctx);

					expect(returned.status).toBe(CarrierStatus.Online);
					expect(storedCarrier.status).toBe(CarrierStatus.Online);
					expect(order.carrierStatus).toBe(
						OrderCarrierStatus.NoCarrier
					);
				}
			);
		});
	});
});
