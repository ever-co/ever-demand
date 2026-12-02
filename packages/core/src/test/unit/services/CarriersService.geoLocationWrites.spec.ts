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
// `register()` and `updateById()`.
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

const CARRIER = '00000000000000000000000a';

describe('CarriersService writes a position only when it is valid', () => {
	let service: CarriersService;

	beforeEach(() => {
		mockDb.update.mockReset();
		mockDb.update.mockImplementation(async (id, obj) => ({ id, ...obj }));
		mockDb.create.mockReset();
		mockDb.create.mockImplementation(async (obj) => obj);
		mockDb.get.mockReset();
		mockDb.get.mockReturnValue(
			of({
				id: CARRIER,
				isDeleted: false,
				geoLocation: { city: 'Sofia', loc: point(23.32, 42.69) },
			}),
		);

		service = new CarriersService((() => ({})) as any);
	});

	describe('updateById', () => {
		it('stores a valid position field by field, the borders included', async () => {
			for (const geoLocation of validGeoLocations) {
				mockDb.update.mockClear();

				await service.updateById(CARRIER, { geoLocation } as any);

				expect(mockDb.update.mock.calls).toEqual([
					[
						CARRIER,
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

			await service.updateById(CARRIER, { geoLocation: { loc } } as any);

			expect(mockDb.update.mock.calls).toEqual([
				[CARRIER, { 'geoLocation.loc': loc }],
			]);
		});

		it('keeps the stored loc when only city is sent', async () => {
			await service.updateById(CARRIER, {
				geoLocation: { city: 'Plovdiv' },
			} as any);

			expect(mockDb.update.mock.calls).toEqual([
				[CARRIER, { 'geoLocation.city': 'Plovdiv' }],
			]);
		});

		it('replaces the stored address with a whole new one, so a postcode left out is dropped', async () => {
			const geoLocation = {
				countryId: 0,
				city: 'Ruse',
				streetAddress: 'Danube',
				house: '5',
				loc: point(25.95, 43.85),
			};

			await service.updateById(CARRIER, { geoLocation } as any);

			expect(mockDb.update.mock.calls).toEqual([
				[CARRIER, { geoLocation }],
			]);
		});

		it('refuses a merge without loc on a carrier without a position, and writes nothing', async () => {
			// a carrier may be registered without a geoLocation
			mockDb.get.mockReturnValue(of({ id: CARRIER, isDeleted: false }));

			await expect(
				service.updateById(CARRIER, {
					geoLocation: { city: 'Plovdiv' },
				} as any),
			).rejects.toThrow('Invalid location');
			await expect(
				service.updateById(CARRIER, {
					'geoLocation.city': 'Plovdiv',
				} as any),
			).rejects.toThrow('Invalid location');

			expect(mockDb.update).not.toHaveBeenCalled();
		});

		it('refuses a geoLocation with a bad loc and writes nothing', async () => {
			for (const geoLocation of invalidGeoLocationUpdates) {
				await expect(
					service.updateById(CARRIER, {
						firstName: 'New',
						geoLocation,
					} as any),
				).rejects.toThrow('Invalid location');
			}

			expect(mockDb.update).not.toHaveBeenCalled();
		});

		it('refuses before it reads the carrier', async () => {
			await expect(
				service.updateById(CARRIER, {
					geoLocation: { loc: point(0, 91) },
				} as any),
			).rejects.toThrow('Invalid location');

			expect(mockDb.get).not.toHaveBeenCalled();
		});

		it('leaves the stored position alone when the payload has no geoLocation', async () => {
			await service.updateById(CARRIER, { firstName: 'New' } as any);
			await service.updateById(CARRIER, {
				firstName: 'New',
				geoLocation: undefined,
			} as any);

			expect(mockDb.update).toHaveBeenCalledTimes(2);
			for (const [, written] of mockDb.update.mock.calls) {
				expect(written.geoLocation).toBeUndefined();
				expect(written.firstName).toBe('New');
			}
		});

		it('checks a dotted path into loc, and lets other geoLocation paths through', async () => {
			await expect(
				service.updateById(CARRIER, {
					'geoLocation.loc': point(181, 0),
				} as any),
			).rejects.toThrow('Invalid location');
			await expect(
				service.updateById(CARRIER, {
					'geoLocation.loc.coordinates': [1, 2],
				} as any),
			).rejects.toThrow('Invalid location');
			expect(mockDb.update).not.toHaveBeenCalled();

			await service.updateById(CARRIER, {
				'geoLocation.loc': point(23.32, 42.69),
			} as any);
			await service.updateById(CARRIER, {
				'geoLocation.city': 'Plovdiv',
			} as any);

			expect(mockDb.update.mock.calls).toEqual([
				[CARRIER, { 'geoLocation.loc': point(23.32, 42.69) }],
				[CARRIER, { 'geoLocation.city': 'Plovdiv' }],
			]);
		});
	});

	describe('register', () => {
		const carrier = { firstName: 'Nora', lastName: 'New', username: 'nora' };

		it('stores a valid position unchanged, the borders included', async () => {
			for (const geoLocation of validGeoLocations) {
				mockDb.create.mockClear();

				await service.register({ carrier: { ...carrier, geoLocation } } as any);

				expect(mockDb.create.mock.calls).toEqual([
					[{ ...carrier, geoLocation }],
				]);
			}
		});

		it('refuses a geoLocation without a valid loc and creates nothing', async () => {
			for (const geoLocation of invalidGeoLocations) {
				await expect(
					service.register({ carrier: { ...carrier, geoLocation } } as any),
				).rejects.toThrow('Invalid location');
			}

			expect(mockDb.create).not.toHaveBeenCalled();
		});

		it('still registers a carrier without a geoLocation', async () => {
			await service.register({ carrier } as any);

			expect(mockDb.create.mock.calls).toEqual([[carrier]]);
		});
	});
});
