import 'reflect-metadata';
import { of } from 'rxjs';
import { invalidGeoLocations, point, validGeoLocations } from './geoLocationCases';

// Keep the heavy service graph (mongoose models, env, router wiring) out of
// this unit test: the DBService base is a stub that records the writes of
// `updateUser()` and `updateGeoLocation()`.
const mockDb = {
	update: jest.fn(),
	get: jest.fn(),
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
	},
}));
jest.mock('../../../env', () => ({
	env: { STRIPE_SECRET_KEY: 'test-stripe-key' },
}));
jest.mock('../../../helpers/Log', () => ({
	createEverLogger: () => ({ info: jest.fn(), error: jest.fn() }),
}));
jest.mock('../../../services/invites', () => ({ InvitesService: class {} }));
jest.mock('../../../services/devices', () => ({ DevicesService: class {} }));
jest.mock('../../../services/warehouses', () => ({
	WarehousesService: class {},
}));
jest.mock('stripe', () => ({ __esModule: true, default: jest.fn() }));

import { UsersService } from '../../../services/users/UsersService';

describe('UsersService writes a position only when it is valid', () => {
	const userId = 'user-1';

	let service: UsersService;

	beforeEach(() => {
		mockDb.update.mockReset();
		mockDb.update.mockImplementation(async (_id, obj) => obj);
		mockDb.get.mockReset();
		mockDb.get.mockReturnValue(of({ id: userId, isDeleted: false }));

		service = new UsersService({} as any, {} as any, {} as any);
	});

	describe('updateGeoLocation', () => {
		it('stores a valid position unchanged, the borders included', async () => {
			for (const geoLocation of validGeoLocations) {
				mockDb.update.mockClear();

				await service.updateGeoLocation(userId, geoLocation);

				expect(mockDb.update.mock.calls).toEqual([
					[userId, { geoLocation }],
				]);
			}
		});

		it('refuses a bad position, and reads and writes nothing', async () => {
			for (const geoLocation of invalidGeoLocations) {
				await expect(
					service.updateGeoLocation(userId, geoLocation),
				).rejects.toThrow('Invalid location');
			}

			expect(mockDb.get).not.toHaveBeenCalled();
			expect(mockDb.update).not.toHaveBeenCalled();
		});
	});

	describe('updateUser', () => {
		it('stores a valid position unchanged, the borders included', async () => {
			for (const geoLocation of validGeoLocations) {
				mockDb.update.mockClear();

				await service.updateUser(userId, { geoLocation } as any);

				expect(mockDb.update.mock.calls).toEqual([
					[userId, { geoLocation }],
				]);
			}
		});

		it('refuses a geoLocation without a valid loc and writes nothing', async () => {
			for (const geoLocation of invalidGeoLocations) {
				await expect(
					service.updateUser(userId, {
						firstName: 'New',
						geoLocation,
					} as any),
				).rejects.toThrow('Invalid location');
			}

			expect(mockDb.get).not.toHaveBeenCalled();
			expect(mockDb.update).not.toHaveBeenCalled();
		});

		it('leaves the stored position alone when the payload has no geoLocation', async () => {
			await service.updateUser(userId, { firstName: 'New' } as any);

			expect(mockDb.update.mock.calls).toEqual([
				[userId, { firstName: 'New' }],
			]);
		});

		it('checks a dotted path into loc, and lets other geoLocation paths through', async () => {
			await expect(
				service.updateUser(userId, {
					'geoLocation.loc': point(0, 91),
				} as any),
			).rejects.toThrow('Invalid location');
			expect(mockDb.update).not.toHaveBeenCalled();

			await service.updateUser(userId, {
				'geoLocation.city': 'Plovdiv',
			} as any);

			expect(mockDb.update.mock.calls).toEqual([
				[userId, { 'geoLocation.city': 'Plovdiv' }],
			]);
		});
	});
});
