import 'reflect-metadata';
import { of } from 'rxjs';

// Keep the heavy service graph (mongoose models, env, router wiring) out of
// this unit test: the DBService base is a stub that records what
// `updateById()` would write.
const mockDb = {
	update: jest.fn(),
	get: jest.fn(),
	create: jest.fn(),
};

jest.mock('@pyro/io', () => ({
	asyncListener: () => () => undefined,
	observableListener: () => () => undefined,
	routerName: () => () => undefined,
	serialization: () => () => undefined,
}));
jest.mock('@pyro/db-server', () => ({
	DBService: class {
		update(id, updateObject) {
			return mockDb.update(id, updateObject);
		}
		get(id) {
			return mockDb.get(id);
		}
		create(createObject) {
			return mockDb.create(createObject);
		}
	},
}));
jest.mock('../../../env', () => ({
	env: { CARRIER_PASSWORD_BCRYPT_SALT_ROUNDS: 1 },
}));
jest.mock('../../../helpers/Log', () => ({
	createEverLogger: () => ({ info: jest.fn(), error: jest.fn() }),
}));
jest.mock('../../../services/auth', () => ({}));

import { CarriersService } from '../../../services/carriers/CarriersService';
import { TenantContext, TenantCtx } from '../../../tenant/tenant-context';

describe('CarriersService.updateById protected fields', () => {
	const carrierId = 'carrier-1';

	let service: CarriersService;

	beforeEach(() => {
		mockDb.update.mockReset();
		mockDb.update.mockImplementation(async (_id, obj) => obj);
		mockDb.get.mockReset();
		mockDb.get.mockReturnValue(of({ id: carrierId, isDeleted: false }));

		service = new CarriersService((() => ({})) as any);
	});

	it('does not write hash, isBanned, isDeleted, the owner store or a $ operator', async () => {
		await service.updateById(carrierId, {
			firstName: 'New',
			hash: 'h',
			isBanned: false,
			isDeleted: false,
			ownerWarehouseId: 'store-2',
			$set: { hash: 'h' },
		} as any);

		expect(mockDb.update).toHaveBeenCalledTimes(1);
		expect(mockDb.update.mock.calls[0]).toEqual([
			carrierId,
			{ firstName: 'New' },
		]);
	});

	it('does not write the database timestamps', async () => {
		await service.updateById(carrierId, {
			lastName: 'Last',
			_createdAt: '2020-01-01T00:00:00.000Z',
			_updatedAt: '2020-01-01T00:00:00.000Z',
			$unset: { isDeleted: 1 },
		} as any);

		expect(mockDb.update.mock.calls[0]).toEqual([
			carrierId,
			{ lastName: 'Last' },
		]);
	});

	it('still writes normal carrier fields', async () => {
		await service.updateById(carrierId, {
			firstName: 'New',
			phone: '555',
			isActive: true,
		} as any);

		expect(mockDb.update.mock.calls[0]).toEqual([
			carrierId,
			{ firstName: 'New', phone: '555', isActive: true },
		]);
	});
});

/**
 * A store login owns the carriers it registers (the merchant app's "add a
 * new carrier"): WarehousesCarriersService.getOwnCarrier lets it edit,
 * re-password and remove them. The owner is set by the server only; a client
 * that set it could take over any carrier (T-3025).
 */
describe('CarriersService.register sets the owner store', () => {
	const tenantId = '0000000000000000000000aa';
	const storeLogin: TenantCtx = {
		tenantId,
		actor: { id: 'store-1', role: 'warehouse' },
	};
	const adminLogin: TenantCtx = {
		tenantId,
		actor: { id: 'admin-1', role: 'admin', tenantRole: 'admin' },
	};
	const carrierLogin: TenantCtx = {
		tenantId,
		actor: { id: 'carrier-1', role: 'carrier' },
	};
	const input = {
		carrier: {
			firstName: 'Nora',
			lastName: 'New',
			username: 'nora',
			// never taken from the caller
			ownerWarehouseId: 'store-2',
		},
	} as any;

	let service: CarriersService;

	beforeEach(() => {
		mockDb.create.mockReset();
		mockDb.create.mockImplementation(async (obj) => obj);

		service = new CarriersService((() => ({})) as any);
	});

	it("sets the owner to a store login's store, whatever the input says", async () => {
		await TenantContext.run(storeLogin, () => service.register(input));

		expect(mockDb.create.mock.calls).toEqual([
			[
				{
					firstName: 'Nora',
					lastName: 'New',
					username: 'nora',
					ownerWarehouseId: 'store-1',
				},
			],
		]);
	});

	it('sets no owner for admins, other logins and the server, and drops the one in the input', async () => {
		for (const ctx of [adminLogin, carrierLogin, undefined]) {
			mockDb.create.mockClear();

			await (ctx
				? TenantContext.run(ctx, () => service.register(input))
				: service.register(input));

			expect(mockDb.create.mock.calls).toEqual([
				[{ firstName: 'Nora', lastName: 'New', username: 'nora' }],
			]);
		}
	});
});
