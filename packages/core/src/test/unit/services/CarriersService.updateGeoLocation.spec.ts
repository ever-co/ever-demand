import 'reflect-metadata';
import { of } from 'rxjs';
import GeoLocation from '@modules/server.common/entities/GeoLocation';
import { isValidGeoPoint } from '../../../helpers/geoLocation';

// Keep the heavy service graph (mongoose models, env, router wiring) out of
// this unit test: the DBService base is a stub that records the writes of
// `updateGeoLocation()`.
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
	env: { CARRIER_PASSWORD_BCRYPT_SALT_ROUNDS: 1 },
}));
jest.mock('../../../helpers/Log', () => ({
	createEverLogger: () => ({ info: jest.fn(), error: jest.fn() }),
}));
jest.mock('../../../services/auth', () => ({}));

import { CarriersService } from '../../../services/carriers/CarriersService';

const CARRIER = '00000000000000000000000a';

const at = (lng: unknown, lat: unknown, type: unknown = 'Point') =>
	({ city: 'Sofia', loc: { type, coordinates: [lng, lat] } }) as any;

describe('isValidGeoPoint', () => {
	it('accepts points on the globe, borders included', () => {
		for (const [lng, lat] of [
			[23.32, 42.69],
			[0, 0],
			[-180, -90],
			[180, 90],
			[-73.98, 40.75],
		]) {
			expect(
				isValidGeoPoint({ type: 'Point', coordinates: [lng, lat] }),
			).toBe(true);
		}
	});

	it('refuses everything else', () => {
		const bad: unknown[] = [
			undefined,
			null,
			'Point',
			{},
			{ type: 'Point' },
			{ type: 'Point', coordinates: null },
			{ type: 'Point', coordinates: [] },
			{ type: 'Point', coordinates: [1] },
			{ type: 'Point', coordinates: [1, 2, 3] },
			{ type: 'Polygon', coordinates: [1, 2] },
			{ type: 'Point', coordinates: [NaN, 0] },
			{ type: 'Point', coordinates: [0, Infinity] },
			{ type: 'Point', coordinates: ['23.3', '42.6'] },
			{ type: 'Point', coordinates: [180.0001, 0] },
			{ type: 'Point', coordinates: [-180.0001, 0] },
			{ type: 'Point', coordinates: [0, 90.0001] },
			{ type: 'Point', coordinates: [0, -90.0001] },
			// latitude and longitude swapped, a classic mistake
			{ type: 'Point', coordinates: [42.69, 123.32] },
		];

		for (const loc of bad) {
			expect(isValidGeoPoint(loc)).toBe(false);
		}
	});

	it('is the same check as GeoLocation.isLocValid', () => {
		for (const loc of [
			{ type: 'Point', coordinates: [23.32, 42.69] },
			{ type: 'Point', coordinates: ['23.3', '42.6'] },
			{ type: 'Point', coordinates: [181, 0] },
			{ type: 'Polygon', coordinates: [1, 2] },
			undefined,
		]) {
			expect(new GeoLocation({ loc } as any).isLocValid).toBe(
				isValidGeoPoint(loc),
			);
		}
	});
});

describe('CarriersService.updateGeoLocation: refuses a position that is not on the globe', () => {
	let service: CarriersService;

	beforeEach(() => {
		mockDb.update.mockReset();
		mockDb.update.mockImplementation(async (id, obj) => ({ id, ...obj }));
		mockDb.get.mockReset();
		mockDb.get.mockReturnValue(of({ id: CARRIER, isDeleted: false }));

		service = new CarriersService((() => ({})) as any);
	});

	it('stores a valid position as before', async () => {
		const geoLocation = at(23.32, 42.69);

		await expect(
			service.updateGeoLocation(CARRIER, geoLocation),
		).resolves.toEqual({ id: CARRIER, geoLocation });
		expect(mockDb.update).toHaveBeenCalledWith(CARRIER, { geoLocation });
	});

	it('refuses a bad position and writes nothing', async () => {
		const bad = [
			at(NaN, 42.69),
			at(23.32, 91),
			at(181, 42.69),
			at('23.32', '42.69'),
			at(23.32, 42.69, 'Polygon'),
			{ city: 'Sofia' },
			{ loc: null },
			null,
			undefined,
		];

		for (const geoLocation of bad) {
			await expect(
				service.updateGeoLocation(CARRIER, geoLocation as any),
			).rejects.toThrow('Invalid location');
		}

		expect(mockDb.update).not.toHaveBeenCalled();
	});
});
