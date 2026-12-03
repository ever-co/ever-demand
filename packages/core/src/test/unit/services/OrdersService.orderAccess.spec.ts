import 'reflect-metadata';
import { BehaviorSubject, throwError, firstValueFrom } from 'rxjs';

// Keep the heavy service graph (mongoose models, env, router wiring) out of
// this unit test: the access check in front of each order listener is
// exercised, against one order held in memory.
jest.mock('@pyro/io', () => ({
	asyncListener: () => () => undefined,
	observableListener: () => () => undefined,
	routerName: () => () => undefined,
}));
// the order the stand-in DBService.get() reads, which OrdersService reads the
// order with before it checks who asks
// (`stream`: a subject the test pushes later versions of the order into)
const mockStored: { order: any; stream: any } = { order: null, stream: null };
jest.mock('@pyro/db-server', () => ({
	DBService: class {
		get() {
			// eslint-disable-next-line @typescript-eslint/no-var-requires
			return mockStored.stream ?? require('rxjs').of(mockStored.order);
		}
	},
	ExistenceEventType: { Updated: 'updated' },
}));
jest.mock('../../../env', () => ({
	env: { STRIPE_SECRET_KEY: 'test-stripe-key' },
}));
jest.mock('../../../helpers/Log', () => ({
	createEverLogger: () => ({
		info: jest.fn(),
		warn: jest.fn(),
		error: jest.fn(),
	}),
}));
jest.mock('../../../tenant/card-payments', () => ({
	assertCardPaymentsAvailable: () => undefined,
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
import { TenantContext } from '../../../tenant/tenant-context';
import type { TenantCtx } from '../../../tenant/tenant-context';
import { ORDER_NOT_ALLOWED_MESSAGE } from '../../../helpers/orderAccess';
import CarrierStatus from '@modules/server.common/enums/CarrierStatus';

const ORDER_ID = '5f1a2b3c4d5e6f7a8b9c0d1e';
const T = '0000000000000000000000aa';
/** the work after the access check is not the point here: reaching it is */
const PAST_ACCESS = 'reached the work after the access check';
const NOT_THERE = `Order with id '${ORDER_ID}' does not exists!`;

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
const carrierC2: Who = [
	'the unassigned carrier',
	{ id: 'carrierC2', role: 'carrier' },
];
const admin: Who = [
	'an admin',
	{ id: 'a', role: 'admin', tenantRole: 'staff' },
];

/** a carrier that takes new orders (not blocked, inactive or deleted) */
const activeCarrier = {
	status: CarrierStatus.Online,
	isActive: true,
	isDeleted: false,
};

/** the store of the order: active, carriers do not compete for its orders */
const activeStore = { isActive: true, isDeleted: false, carrierCompetition: false };

/**
 * an order offered to carriers for work: a delivery order (orderType 0) its
 * store packed (warehouseStatus 6, PackagingFinished) without a carrier
 * (carrierStatus 0, NoCarrier)
 */
const offered = { carrierId: null, carrierStatus: 0, orderType: 0, warehouseStatus: 6 };

const newService = (carrier: any = activeCarrier, store: any = activeStore) =>
	new OrdersService(
		{ getCurrent: jest.fn(async () => store) } as any,
		{} as any,
		{ getCurrent: jest.fn(async () => carrier) } as any,
		{} as any,
		{} as any,
		{} as any,
	);

/**
 * Access to the order listeners of OrdersService (T-3089): the customer of the
 * order, its store, its assigned carrier (reads only) and admins. Customer B,
 * store S2 and an unassigned carrier get the answer of an order that is not
 * there.
 */
describe('OrdersService: who may act on an order (T-3089)', () => {
	beforeEach(() => {
		mockStored.stream = null;
		// customer A's order at store S1, carried by carrier C1
		mockStored.order = {
			id: ORDER_ID,
			user: { id: 'customerA' },
			warehouseId: 'storeS1',
			carrierId: 'carrierC1',
			isDeleted: false,
			isCancelled: false,
			isPaid: false,
		};
	});

	describe('the listeners that change an order', () => {
		let service: OrdersService;
		let work: jest.Mock;

		beforeEach(() => {
			work = jest.fn(async () => {
				throw new Error(PAST_ACCESS);
			});
			service = newService();

			// everything after the access check stops at `work`
			Object.assign(service as any, {
				_get: work,
				_updateIfMatches: work,
				get: jest.fn(() => throwError(() => new Error(PAST_ACCESS))),
			});
		});

		const listeners: Record<string, () => Promise<unknown>> = {
			payWithStripe: () => service.payWithStripe(ORDER_ID, 'card1'),
			confirm: () => service.confirm(ORDER_ID),
			refundWithStripe: () => service.refundWithStripe(ORDER_ID),
			removeProducts: () => service.removeProducts(ORDER_ID, ['p1']),
			addProductComment: () =>
				service.addProductComment(ORDER_ID, 'p1', 'no onions'),
			cancel: () => service.cancel(ORDER_ID),
		};

		/** 'denied' (the access check), 'allowed' (it got to the work), or what else went wrong */
		const outcome = async (name: string, actor: TenantCtx['actor']) => {
			try {
				await as(actor, listeners[name]);
				return 'allowed';
			} catch (err: any) {
				if (err.message === ORDER_NOT_ALLOWED_MESSAGE) {
					return 'denied';
				}

				return err.message === PAST_ACCESS
					? 'allowed'
					: `failed: ${err.message}`;
			}
		};

		const cases: [string, Who[], Who[]][] = [
			// pay and confirm: the customer of the order and admins only
			[
				'payWithStripe',
				[customerA, admin],
				[customerB, storeS1, storeS2, carrierC1, carrierC2],
			],
			[
				'confirm',
				[customerA, admin],
				[customerB, storeS1, storeS2, carrierC1, carrierC2],
			],
			// the rest: the customer and the store of the order, and admins
			[
				'refundWithStripe',
				[customerA, storeS1, admin],
				[customerB, storeS2, carrierC1, carrierC2],
			],
			[
				'removeProducts',
				[customerA, storeS1, admin],
				[customerB, storeS2, carrierC1, carrierC2],
			],
			[
				'addProductComment',
				[customerA, storeS1, admin],
				[customerB, storeS2, carrierC1, carrierC2],
			],
			[
				'cancel',
				[customerA, storeS1, admin],
				[customerB, storeS2, carrierC1, carrierC2],
			],
		];

		describe.each(cases)('%s', (name, allowedLogins, deniedLogins) => {
			it.each(allowedLogins)(
				'lets %s through to the work',
				async (_who, actor) => {
					expect(await outcome(name, actor)).toBe('allowed');
				},
			);

			it.each(deniedLogins)(
				'refuses %s before any work',
				async (_who, actor) => {
					expect(await outcome(name, actor)).toBe('denied');
					expect(work).not.toHaveBeenCalled();
				},
			);

			it('answers an order that is not there like the order of somebody else, for a login that is not an admin', async () => {
				mockStored.order = null;

				for (const [, actor] of [customerA, storeS1, carrierC1]) {
					expect(await outcome(name, actor)).toBe('denied');
				}

				// an admin and the server's own call are told it is not there
				for (const actor of [admin[1], undefined]) {
					expect(await outcome(name, actor)).toBe(`failed: ${NOT_THERE}`);
				}
			});

			it('treats a deleted order as not there', async () => {
				mockStored.order = { ...mockStored.order, isDeleted: true };

				expect(await outcome(name, customerA[1])).toBe('denied');
				expect(await outcome(name, admin[1])).toBe(`failed: ${NOT_THERE}`);
			});

			it("keeps the server's own calls (no login) working", async () => {
				expect(await outcome(name, undefined)).toBe('allowed');
			});
		});
	});

	/** the order the shops, the merchant tablet and the carrier app follow */
	describe('get', () => {
		const read = (actor: TenantCtx['actor']) =>
			as(actor, () => firstValueFrom(newService().get(ORDER_ID)));

		it.each([customerA, storeS1, carrierC1, admin])(
			'gives the order to %s',
			async (_who, actor) => {
				await expect(read(actor)).resolves.toBe(mockStored.order);
			},
		);

		it.each([customerB, storeS2, carrierC2])(
			'refuses %s',
			async (_who, actor) => {
				await expect(read(actor)).rejects.toThrow(
					ORDER_NOT_ALLOWED_MESSAGE,
				);
			},
		);

		describe('an order offered for work (no carrier yet): the carrier app opens it before it takes it', () => {
			beforeEach(() => {
				mockStored.order = { ...mockStored.order, ...offered };
			});

			it('gives it to a carrier that takes new orders', async () => {
				await expect(read(carrierC2[1])).resolves.toBe(mockStored.order);
			});

			it.each([
				['blocked', { ...activeCarrier, status: CarrierStatus.Blocked }],
				['inactive', { ...activeCarrier, isActive: false }],
				['deleted', { ...activeCarrier, isDeleted: true }],
				['missing', null],
			])('refuses a carrier that is %s', async (_state, carrier) => {
				await expect(
					as(carrierC2[1], () =>
						firstValueFrom(newService(carrier).get(ORDER_ID)),
					),
				).rejects.toThrow(ORDER_NOT_ALLOWED_MESSAGE);
			});

			it('refuses it once the order is cancelled, and to customer B and store S2 always', async () => {
				mockStored.order = { ...mockStored.order, isCancelled: true };
				await expect(read(carrierC2[1])).rejects.toThrow(
					ORDER_NOT_ALLOWED_MESSAGE,
				);

				mockStored.order = { ...mockStored.order, isCancelled: false };
				await expect(read(customerB[1])).rejects.toThrow(
					ORDER_NOT_ALLOWED_MESSAGE,
				);
				await expect(read(storeS2[1])).rejects.toThrow(
					ORDER_NOT_ALLOWED_MESSAGE,
				);
			});
		});

		describe('only the orders the work lists offer (GeoLocationsOrdersService)', () => {
			it.each([
				['not packed yet', { warehouseStatus: 2 }],
				['a takeaway order', { orderType: 1 }],
				['picked up by a carrier already', { carrierStatus: 2, carrierId: 'carrierC1' }],
			])('refuses an unassigned carrier an order %s', async (_what, fields) => {
				mockStored.order = { ...mockStored.order, ...offered, ...fields };

				await expect(read(carrierC2[1])).rejects.toThrow(
					ORDER_NOT_ALLOWED_MESSAGE,
				);
			});

			it('refuses it when its store is inactive or deleted', async () => {
				mockStored.order = { ...mockStored.order, ...offered };

				for (const store of [
					{ ...activeStore, isActive: false },
					{ ...activeStore, isDeleted: true },
					null,
				]) {
					await expect(
						as(carrierC2[1], () =>
							firstValueFrom(newService(activeCarrier, store).get(ORDER_ID)),
						),
					).rejects.toThrow(ORDER_NOT_ALLOWED_MESSAGE);
				}
			});

			it('gives an order another carrier selected to a competing carrier only where carriers compete', async () => {
				mockStored.order = {
					...mockStored.order,
					...offered,
					carrierId: 'carrierC1',
					carrierStatus: 1,
				};

				await expect(
					as(carrierC2[1], () =>
						firstValueFrom(
							newService(activeCarrier, {
								...activeStore,
								carrierCompetition: true,
							}).get(ORDER_ID),
						),
					),
				).resolves.toBe(mockStored.order);
				await expect(read(carrierC2[1])).rejects.toThrow(
					ORDER_NOT_ALLOWED_MESSAGE,
				);
			});
		});

		it('refuses a carrier on an order another carrier carries', async () => {
			await expect(read(carrierC2[1])).rejects.toThrow(
				ORDER_NOT_ALLOWED_MESSAGE,
			);
		});

		describe('a stream that is open when the order changes hands', () => {
			const flush = () => new Promise((resolve) => setTimeout(resolve, 20));

			const follow = (actor: TenantCtx['actor']) => {
				const values: any[] = [];
				const state = { completed: false, error: null as any };

				as(actor, () => newService().get(ORDER_ID)).subscribe({
					next: (value) => values.push(value),
					error: (err) => (state.error = err),
					complete: () => (state.completed = true),
				});

				return { values, state };
			};

			it('ends the stream of the carrier that lost the order, and gives it no later version', async () => {
				const stream = new BehaviorSubject(mockStored.order);
				mockStored.stream = stream;

				const { values, state } = follow(carrierC1[1]);
				await flush();
				expect(values).toHaveLength(1);
				expect(state.completed).toBe(false);

				// another carrier took it
				stream.next({ ...mockStored.order, carrierId: 'carrierC2' });
				await flush();

				expect(values).toHaveLength(1);
				expect(state.completed).toBe(true);
			});

			it('ends the stream of the carrier the order was taken from when it is carried by nobody and the carrier is blocked meanwhile', async () => {
				const stream = new BehaviorSubject(mockStored.order);
				mockStored.stream = stream;
				const carrier = { ...activeCarrier };
				const service = newService(carrier);
				const values: any[] = [];
				const state = { completed: false };

				as(carrierC1[1], () => service.get(ORDER_ID)).subscribe({
					next: (value) => values.push(value),
					complete: () => (state.completed = true),
				});
				await flush();
				expect(values).toHaveLength(1);

				// the order is given back (offered), and the carrier gets blocked
				carrier.status = CarrierStatus.Blocked;
				stream.next({ ...mockStored.order, ...offered });
				await flush();

				expect(values).toHaveLength(1);
				expect(state.completed).toBe(true);
			});

			it('passes a failed lookup on as an error, and does not end the stream as a loss of access', async () => {
				mockStored.order = { ...mockStored.order, ...offered };
				const stream = new BehaviorSubject(mockStored.order);
				mockStored.stream = stream;
				const service = new OrdersService(
					{
						getCurrent: jest
							.fn()
							.mockResolvedValueOnce(activeStore)
							.mockResolvedValueOnce(activeStore)
							.mockRejectedValue(new Error('database down')),
					} as any,
					{} as any,
					{ getCurrent: jest.fn(async () => activeCarrier) } as any,
					{} as any,
					{} as any,
					{} as any,
				);
				const values: any[] = [];
				const state = { completed: false, error: null as any };

				as(carrierC2[1], () => service.get(ORDER_ID)).subscribe({
					next: (value) => values.push(value),
					error: (err) => (state.error = err),
					complete: () => (state.completed = true),
				});
				await flush();
				expect(values).toHaveLength(1);

				stream.next({ ...mockStored.order });
				await flush();

				expect(state.completed).toBe(false);
				expect(state.error?.message).toBe('database down');
			});

			it('keeps the stream of its customer open through later versions', async () => {
				const stream = new BehaviorSubject(mockStored.order);
				mockStored.stream = stream;

				const { values, state } = follow(customerA[1]);
				await flush();
				stream.next({ ...mockStored.order, isConfirmed: true });
				await flush();

				expect(values).toHaveLength(2);
				expect(values[1].isConfirmed).toBe(true);
				expect(state.completed).toBe(false);
				expect(state.error).toBeNull();
			});
		});

		it('refuses a login on an order that is not there, with the same error', async () => {
			mockStored.order = null;
			await expect(read(customerB[1])).rejects.toThrow(
				ORDER_NOT_ALLOWED_MESSAGE,
			);
			await expect(read(storeS2[1])).rejects.toThrow(
				ORDER_NOT_ALLOWED_MESSAGE,
			);
			await expect(read(admin[1])).rejects.toThrow(NOT_THERE);
		});

		it("keeps the server's own reads (no login) working", async () => {
			await expect(
				firstValueFrom(newService().get(ORDER_ID)),
			).resolves.toBe(mockStored.order);
		});
	});
});
