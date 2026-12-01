import 'reflect-metadata';
import OrderCarrierStatus from '@modules/server.common/enums/OrderCarrierStatus';
import OrderWarehouseStatus from '@modules/server.common/enums/OrderWarehouseStatus';

// Keep the heavy service graph (mongoose models, env, router wiring) out of
// this unit test, as OrdersService.cancel.spec.ts does: only
// `updateCarrierStatus()` and `updateWarehouseStatus()` are exercised,
// against one order held in memory.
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

const ORDER_ID = '5f1a2b3c4d5e6f7a8b9c0d1e';

/**
 * Stand-in for the orders collection holding one order. Its findOneAndUpdate
 * applies the filter the way MongoDB does for the operators used here (plain
 * equality, $ne and $in, where a null in $in also matches a missing field): a
 * write whose filter does not match changes nothing and resolves to null.
 * `writes` lists the updates that matched.
 */
function fakeOrdersModel(stored: Record<string, any>) {
	const writes: Record<string, any>[] = [];

	const isOperator = (condition: any, operator: string) =>
		condition != null &&
		typeof condition === 'object' &&
		operator in condition;

	const matches = (filter: Record<string, any>) =>
		Object.keys(filter).every((key) => {
			const condition = filter[key];

			if (isOperator(condition, '$ne')) {
				return stored[key] !== condition.$ne;
			}

			if (isOperator(condition, '$in')) {
				return condition.$in.some((value: any) =>
					value === null
						? stored[key] == null
						: stored[key] === value,
				);
			}

			return (
				stored[key] != null && String(stored[key]) === String(condition)
			);
		});

	return {
		writes,
		findOneAndUpdate: jest.fn((filter: any, updateObj: any) => ({
			lean: () => ({
				exec: async () => {
					if (!matches(filter)) {
						return null;
					}

					writes.push(updateObj);
					Object.assign(stored, updateObj);

					return { ...stored };
				},
			}),
		})),
	};
}

describe('OrdersService.updateCarrierStatus delivery time estimate', () => {
	let stored: Record<string, any>;
	let findOneAndUpdate: jest.Mock;
	let service: OrdersService;

	// with the carrierId getter of the Order entity
	const read = () => ({
		id: ORDER_ID,
		...stored,
		carrierId: stored.carrier ?? null,
	});

	beforeEach(() => {
		stored = {
			_id: ORDER_ID,
			warehouse: 'w1',
			carrier: 'c1',
			isCancelled: false,
			isPaid: false,
			carrierStatus: OrderCarrierStatus.CarrierStartDelivery,
			warehouseStatus: OrderWarehouseStatus.GivenToCarrier,
			deliveryTimeEstimate: 900,
		};

		findOneAndUpdate = fakeOrdersModel(stored).findOneAndUpdate;

		service = new OrdersService(
			{} as any,
			{} as any,
			{ increaseNumberOfDeliveries: jest.fn() } as any,
			{} as any,
			{} as any,
			{} as any,
		);

		(service as any)._throwIfNotExists = jest.fn(async () => undefined);
		(service as any)._get = jest.fn(async () => read());
		(service as any).getCurrent = jest.fn(async () => read());
		(service as any).Model = { findOneAndUpdate };
		(service as any).existence = { next: jest.fn() };
	});

	it.each([
		['delivered', OrderCarrierStatus.DeliveryCompleted],
		['returned with an issue', OrderCarrierStatus.IssuesDuringDelivery],
	])(
		'resets the estimate to 0 when the carrier app marks an order %s',
		async (_label, status: OrderCarrierStatus) => {
			await service.updateCarrierStatus(ORDER_ID, status);

			expect(findOneAndUpdate).toHaveBeenCalledTimes(1);
			expect(findOneAndUpdate.mock.calls[0][1]).toMatchObject({
				carrierStatus: status,
				deliveryTimeEstimate: 0,
			});
			expect(stored.deliveryTimeEstimate).toBe(0);
		},
	);

	it('resets the estimate to 0 when the client refuses the order', async () => {
		stored.carrierStatus = OrderCarrierStatus.CarrierArrivedToCustomer;

		await service.updateCarrierStatus(
			ORDER_ID,
			OrderCarrierStatus.ClientRefuseTakingOrder,
		);

		expect(stored.deliveryTimeEstimate).toBe(0);
	});

	it('keeps the estimate while the carrier is still on the way', async () => {
		await service.updateCarrierStatus(
			ORDER_ID,
			OrderCarrierStatus.CarrierArrivedToCustomer,
		);

		expect(findOneAndUpdate.mock.calls[0][1]).not.toHaveProperty(
			'deliveryTimeEstimate',
		);
		expect(stored.deliveryTimeEstimate).toBe(900);
	});
});

/**
 * Two status changes of one order at once (a carrier app retry, a double tap,
 * or the carrier and an admin): both read the order before either writes
 * (T-2997). The write of each matches only the status it read, so the second
 * write changes nothing: it can not overwrite the final status the first one
 * wrote, nor count the delivery a second time.
 */
describe('OrdersService status writes and a status changed after the read', () => {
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
		// carrier c1 arrived at the customer with the order
		stored = {
			_id: ORDER_ID,
			warehouse: 'w1',
			carrier: 'c1',
			isCancelled: false,
			isPaid: false,
			carrierStatus: OrderCarrierStatus.CarrierArrivedToCustomer,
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

	/** The next call reads the order, then `meanwhile` lands before its write. */
	const changedAfterTheRead = (meanwhile: () => void) => {
		get.mockImplementationOnce(async () => {
			const order = read();
			meanwhile();
			return order;
		});
	};

	/** Each of the `calls` calls reads the order before any of them writes. */
	const readTogether = (calls: number) => {
		let reads = 0;
		let allRead!: () => void;
		const done = new Promise<void>((resolve) => (allRead = resolve));

		get.mockImplementation(async () => {
			const order = read();

			if (++reads === calls) {
				allRead();
			}

			await done;
			return order;
		});
	};

	/** The `key` status of the order each call returned, or its error message. */
	const outcomes = (calls: Promise<Record<string, any>>[], key: string) =>
		Promise.all(
			calls.map((call) =>
				call.then(
					(order) => order[key],
					(err: Error) => err.message,
				),
			),
		);

	describe('updateCarrierStatus', () => {
		const setCarrierStatus = (status: OrderCarrierStatus) =>
			service.updateCarrierStatus(ORDER_ID, status);

		/** What another call that delivered the order wrote. */
		const delivered = () =>
			Object.assign(stored, {
				carrierStatus: OrderCarrierStatus.DeliveryCompleted,
				isPaid: true,
				deliveryTime: 1000,
			});

		it('does not overwrite a delivery another call wrote after the read', async () => {
			changedAfterTheRead(delivered);

			await expect(
				setCarrierStatus(OrderCarrierStatus.IssuesDuringDelivery),
			).rejects.toThrow(
				/^Order .* changed its carrier status meanwhile, so its carrier status did not change!$/,
			);

			expect(model.findOneAndUpdate).toHaveBeenCalledTimes(1);
			expect(model.findOneAndUpdate.mock.calls[0][0]).toMatchObject({
				carrier: 'c1',
				carrierStatus: OrderCarrierStatus.CarrierArrivedToCustomer,
			});
			expect(model.writes).toEqual([]);
			expect(stored).toMatchObject({
				carrierStatus: OrderCarrierStatus.DeliveryCompleted,
				isPaid: true,
				deliveryTime: 1000,
			});
			expect(stored.finishedProcessingTime).toBeUndefined();
			expect(existenceNext).not.toHaveBeenCalled();
		});

		it('returns the order delivered meanwhile and does not count the delivery again', async () => {
			changedAfterTheRead(delivered);

			const order = await setCarrierStatus(
				OrderCarrierStatus.DeliveryCompleted,
			);

			expect(order).toMatchObject({
				carrierStatus: OrderCarrierStatus.DeliveryCompleted,
				isPaid: true,
				deliveryTime: 1000,
			});
			expect(model.writes).toEqual([]);
			expect(
				carriersService.increaseNumberOfDeliveries,
			).not.toHaveBeenCalled();
			expect(existenceNext).not.toHaveBeenCalled();
		});

		it('counts one delivery for two DeliveryCompleted calls at once', async () => {
			readTogether(2);

			expect(
				await outcomes(
					[
						setCarrierStatus(OrderCarrierStatus.DeliveryCompleted),
						setCarrierStatus(OrderCarrierStatus.DeliveryCompleted),
					],
					'carrierStatus',
				),
			).toEqual([
				OrderCarrierStatus.DeliveryCompleted,
				OrderCarrierStatus.DeliveryCompleted,
			]);

			expect(model.writes).toHaveLength(1);
			expect(
				carriersService.increaseNumberOfDeliveries,
			).toHaveBeenCalledTimes(1);
			expect(
				carriersService.increaseNumberOfDeliveries,
			).toHaveBeenCalledWith('c1', 1);
			expect(existenceNext).toHaveBeenCalledTimes(1);
		});

		it('keeps the status of the one call that wrote when a delivery and an issue come at once', async () => {
			readTogether(2);

			const [delivery, issue] = await outcomes(
				[
					setCarrierStatus(OrderCarrierStatus.DeliveryCompleted),
					setCarrierStatus(OrderCarrierStatus.IssuesDuringDelivery),
				],
				'carrierStatus',
			);

			const changedMeanwhile = expect.stringMatching(
				/changed its carrier status meanwhile/,
			);
			expect(model.writes).toHaveLength(1);
			expect(existenceNext).toHaveBeenCalledTimes(1);

			if (delivery === OrderCarrierStatus.DeliveryCompleted) {
				expect(issue).toEqual(changedMeanwhile);
				expect(stored).toMatchObject({
					carrierStatus: OrderCarrierStatus.DeliveryCompleted,
					isPaid: true,
				});
				expect(
					carriersService.increaseNumberOfDeliveries,
				).toHaveBeenCalledTimes(1);
			} else {
				expect(delivery).toEqual(changedMeanwhile);
				expect(issue).toBe(OrderCarrierStatus.IssuesDuringDelivery);
				expect(stored).toMatchObject({
					carrierStatus: OrderCarrierStatus.IssuesDuringDelivery,
					isPaid: false,
				});
				expect(
					carriersService.increaseNumberOfDeliveries,
				).not.toHaveBeenCalled();
			}
		});

		it('still says the order is cancelled when a cancel landed after the read', async () => {
			changedAfterTheRead(() => (stored.isCancelled = true));

			await expect(
				setCarrierStatus(OrderCarrierStatus.DeliveryCompleted),
			).rejects.toThrow(/is cancelled/);

			expect(model.writes).toEqual([]);
			expect(
				carriersService.increaseNumberOfDeliveries,
			).not.toHaveBeenCalled();
		});

		it('reads a missing carrier status as NoCarrier and writes over it', async () => {
			delete stored.carrierStatus;

			const order = await setCarrierStatus(
				OrderCarrierStatus.CarrierSelectedOrder,
			);

			expect(order.carrierStatus).toBe(
				OrderCarrierStatus.CarrierSelectedOrder,
			);
			expect(model.findOneAndUpdate.mock.calls[0][0]).toMatchObject({
				carrierStatus: { $in: [OrderCarrierStatus.NoCarrier, null] },
			});
			expect(model.writes).toHaveLength(1);
		});
	});

	describe('updateWarehouseStatus', () => {
		beforeEach(() => {
			// the store is packing the order, which has no carrier yet
			delete stored.carrier;
			stored.carrierStatus = OrderCarrierStatus.NoCarrier;
			stored.warehouseStatus = OrderWarehouseStatus.PackagingFinished;
		});

		const setWarehouseStatus = (status: OrderWarehouseStatus) =>
			service.updateWarehouseStatus(ORDER_ID, status);

		/** What another call that gave the order to the customer wrote. */
		const givenToCustomer = () =>
			Object.assign(stored, {
				warehouseStatus: OrderWarehouseStatus.GivenToCustomer,
				isPaid: true,
				finishedProcessingTime: 1000,
			});

		it('does not overwrite a hand-over another call wrote after the read', async () => {
			changedAfterTheRead(givenToCustomer);

			await expect(
				setWarehouseStatus(OrderWarehouseStatus.PackagingFailed),
			).rejects.toThrow(
				/^Order .* changed its store status meanwhile, so its store status did not change!$/,
			);

			expect(model.findOneAndUpdate).toHaveBeenCalledTimes(1);
			expect(model.findOneAndUpdate.mock.calls[0][0]).toMatchObject({
				warehouseStatus: OrderWarehouseStatus.PackagingFinished,
			});
			expect(model.writes).toEqual([]);
			expect(stored).toMatchObject({
				warehouseStatus: OrderWarehouseStatus.GivenToCustomer,
				isPaid: true,
				finishedProcessingTime: 1000,
			});
			expect(existenceNext).not.toHaveBeenCalled();
		});

		it('returns the order given to the customer meanwhile and writes nothing', async () => {
			changedAfterTheRead(givenToCustomer);

			const order = await setWarehouseStatus(
				OrderWarehouseStatus.GivenToCustomer,
			);

			expect(order).toMatchObject({
				warehouseStatus: OrderWarehouseStatus.GivenToCustomer,
				isPaid: true,
				finishedProcessingTime: 1000,
			});
			expect(model.writes).toEqual([]);
			expect(existenceNext).not.toHaveBeenCalled();
		});

		it('writes once for two GivenToCustomer calls at once', async () => {
			readTogether(2);

			expect(
				await outcomes(
					[
						setWarehouseStatus(
							OrderWarehouseStatus.GivenToCustomer,
						),
						setWarehouseStatus(
							OrderWarehouseStatus.GivenToCustomer,
						),
					],
					'warehouseStatus',
				),
			).toEqual([
				OrderWarehouseStatus.GivenToCustomer,
				OrderWarehouseStatus.GivenToCustomer,
			]);

			expect(model.writes).toHaveLength(1);
			expect(existenceNext).toHaveBeenCalledTimes(1);
		});

		it('keeps the status of the one call that wrote when a hand-over and a failure come at once', async () => {
			readTogether(2);

			const [handOver, failure] = await outcomes(
				[
					setWarehouseStatus(OrderWarehouseStatus.GivenToCustomer),
					setWarehouseStatus(OrderWarehouseStatus.PackagingFailed),
				],
				'warehouseStatus',
			);

			const changedMeanwhile = expect.stringMatching(
				/changed its store status meanwhile/,
			);
			expect(model.writes).toHaveLength(1);
			expect(existenceNext).toHaveBeenCalledTimes(1);

			if (handOver === OrderWarehouseStatus.GivenToCustomer) {
				expect(failure).toEqual(changedMeanwhile);
				expect(stored).toMatchObject({
					warehouseStatus: OrderWarehouseStatus.GivenToCustomer,
					isPaid: true,
				});
			} else {
				expect(handOver).toEqual(changedMeanwhile);
				expect(failure).toBe(OrderWarehouseStatus.PackagingFailed);
				expect(stored).toMatchObject({
					warehouseStatus: OrderWarehouseStatus.PackagingFailed,
					isPaid: false,
				});
			}
		});

		it('still says the order is cancelled when a cancel landed after the read', async () => {
			changedAfterTheRead(() => (stored.isCancelled = true));

			await expect(
				setWarehouseStatus(OrderWarehouseStatus.GivenToCustomer),
			).rejects.toThrow(/is cancelled/);

			expect(model.writes).toEqual([]);
			expect(stored.isPaid).toBe(false);
		});

		it('reads a missing store status as NoStatus and writes over it', async () => {
			delete stored.warehouseStatus;

			const order = await setWarehouseStatus(
				OrderWarehouseStatus.ReadyForProcessing,
			);

			expect(order.warehouseStatus).toBe(
				OrderWarehouseStatus.ReadyForProcessing,
			);
			expect(model.findOneAndUpdate.mock.calls[0][0]).toMatchObject({
				warehouseStatus: { $in: [OrderWarehouseStatus.NoStatus, null] },
			});
			expect(model.writes).toHaveLength(1);
		});
	});
});
