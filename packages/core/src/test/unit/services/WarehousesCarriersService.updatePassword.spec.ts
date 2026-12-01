import 'reflect-metadata';
import jwt from 'jsonwebtoken';

const JWT_SECRET = 'unit-test-jwt-secret';

// Keep the heavy service graph (mongoose models, router wiring, bcrypt) out of
// this unit test. The real AuthService and jsonwebtoken check the tokens; only
// the password write (`_savePassword`) is replaced with a spy.
jest.mock('@pyro/io', () => ({
	asyncListener: () => () => undefined,
	observableListener: () => () => undefined,
	routerName: () => () => undefined,
}));
jest.mock('@pyro/db-server/entity-service', () => ({
	EntityService: class {},
}));
jest.mock('bcrypt', () => ({ hash: jest.fn(), compare: jest.fn() }));
jest.mock('../../../env', () => ({
	env: {
		JWT_SECRET: 'unit-test-jwt-secret',
		CARRIER_PASSWORD_BCRYPT_SALT_ROUNDS: 1,
	},
}));
jest.mock('../../../services/carriers', () => ({ CarriersService: class {} }));
jest.mock('../../../services/warehouses/WarehousesService', () => ({
	WarehousesService: class {},
}));
jest.mock('../../../services/auth', () => ({
	AuthService: jest.requireActual('../../../services/auth/AuthService')
		.AuthService,
}));

import { AuthService } from '../../../services/auth/AuthService';
import { WarehousesCarriersService } from '../../../services/warehouses/WarehousesCarriersService';

describe('WarehousesCarriersService.updatePassword', () => {
	const ownCarrierId = 'carrier-own';
	const otherCarrierId = 'carrier-other';
	// Listed by warehouse-1 and by warehouse-2 (for example a warehouse that
	// registered itself with a victim's carrier in usedCarriersIds).
	const contestedCarrierId = 'carrier-contested';
	const sharedCarrierId = 'carrier-shared';
	const deletedCarrierId = 'carrier-deleted';
	const missingCarrierId = 'carrier-missing';
	// Listed only by the deleted warehouse.
	const deletedWarehouseCarrierId = 'carrier-of-deleted-warehouse';

	// Assigned to warehouse-1 by an admin (carriersIds), not added by it.
	const assignedCarrierId = 'carrier-assigned';
	// warehouse-2 lists it in carriersIds, warehouse-1 in usedCarriersIds.
	const contestedAssignedCarrierId = 'carrier-contested-assigned';
	// Listed only by warehouse-unrestricted, which has no restricted carriers.
	const unrestrictedCarrierId = 'carrier-of-unrestricted-warehouse';

	const warehouses: {
		[id: string]: {
			id: string;
			isDeleted: boolean;
			hasRestrictedCarriers: boolean;
			carriersIds: string[];
			usedCarriersIds: string[];
		};
	} = {
		'warehouse-1': {
			id: 'warehouse-1',
			isDeleted: false,
			hasRestrictedCarriers: true,
			carriersIds: [assignedCarrierId],
			usedCarriersIds: [
				ownCarrierId,
				contestedCarrierId,
				contestedAssignedCarrierId,
				sharedCarrierId,
				deletedCarrierId,
				missingCarrierId,
			],
		},
		'warehouse-2': {
			id: 'warehouse-2',
			isDeleted: false,
			hasRestrictedCarriers: true,
			carriersIds: [contestedAssignedCarrierId],
			usedCarriersIds: [otherCarrierId, contestedCarrierId],
		},
		// A deleted warehouse that still lists carriers. It must not be able
		// to reset them, and its stale list must not block warehouse-1.
		'warehouse-deleted': {
			id: 'warehouse-deleted',
			isDeleted: true,
			hasRestrictedCarriers: true,
			carriersIds: [ownCarrierId],
			usedCarriersIds: [deletedWarehouseCarrierId, ownCarrierId],
		},
		// Lists a carrier but has no restricted carriers: the merchant app
		// shows it no carriers.
		'warehouse-unrestricted': {
			id: 'warehouse-unrestricted',
			isDeleted: false,
			hasRestrictedCarriers: false,
			carriersIds: [],
			usedCarriersIds: [unrestrictedCarrierId],
		},
	};

	const carriers: {
		[id: string]: {
			id: string;
			isDeleted: boolean;
			isSharedCarrier: boolean;
		};
	} = {
		[ownCarrierId]: {
			id: ownCarrierId,
			isDeleted: false,
			isSharedCarrier: false,
		},
		[otherCarrierId]: {
			id: otherCarrierId,
			isDeleted: false,
			isSharedCarrier: false,
		},
		[contestedCarrierId]: {
			id: contestedCarrierId,
			isDeleted: false,
			isSharedCarrier: false,
		},
		[sharedCarrierId]: {
			id: sharedCarrierId,
			isDeleted: false,
			isSharedCarrier: true,
		},
		[deletedCarrierId]: {
			id: deletedCarrierId,
			isDeleted: true,
			isSharedCarrier: false,
		},
		[deletedWarehouseCarrierId]: {
			id: deletedWarehouseCarrierId,
			isDeleted: false,
			isSharedCarrier: false,
		},
		[assignedCarrierId]: {
			id: assignedCarrierId,
			isDeleted: false,
			isSharedCarrier: false,
		},
		[contestedAssignedCarrierId]: {
			id: contestedAssignedCarrierId,
			isDeleted: false,
			isSharedCarrier: false,
		},
		[unrestrictedCarrierId]: {
			id: unrestrictedCarrierId,
			isDeleted: false,
			isSharedCarrier: false,
		},
	};

	// Evaluates the one query shape updatePassword sends (getOwnCarrier):
	// { _id: { $ne: warehouseId },
	//   $or: [{ carriersIds: carrierId }, { usedCarriersIds: carrierId }],
	//   isDeleted: { $ne: true } }
	const countWarehouses = async (filter: any) => {
		const keys = Object.keys(filter).sort().join(',');
		const carrierId = filter.$or?.[0]?.carriersIds;

		if (
			keys !== '$or,_id,isDeleted' ||
			filter.isDeleted.$ne !== true ||
			typeof filter._id.$ne !== 'string' ||
			typeof carrierId !== 'string' ||
			JSON.stringify(filter.$or) !==
				JSON.stringify([
					{ carriersIds: carrierId },
					{ usedCarriersIds: carrierId },
				])
		) {
			throw new Error(
				`Unexpected count filter ${JSON.stringify(filter)}`
			);
		}

		return Object.keys(warehouses)
			.map((key) => warehouses[key])
			.filter(
				(w) =>
					w.id !== filter._id.$ne &&
					w.isDeleted !== true &&
					(w.carriersIds.indexOf(carrierId) !== -1 ||
						w.usedCarriersIds.indexOf(carrierId) !== -1)
			).length;
	};

	const sign = (payload: object, secret = JWT_SECRET) =>
		jwt.sign(payload, secret, {});

	const warehouse1Token = sign({ id: 'warehouse-1', role: 'warehouse' });
	const warehouse2Token = sign({ id: 'warehouse-2', role: 'warehouse' });

	let authService: AuthService<any>;
	let savePassword: jest.SpyInstance;
	let carriersService: { throwIfNotExists: jest.Mock; getCurrent: jest.Mock };
	let warehousesService: { getCurrent: jest.Mock; count: jest.Mock };
	let service: WarehousesCarriersService;

	beforeEach(() => {
		carriersService = {
			throwIfNotExists: jest.fn(async (id: string) => {
				if (!carriers[id] || carriers[id].isDeleted) {
					throw new Error(`Carrier with id '${id}' does not exists!`);
				}
			}),
			getCurrent: jest.fn(async (id: string) => carriers[id] || null),
		};
		warehousesService = {
			getCurrent: jest.fn(async (id: string) => warehouses[id] || null),
			count: jest.fn(countWarehouses),
		};

		const authServiceFactory = (config) => {
			authService = new AuthService<any>();
			authService.setConfig(config);
			savePassword = jest
				.spyOn(authService, '_savePassword')
				.mockResolvedValue(undefined);
			return authService;
		};

		service = new WarehousesCarriersService(
			carriersService as any,
			warehousesService as any,
			authServiceFactory as any
		);
	});

	// Every refusal gives the same error, so a caller cannot tell which check
	// failed (or whether the carrier exists).
	const expectRefused = async (token: any, carrierId = ownCarrierId) => {
		await expect(
			service.updatePassword(carrierId, 'new-password', token)
		).rejects.toThrow(/^Not authorized to update the carrier password$/);

		expect(savePassword).not.toHaveBeenCalled();
	};

	it('refuses a call without a token', async () => {
		await expectRefused(undefined);
		await expectRefused(null);
		await expectRefused('');
	});

	it('refuses a token that is not a valid login token', async () => {
		await expectRefused('not-a-jwt');
		await expectRefused(
			sign({ id: 'warehouse-1', role: 'warehouse' }, 'another-secret')
		);
	});

	it('refuses a carrier login token', async () => {
		await expectRefused(sign({ id: ownCarrierId, role: 'carrier' }));
	});

	it("refuses another warehouse's token", async () => {
		await expectRefused(sign({ id: 'warehouse-2', role: 'warehouse' }));
	});

	it('refuses a warehouse token for a carrier the warehouse does not use', async () => {
		await expectRefused(warehouse1Token, otherCarrierId);
	});

	it('refuses a valid warehouse token when the warehouse does not exist', async () => {
		await expectRefused(
			sign({ id: 'warehouse-missing', role: 'warehouse' })
		);
		expect(warehousesService.getCurrent).toHaveBeenCalledWith(
			'warehouse-missing'
		);
	});

	it('refuses a deleted warehouse, even for a carrier only it lists', async () => {
		await expectRefused(
			sign({ id: 'warehouse-deleted', role: 'warehouse' }),
			deletedWarehouseCarrierId
		);
	});

	it('refuses a carrier that another warehouse also lists, for both warehouses', async () => {
		await expectRefused(warehouse1Token, contestedCarrierId);
		await expectRefused(warehouse2Token, contestedCarrierId);
	});

	it('refuses a shared carrier', async () => {
		await expectRefused(warehouse1Token, sharedCarrierId);
	});

	it('refuses a carrier that does not exist or is deleted', async () => {
		await expectRefused(warehouse1Token, missingCarrierId);
		await expectRefused(warehouse1Token, deletedCarrierId);
	});

	it('refuses a non-canonical spelling of another store carrier id', async () => {
		// usedCarriersIds holds plain strings and is compared exactly, but the
		// carrier lookup casts the id to an ObjectId, whose hex is
		// case-insensitive. A store that registered itself with the victim's
		// id in upper case must not reach the victim's carrier.
		const victimId = '5f1e2d3c4b5a69788796a5b4';
		const aliasId = victimId.toUpperCase();
		const attackerToken = sign({
			id: 'warehouse-alias',
			role: 'warehouse',
		});

		warehouses['warehouse-victim'] = {
			id: 'warehouse-victim',
			isDeleted: false,
			hasRestrictedCarriers: true,
			carriersIds: [],
			usedCarriersIds: [victimId],
		};
		warehouses['warehouse-alias'] = {
			id: 'warehouse-alias',
			isDeleted: false,
			hasRestrictedCarriers: true,
			carriersIds: [],
			usedCarriersIds: [aliasId],
		};
		carriers[victimId] = {
			id: victimId,
			isDeleted: false,
			isSharedCarrier: false,
		};
		carriersService.getCurrent.mockImplementation(
			async (id: string) => carriers[String(id).toLowerCase()] || null
		);

		try {
			await expectRefused(attackerToken, aliasId);
		} finally {
			delete warehouses['warehouse-victim'];
			delete warehouses['warehouse-alias'];
			delete carriers[victimId];
		}
	});

	it('refuses a carrier that another warehouse lists in its carriersIds', async () => {
		await expectRefused(warehouse1Token, contestedAssignedCarrierId);
		await expectRefused(warehouse2Token, contestedAssignedCarrierId);
	});

	it('refuses a warehouse without restricted carriers, even for a carrier only it lists', async () => {
		await expectRefused(
			sign({ id: 'warehouse-unrestricted', role: 'warehouse' }),
			unrestrictedCarrierId
		);
	});

	it("saves the password for the warehouse's own carrier", async () => {
		await expect(
			service.updatePassword(
				ownCarrierId,
				'new-password',
				warehouse1Token
			)
		).resolves.toBeUndefined();

		// Only other warehouses that are not deleted count: the deleted
		// warehouse that still lists this carrier does not block the reset.
		expect(warehousesService.count).toHaveBeenCalledWith({
			_id: { $ne: 'warehouse-1' },
			$or: [
				{ carriersIds: ownCarrierId },
				{ usedCarriersIds: ownCarrierId },
			],
			isDeleted: { $ne: true },
		});
		expect(savePassword).toHaveBeenCalledTimes(1);
		expect(savePassword).toHaveBeenCalledWith(ownCarrierId, 'new-password');
	});

	it('saves the password for a carrier an admin assigned to the warehouse (carriersIds)', async () => {
		await expect(
			service.updatePassword(
				assignedCarrierId,
				'new-password',
				warehouse1Token
			)
		).resolves.toBeUndefined();

		expect(savePassword).toHaveBeenCalledWith(
			assignedCarrierId,
			'new-password'
		);
	});
});

/**
 * The store-ownership check updatePassword shares with the GraphQL
 * updateCarrier and updateCarrierStatus of a store login (T-3002).
 */
describe('WarehousesCarriersService.getOwnCarrier', () => {
	const own = { id: 'carrier-own', isDeleted: false, isSharedCarrier: false };
	const shared = {
		id: 'carrier-shared',
		isDeleted: false,
		isSharedCarrier: true,
	};
	const removed = {
		id: 'carrier-removed',
		isDeleted: true,
		isSharedCarrier: false,
	};
	const victimId = '5f1e2d3c4b5a69788796a5b4';
	const victim = { id: victimId, isDeleted: false, isSharedCarrier: false };
	const carriers = [own, shared, removed, victim];

	const store = (fields: Record<string, unknown> = {}) => ({
		id: 'warehouse-1',
		isDeleted: false,
		hasRestrictedCarriers: true,
		carriersIds: [] as string[],
		usedCarriersIds: [] as string[],
		...fields,
	});

	const serviceFor = (
		warehouse: ReturnType<typeof store> | null,
		otherStoresListing = 0
	) => {
		const count = jest.fn(async () => otherStoresListing);
		const service = new WarehousesCarriersService(
			{
				// the id is cast to an ObjectId, whose hex is case-insensitive
				getCurrent: jest.fn(
					async (id: string) =>
						carriers.find(
							(c) => c.id === String(id).toLowerCase()
						) || null
				),
			} as any,
			{ getCurrent: jest.fn(async () => warehouse), count } as any,
			((config) => {
				const auth = new AuthService<any>();
				auth.setConfig(config);
				return auth;
			}) as any
		);

		return { service, count };
	};

	it('finds a carrier the store lists in usedCarriersIds or carriersIds', async () => {
		for (const fields of [
			{ usedCarriersIds: [own.id] },
			{ carriersIds: [own.id] },
		]) {
			const { service, count } = serviceFor(store(fields));

			await expect(
				service.getOwnCarrier('warehouse-1', own.id)
			).resolves.toBe(own);
			expect(count).toHaveBeenCalledWith({
				_id: { $ne: 'warehouse-1' },
				$or: [{ carriersIds: own.id }, { usedCarriersIds: own.id }],
				isDeleted: { $ne: true },
			});
		}
	});

	it('leaves shared carriers to the caller (updatePassword refuses them)', async () => {
		const { service } = serviceFor(store({ usedCarriersIds: [shared.id] }));

		await expect(
			service.getOwnCarrier('warehouse-1', shared.id)
		).resolves.toBe(shared);
	});

	it("finds nothing for a carrier that is not only this store's own", async () => {
		const cases: [ReturnType<typeof store> | null, number, unknown][] = [
			// no store, or a deleted one
			[null, 0, own.id],
			[store({ usedCarriersIds: [own.id], isDeleted: true }), 0, own.id],
			// not listed, or listed without restricted carriers
			[store(), 0, own.id],
			[
				store({
					usedCarriersIds: [own.id],
					hasRestrictedCarriers: false,
				}),
				0,
				own.id,
			],
			// another store (not deleted) lists it too
			[store({ usedCarriersIds: [own.id] }), 1, own.id],
			// removed, or missing
			[store({ usedCarriersIds: [removed.id] }), 0, removed.id],
			[
				store({ usedCarriersIds: ['carrier-missing'] }),
				0,
				'carrier-missing',
			],
			// an upper-case spelling of another store's carrier id
			[
				store({ usedCarriersIds: [victimId.toUpperCase()] }),
				0,
				victimId.toUpperCase(),
			],
			// not a plain id
			[store({ usedCarriersIds: [own.id] }), 0, [own.id]],
			[store({ usedCarriersIds: [own.id] }), 0, { $ne: null }],
		];

		for (const [warehouse, others, carrierId] of cases) {
			const { service } = serviceFor(warehouse, others);

			expect([
				warehouse,
				carrierId,
				await service.getOwnCarrier('warehouse-1', carrierId as any),
			]).toEqual([warehouse, carrierId, null]);
		}
	});
});
