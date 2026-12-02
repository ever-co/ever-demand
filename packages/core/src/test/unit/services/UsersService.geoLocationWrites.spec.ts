import 'reflect-metadata';
import { of } from 'rxjs';
import {
	invalidGeoLocations,
	invalidGeoLocationUpdates,
	point,
	validGeoLocations,
} from './geoLocationCases';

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
		mockDb.get.mockReturnValue(
			of({
				id: userId,
				isDeleted: false,
				geoLocation: { city: 'Sofia', loc: point(23.32, 42.69) },
			}),
		);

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
		it('stores a valid position field by field, the borders included', async () => {
			for (const geoLocation of validGeoLocations) {
				mockDb.update.mockClear();

				await service.updateUser(userId, { geoLocation } as any);

				expect(mockDb.update.mock.calls).toEqual([
					[
						userId,
						{
							'geoLocation.city': geoLocation.city,
							'geoLocation.loc': geoLocation.loc,
						},
					],
				]);
			}
		});

		it('keeps the stored city, street and postcode when only loc is sent', async () => {
			const loc = point(23.32, 42.69);

			await service.updateUser(userId, { geoLocation: { loc } } as any);

			// dotted paths: MongoDB sets just `geoLocation.loc`, the stored
			// sub-document is not replaced
			expect(mockDb.update.mock.calls).toEqual([
				[userId, { 'geoLocation.loc': loc }],
			]);
			expect(mockDb.update.mock.calls[0][1]).not.toHaveProperty(
				'geoLocation',
			);
		});

		it('keeps the stored loc when only city is sent', async () => {
			await service.updateUser(userId, {
				geoLocation: { city: 'Plovdiv' },
			} as any);

			expect(mockDb.update.mock.calls).toEqual([
				[userId, { 'geoLocation.city': 'Plovdiv' }],
			]);
		});

		it('replaces the stored address with a whole new one, so a postcode left out is dropped', async () => {
			// the admin and merchant forms leave out a cleared postcode, the
			// shop apps send a new address without postcode and notes
			const geoLocation = {
				countryId: 0,
				city: 'Ruse',
				streetAddress: 'Danube',
				house: '5',
				loc: point(25.95, 43.85),
			};

			await service.updateUser(userId, {
				firstName: 'New',
				geoLocation,
			} as any);

			expect(mockDb.update.mock.calls).toEqual([
				[userId, { firstName: 'New', geoLocation }],
			]);
		});

		it('refuses a merge without loc when no position is stored, and writes nothing', async () => {
			for (const stored of [
				{ id: userId, isDeleted: false },
				{
					id: userId,
					isDeleted: false,
					geoLocation: { city: 'Sofia' },
				},
			]) {
				mockDb.get.mockReturnValue(of(stored));

				await expect(
					service.updateUser(userId, {
						geoLocation: { city: 'Plovdiv' },
					} as any),
				).rejects.toThrow('Invalid location');
				await expect(
					service.updateUser(userId, {
						'geoLocation.city': 'Plovdiv',
					} as any),
				).rejects.toThrow('Invalid location');
			}

			expect(mockDb.update).not.toHaveBeenCalled();

			// with a loc, the merge brings its own position
			await service.updateUser(userId, {
				geoLocation: { loc: point(1, 2) },
			} as any);

			expect(mockDb.update.mock.calls).toEqual([
				[userId, { 'geoLocation.loc': point(1, 2) }],
			]);
		});

		it('writes a field sent as null, and skips one sent as undefined', async () => {
			await service.updateUser(userId, {
				geoLocation: { postcode: null, notes: undefined },
			} as any);

			expect(mockDb.update.mock.calls).toEqual([
				[userId, { 'geoLocation.postcode': null }],
			]);
		});

		it('refuses a geoLocation field that is a path or an operator', async () => {
			for (const field of ['loc.coordinates', '$set', 'a.b']) {
				await expect(
					service.updateUser(userId, {
						geoLocation: { [field]: 1 },
					} as any),
				).rejects.toThrow('Invalid geoLocation field');
			}

			expect(mockDb.update).not.toHaveBeenCalled();
		});

		it('refuses a geoLocation with a bad loc and writes nothing', async () => {
			for (const geoLocation of invalidGeoLocationUpdates) {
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
