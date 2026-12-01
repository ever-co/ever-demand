import 'reflect-metadata';
import { ObjectId } from 'mongodb';
import { firstValueFrom, of, Subject } from 'rxjs';

// Keep the heavy service graph (mongoose models, env, router wiring) out of
// this unit test: only the aggregate pipelines that `getOrdersForWork()` and
// `getCountOfOrdersForWork()` hand to `ordersService.Model.aggregate()`, and
// the stores' orders the socket `get` stream reads, are exercised.
jest.mock('@pyro/io', () => ({
	asyncListener: () => () => undefined,
	observableListener: () => () => undefined,
	routerName: () => () => undefined,
	serialization: () => () => undefined,
}));
jest.mock('@pyro/db-server', () => ({
	ExistenceEventType: { Created: 0, Updated: 1, Removed: 2 },
}));
jest.mock('../../../helpers/Log', () => ({
	createEverLogger: () => ({ info: jest.fn(), error: jest.fn() }),
}));
jest.mock('../../../services/orders', () => ({ OrdersService: class {} }));
jest.mock('../../../services/warehouses', () => ({
	WarehousesService: class {},
	WarehousesProductsService: class {},
	WarehousesOrdersService: class {},
}));
jest.mock(
	'../../../services/geo-locations/GeoLocationsWarehousesService',
	() => ({
		GeoLocationsWarehousesService: class {
			static TrackingDistance = 50000;
			static isNearly = () => true;
		},
	})
);
jest.mock('../../../services/carriers/CarriersService', () => ({
	__esModule: true,
	default: class {},
	CarriersService: class {},
}));

import CarrierStatus from '@modules/server.common/enums/CarrierStatus';
import DeliveryType from '@modules/server.common/enums/DeliveryType';
import { GeoLocationsOrdersService } from '../../../services/geo-locations/GeoLocationsOrdersService';
import { TenantActor, TenantContext } from '../../../tenant/tenant-context';

describe('GeoLocationsOrdersService work queries', () => {
	const geoLocation = {
		loc: { type: 'Point', coordinates: [23.32, 42.69] },
	} as any;

	const skippedOrderIds = [
		'5c4f1b3e2d4a1b0012345678',
		'5c4f1b3e2d4a1b0012345679',
	];

	let service: GeoLocationsOrdersService;
	let pipelines: any[][];
	/** what the aggregate finds: no order, unless a test says otherwise */
	let aggregateRows: any[];
	let ordersService: { Model: { aggregate: jest.Mock }; existence: Subject<any> };
	let geoLocationsWarehousesService: { getMerchants: jest.Mock; get: jest.Mock };
	let warehousesService: { get: jest.Mock };
	let warehousesOrdersService: { get: jest.Mock };
	/** the carriers in the database, by id */
	let carriers: Record<string, any>;
	let carriersService: { getCurrent: jest.Mock };

	// The `$match` stage at the top level of the recorded pipeline: the one
	// that decides which orders reach the sort and the page.
	const topLevelMatch = (pipeline: any[]) =>
		pipeline.find((stage) => stage.$match !== undefined).$match;

	beforeEach(() => {
		pipelines = [];
		aggregateRows = [];
		carriers = {};

		const aggregate = jest.fn((pipeline: any[]) => {
			pipelines.push(pipeline);

			const rows: any[] = [...aggregateRows];
			const chain: any = {
				allowDiskUse: jest.fn(() => chain),
				skip: jest.fn(() => chain),
				limit: jest.fn(() => chain),
				exec: jest.fn(async () => rows),
				then: (resolve, reject) =>
					Promise.resolve(rows).then(resolve, reject),
			};

			return chain;
		});

		ordersService = { Model: { aggregate }, existence: new Subject() };
		geoLocationsWarehousesService = {
			getMerchants: jest.fn(async () => [{ _id: 'warehouse-1' }]),
			get: jest.fn(() => of([{ id: 'warehouse-1' }])),
		};
		warehousesService = {
			get: jest.fn(() => of({ id: 'warehouse-1' })),
		};
		warehousesOrdersService = {
			get: jest.fn(() => of([{ id: 'order-of-warehouse-1' }])),
		};
		carriersService = {
			getCurrent: jest.fn(async (id: string) => carriers[id] ?? null),
		};

		service = new GeoLocationsOrdersService(
			ordersService as any,
			warehousesService as any,
			geoLocationsWarehousesService as any,
			{} as any,
			warehousesOrdersService as any,
			carriersService as any
		);
	});

	it('getOrdersForWork keeps takeaway orders out before it pages', async () => {
		await service.getOrdersForWork(
			geoLocation,
			skippedOrderIds,
			{ sort: 'asc' },
			{ isCancelled: false }
		);

		expect(pipelines).toHaveLength(1);
		expect(topLevelMatch(pipelines[0]).orderType).toBe(
			DeliveryType.Delivery
		);
	});

	it('getCountOfOrdersForWork counts only delivery orders', async () => {
		await service.getCountOfOrdersForWork(geoLocation, skippedOrderIds);

		expect(pipelines).toHaveLength(1);
		expect(topLevelMatch(pipelines[0]).orderType).toBe(
			DeliveryType.Delivery
		);
	});

	it('getCountOfOrdersForWork matches skipped orders by ObjectId', async () => {
		await service.getCountOfOrdersForWork(geoLocation, skippedOrderIds);

		const excluded = topLevelMatch(pipelines[0])._id.$nin;

		expect(excluded).toHaveLength(skippedOrderIds.length);
		excluded.forEach((id) => expect(id).toBeInstanceOf(ObjectId));
		expect(excluded.map((id) => id.toString())).toEqual(skippedOrderIds);
	});

	describe('with a bad id already stored on the carrier', () => {
		const validId = '5c4f1b3e2d4a1b001234567a';
		// 'x' makes `new ObjectId()` throw; 'twelve-chars' is the 12-character
		// form `ObjectId.isValid()` accepts as 12 raw bytes.
		const storedIds = ['x', 'twelve-chars', validId];

		it('getOrdersForWork still runs and excludes the valid id', async () => {
			await expect(
				service.getOrdersForWork(geoLocation, storedIds, {
					sort: 'asc',
				})
			).resolves.toEqual([]);

			const excluded = topLevelMatch(pipelines[0])._id.$nin;

			excluded.forEach((id) => expect(id).toBeInstanceOf(ObjectId));
			expect(excluded.map((id) => id.toString())).toEqual([validId]);
		});

		it('getCountOfOrdersForWork still runs and excludes the valid id', async () => {
			await expect(
				service.getCountOfOrdersForWork(geoLocation, storedIds)
			).resolves.toBe(0);

			const excluded = topLevelMatch(pipelines[0])._id.$nin;

			excluded.forEach((id) => expect(id).toBeInstanceOf(ObjectId));
			expect(excluded.map((id) => id.toString())).toEqual([validId]);
		});
	});

	// Both work queries take the same `byRegex` search, from a socket listener
	// and a GraphQL query alike, so every case runs against both of them.
	describe.each([
		[
			'getOrdersForWork',
			(searchObj: any) =>
				service.getOrdersForWork(
					geoLocation,
					skippedOrderIds,
					{ sort: 'asc' },
					searchObj
				),
		],
		[
			'getCountOfOrdersForWork',
			(searchObj: any) =>
				service.getCountOfOrdersForWork(
					geoLocation,
					skippedOrderIds,
					searchObj
				),
		],
	])('%s search', (_name, search: (searchObj: any) => Promise<unknown>) => {
		const byRegex = (key: string, value: string) => ({
			byRegex: [{ key, value }],
		});

		it("keeps the nearby-store filter when the search key is 'warehouse'", async () => {
			await search(byRegex('warehouse', '.'));

			expect(topLevelMatch(pipelines[0]).warehouse).toEqual({
				$in: ['warehouse-1'],
			});
		});

		it('cannot replace any base filter through the search key', async () => {
			await search(undefined);
			const baseline = topLevelMatch(pipelines[0]);

			await search({
				byRegex: [
					'warehouse',
					'warehouseStatus',
					'orderType',
					'$expr',
					'_id',
				].map((key) => ({ key, value: '.' })),
			});
			const searched = topLevelMatch(pipelines[1]);

			expect(searched).toEqual(baseline);
		});

		it("escapes the value, so '(a+)+$' is matched as plain text", async () => {
			await search(byRegex('user.firstName', '(a+)+$'));

			const match = topLevelMatch(pipelines[0]);

			expect(match.$and).toEqual([
				{
					'user.firstName': {
						$regex: '\\(a\\+\\)\\+\\$',
						$options: 'i',
					},
				},
			]);

			const pattern = new RegExp(
				match.$and[0]['user.firstName'].$regex,
				'i'
			);
			expect(pattern.test('Name (a+)+$')).toBe(true);
			expect(pattern.test('aaaa')).toBe(false);
		});

		it("still matches a 'user.firstName' search case-insensitively", async () => {
			await search(byRegex('user.firstName', 'Jo'));

			const match = topLevelMatch(pipelines[0]);

			expect(match.$and).toEqual([
				{ 'user.firstName': { $regex: 'Jo', $options: 'i' } },
			]);
			expect(match.warehouse).toEqual({ $in: ['warehouse-1'] });

			const pattern = new RegExp(
				match.$and[0]['user.firstName'].$regex,
				match.$and[0]['user.firstName'].$options
			);
			expect(pattern.test('john')).toBe(true);
			expect(pattern.test('Maria')).toBe(false);
		});
	});

	describe('getOrdersForWork isCancelled search', () => {
		const searchFor = (isCancelled: any) =>
			service.getOrdersForWork(
				geoLocation,
				skippedOrderIds,
				{ sort: 'asc' },
				{ isCancelled }
			);

		it('drops an isCancelled that is not a boolean', async () => {
			await searchFor({ $ne: null });

			const match = topLevelMatch(pipelines[0]);

			expect(match.isCancelled).toBeUndefined();
			expect(match.$and).toBeUndefined();
		});

		it('adds a boolean isCancelled next to the base filters', async () => {
			await searchFor(false);

			const match = topLevelMatch(pipelines[0]);

			expect(match.$and).toEqual([{ isCancelled: false }]);
			expect(match.orderType).toBe(DeliveryType.Delivery);
		});
	});

	// An admin blocks a carrier or sets it inactive. Its login keeps working,
	// so it can finish the orders it has, but it sees no order offered for
	// work: those carry the customer's name, phone and address (T-3026).
	describe('who sees the orders offered for work', () => {
		const TENANT = '0000000000000000000000aa';
		const carrierId = '5c4f1b3e2d4a1b00123456cc';
		/** a packed delivery order of a nearby store, with its customer */
		const offeredOrder = {
			_id: '5c4f1b3e2d4a1b00123456dd',
			warehouse: 'warehouse-1',
			user: { firstName: 'Jo', phone: '+359000000', apartment: '1' },
		};

		const carrierLogin: TenantActor = { id: carrierId, role: 'carrier' };
		const adminLogin: TenantActor = {
			id: 'admin-1',
			role: 'admin',
			tenantRole: 'staff',
		};

		/** Runs `fn` as `actor` (undefined: the server's own calls). */
		const as = <T>(actor: TenantActor | undefined, fn: () => T): T =>
			TenantContext.run({ tenantId: TENANT, actor }, fn);

		/** The carrier app's three work queries, and what each returns. */
		const workQueries = {
			getOrdersForWork: () =>
				service
					.getOrdersForWork(geoLocation, [], { sort: 'asc', limit: 10 })
					.then((orders) => orders.map((o) => String(o._id))),
			getCountOfOrdersForWork: () =>
				service.getCountOfOrdersForWork(geoLocation, []),
			'socket get': () => firstValueFrom(service.get(geoLocation)),
		};

		/** what each work query returns to a caller who may see the orders */
		const offered = {
			getOrdersForWork: [offeredOrder._id],
			getCountOfOrdersForWork: 1,
			'socket get': [{ id: 'order-of-warehouse-1' }],
		};

		/** what each work query returns to a caller who may not */
		const nothing = {
			getOrdersForWork: [],
			getCountOfOrdersForWork: 0,
			'socket get': [],
		};

		/** Every work query, as `actor`. */
		const askAll = async (actor: TenantActor | undefined) => ({
			getOrdersForWork: await as(actor, workQueries.getOrdersForWork),
			getCountOfOrdersForWork: await as(
				actor,
				workQueries.getCountOfOrdersForWork
			),
			'socket get': await as(actor, workQueries['socket get']),
		});

		/** Lets the stream's promises settle. */
		const settle = async () => {
			for (let i = 0; i < 10; i++) {
				await new Promise((resolve) => setImmediate(resolve));
			}
		};

		beforeEach(() => {
			aggregateRows = [offeredOrder];
		});

		describe.each([
			[
				'a Blocked',
				{ status: CarrierStatus.Blocked, isActive: true, isDeleted: false },
			],
			[
				'an inactive (still Online)',
				{ status: CarrierStatus.Online, isActive: false, isDeleted: false },
			],
			[
				'a Blocked and inactive',
				{ status: CarrierStatus.Blocked, isActive: false, isDeleted: false },
			],
			[
				'a deleted',
				{ status: CarrierStatus.Online, isActive: true, isDeleted: true },
			],
			['a missing', null],
		])("%s carrier's own login", (_name, carrier) => {
			beforeEach(() => {
				if (carrier != null) {
					carriers[carrierId] = { id: carrierId, ...carrier };
				}
			});

			it('gets no order and a count of 0', async () => {
				expect(await askAll(carrierLogin)).toEqual(nothing);
				expect(carriersService.getCurrent).toHaveBeenCalledWith(
					carrierId
				);
			});

			it('reads no order: no aggregate runs and no store is searched', async () => {
				await askAll(carrierLogin);

				expect(ordersService.Model.aggregate).not.toHaveBeenCalled();
				expect(
					geoLocationsWarehousesService.getMerchants
				).not.toHaveBeenCalled();
				expect(geoLocationsWarehousesService.get).not.toHaveBeenCalled();
				expect(warehousesOrdersService.get).not.toHaveBeenCalled();
			});
		});

		it.each([
			['Online', CarrierStatus.Online],
			['Offline', CarrierStatus.Offline],
		])(
			'an active %s carrier still gets the offered orders',
			async (_name, status) => {
				carriers[carrierId] = {
					id: carrierId,
					status,
					isActive: true,
					isDeleted: false,
				};

				expect(await askAll(carrierLogin)).toEqual(offered);
			}
		);

		it('an admin (the admin carrier-orders page) still gets the offered orders, without a carrier read', async () => {
			expect(await askAll(adminLogin)).toEqual(offered);
			expect(carriersService.getCurrent).not.toHaveBeenCalled();
		});

		it("the server's own calls still get the offered orders", async () => {
			expect(await askAll(undefined)).toEqual(offered);
			expect(carriersService.getCurrent).not.toHaveBeenCalled();
		});

		it('a socket get stream opened while the carrier worked offers no order once an admin blocked it', async () => {
			carriers[carrierId] = {
				id: carrierId,
				status: CarrierStatus.Online,
				isActive: true,
				isDeleted: false,
			};
			const values: any[] = [];
			const subscription = as(carrierLogin, () =>
				service.get(geoLocation).subscribe((v) => values.push(v))
			);

			try {
				await settle();
				expect(values).toEqual([[{ id: 'order-of-warehouse-1' }]]);

				carriers[carrierId] = {
					...carriers[carrierId],
					status: CarrierStatus.Blocked,
				};
				warehousesOrdersService.get.mockClear();

				// a store's order changes: the stream answers again, outside
				// the call's context, like an event of another request
				ordersService.existence.next({
					type: 1,
					value: { warehouseId: 'warehouse-1' },
				});
				await settle();

				expect(values).toEqual([[{ id: 'order-of-warehouse-1' }], []]);
				expect(warehousesOrdersService.get).not.toHaveBeenCalled();
			} finally {
				subscription.unsubscribe();
			}
		});
	});
});
