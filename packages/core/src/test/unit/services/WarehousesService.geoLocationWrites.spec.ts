import 'reflect-metadata';
import { of } from 'rxjs';
import Warehouse from '@modules/server.common/entities/Warehouse';
import { invalidGeoLocations, validGeoLocations } from './geoLocationCases';

// Keep the heavy service graph (mongoose models, env, router wiring) out of
// this unit test: the DBService base is a stub that records the writes of
// `register()`, `updateGeoLocation()` and `save()`.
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
	env: { USER_PASSWORD_BCRYPT_SALT_ROUNDS: 1 },
}));
jest.mock('../../../helpers/Log', () => ({
	createEverLogger: () => ({ info: jest.fn(), error: jest.fn() }),
}));
jest.mock('../../../services/products', () => ({ ProductsService: class {} }));
jest.mock('../../../services/auth', () => ({}));

import { WarehousesService } from '../../../services/warehouses/WarehousesService';

describe('WarehousesService writes a position only when it is valid', () => {
	const storeId = '5c4f1b3e2d4a1b0012345678';
	const storeToken = 'store-token';

	let service: WarehousesService;

	// `save` gets what the socket serializer builds: `new Warehouse(input)`.
	const serialized = (input: object) =>
		new Warehouse({ _id: storeId, barcodeData: 'code', ...input } as any);

	beforeEach(() => {
		mockDb.update.mockReset();
		mockDb.update.mockImplementation(async (_id, obj) => obj);
		mockDb.create.mockReset();
		mockDb.create.mockImplementation(async (obj) => obj);
		mockDb.get.mockReset();
		mockDb.get.mockReturnValue(of({ id: storeId, isDeleted: false }));

		service = new WarehousesService(
			{} as any,
			(() => ({
				getVerifiedId: (token: string, role: string) =>
					token === storeToken && role === 'warehouse' ? storeId : null,
			})) as any,
		);
	});

	describe('updateGeoLocation', () => {
		it('stores a valid position unchanged, the borders included', async () => {
			for (const geoLocation of validGeoLocations) {
				mockDb.update.mockClear();

				await service.updateGeoLocation(storeId, geoLocation, storeToken);

				expect(mockDb.update.mock.calls).toEqual([
					[storeId, { geoLocation }],
				]);
			}
		});

		it('refuses a bad position, and reads and writes nothing', async () => {
			for (const geoLocation of invalidGeoLocations) {
				await expect(
					service.updateGeoLocation(storeId, geoLocation, storeToken),
				).rejects.toThrow('Invalid location');
			}

			expect(mockDb.get).not.toHaveBeenCalled();
			expect(mockDb.update).not.toHaveBeenCalled();
		});
	});

	describe('save', () => {
		it('stores a valid position unchanged, the borders included', async () => {
			for (const geoLocation of validGeoLocations) {
				mockDb.update.mockClear();

				await service.save(serialized({ geoLocation }), storeToken);

				expect(mockDb.update).toHaveBeenCalledTimes(1);
				const written = mockDb.update.mock.calls[0][1].geoLocation;
				expect(written.loc).toEqual(geoLocation.loc);
			}
		});

		it('refuses a geoLocation without a valid loc and writes nothing', async () => {
			// `new Warehouse` drops a null geoLocation, so null is not sent here
			for (const geoLocation of invalidGeoLocations.filter(Boolean)) {
				await expect(
					service.save(serialized({ name: 'x', geoLocation }), storeToken),
				).rejects.toThrow('Invalid location');
			}

			expect(mockDb.get).not.toHaveBeenCalled();
			expect(mockDb.update).not.toHaveBeenCalled();
		});

		it('leaves the stored position alone when the store has no geoLocation', async () => {
			await service.save(serialized({ name: 'New name' }), storeToken);

			expect(mockDb.update).toHaveBeenCalledTimes(1);
			expect(mockDb.update.mock.calls[0][1].geoLocation).toBeUndefined();
			expect(mockDb.update.mock.calls[0][1].name).toBe('New name');
		});
	});

	describe('register', () => {
		const warehouse = { name: 'Store', username: 'store' };

		it('stores a valid position unchanged, the borders included', async () => {
			for (const geoLocation of validGeoLocations) {
				mockDb.create.mockClear();

				await service.register({
					warehouse: { ...warehouse, geoLocation },
				} as any);

				expect(mockDb.create.mock.calls).toEqual([
					[{ ...warehouse, geoLocation }],
				]);
			}
		});

		it('refuses a geoLocation without a valid loc and creates nothing', async () => {
			for (const geoLocation of invalidGeoLocations) {
				await expect(
					service.register({
						warehouse: { ...warehouse, geoLocation },
					} as any),
				).rejects.toThrow('Invalid location');
			}

			expect(mockDb.create).not.toHaveBeenCalled();
		});

		it('still registers a store without a geoLocation', async () => {
			await service.register({ warehouse } as any);

			expect(mockDb.create.mock.calls).toEqual([[warehouse]]);
		});
	});
});
