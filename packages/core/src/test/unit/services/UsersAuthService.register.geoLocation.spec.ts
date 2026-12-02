import 'reflect-metadata';
import { invalidGeoLocations, validGeoLocations } from './geoLocationCases';

// Keep the heavy service graph (mongoose models, env, router wiring, bcrypt and
// jwt) out of this unit test: only what `register()` hands to the customers
// service is exercised.
jest.mock('@pyro/io', () => ({
	asyncListener: () => () => undefined,
	routerName: () => () => undefined,
}));
jest.mock('@pyro/db-server/entity-service', () => ({
	EntityService: class {},
}));
jest.mock('../../../env', () => ({
	env: { USER_PASSWORD_BCRYPT_SALT_ROUNDS: 1 },
}));
jest.mock('../../../helpers/Log', () => ({
	createEverLogger: () => ({ info: jest.fn(), error: jest.fn() }),
}));
jest.mock('../../../services/users/UsersService', () => ({
	UsersService: class {},
}));
jest.mock('../../../services/invites', () => ({ InvitesService: class {} }));
jest.mock('../../../services/auth', () => ({ AuthService: class {} }));

import { UsersAuthService } from '../../../services/users/UsersAuthService';

describe('UsersAuthService.register writes a position only when it is valid', () => {
	const user = { firstName: 'Ana', lastName: 'Ivanova', email: 'a@example.com' };

	let create: jest.Mock;
	let service: UsersAuthService;

	beforeEach(() => {
		create = jest.fn(async (obj) => obj);

		service = new UsersAuthService(
			{ create } as any,
			{} as any,
			(() => ({})) as any,
		);
	});

	it('stores a valid position unchanged, the borders included', async () => {
		for (const geoLocation of validGeoLocations) {
			create.mockClear();

			await service.register({ user: { ...user, geoLocation } } as any);

			expect(create.mock.calls).toEqual([[{ ...user, geoLocation }]]);
		}
	});

	it('refuses a geoLocation without a valid loc and creates nothing', async () => {
		for (const geoLocation of invalidGeoLocations) {
			await expect(
				service.register({ user: { ...user, geoLocation } } as any),
			).rejects.toThrow('Invalid location');
		}

		expect(create).not.toHaveBeenCalled();
	});

	it('still registers a customer without a geoLocation', async () => {
		await service.register({ user: { ...user } } as any);

		expect(create.mock.calls).toEqual([[user]]);
	});
});
