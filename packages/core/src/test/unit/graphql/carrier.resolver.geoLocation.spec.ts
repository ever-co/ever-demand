import 'reflect-metadata';
import {
	invalidGeoLocationUpdates,
	point,
	validGeoLocations,
} from '../services/geoLocationCases';

// Keep the heavy service graph (mongoose models, env, router wiring) out of
// this unit test: only `updateCarrier()` is exercised, against stub services.
jest.mock('../../../services/carriers', () => ({ CarriersService: class {} }));
jest.mock('../../../services/devices', () => ({ DevicesService: class {} }));
jest.mock('../../../services/warehouses', () => ({
	WarehousesCarriersService: class {},
}));

import { CarrierResolver } from '../../../graphql/carriers/carrier.resolver';

describe('CarrierResolver.updateCarrier geoLocation', () => {
	const id = 'carrier-1';

	let resolver: CarrierResolver;
	let update: jest.Mock;

	beforeEach(() => {
		update = jest.fn(async (_id, updateInput) => ({ id, ...updateInput }));

		const carriersService = {
			throwIfNotExists: jest.fn(async () => undefined),
			update,
		};

		resolver = new CarrierResolver(
			carriersService as any,
			{} as any,
			{} as any,
		);
	});

	it('keeps the stored city, street and postcode when only loc is sent', async () => {
		const loc = point(23.32, 42.69);

		await resolver.updateCarrier(undefined, {
			id,
			updateInput: { geoLocation: { loc } },
		});

		expect(update.mock.calls).toEqual([[id, { 'geoLocation.loc': loc }]]);
	});

	it('keeps the stored loc when only city is sent', async () => {
		await resolver.updateCarrier(undefined, {
			id,
			updateInput: { geoLocation: { city: 'Plovdiv' } },
		});

		expect(update.mock.calls).toEqual([
			[id, { 'geoLocation.city': 'Plovdiv' }],
		]);
	});

	it('refuses a geoLocation with a bad loc and writes nothing', async () => {
		for (const geoLocation of invalidGeoLocationUpdates) {
			await expect(
				resolver.updateCarrier(undefined, {
					id,
					updateInput: { firstName: 'New', geoLocation },
				}),
			).rejects.toThrow('Invalid location');
		}

		expect(update).not.toHaveBeenCalled();
	});

	it('stores a valid position field by field, the borders included', async () => {
		for (const geoLocation of validGeoLocations) {
			update.mockClear();

			await resolver.updateCarrier(undefined, {
				id,
				updateInput: { geoLocation },
			});

			expect(update.mock.calls).toEqual([
				[
					id,
					{
						'geoLocation.city': geoLocation.city,
						'geoLocation.loc': geoLocation.loc,
					},
				],
			]);
		}
	});

	it('leaves the stored position alone when there is no geoLocation', async () => {
		await resolver.updateCarrier(undefined, {
			id,
			updateInput: { firstName: 'New' },
		});

		expect(update.mock.calls).toEqual([[id, { firstName: 'New' }]]);
	});
});
