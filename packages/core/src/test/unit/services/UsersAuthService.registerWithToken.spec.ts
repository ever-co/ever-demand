import 'reflect-metadata';

// Keep the heavy service graph out of this unit test: only what
// `registerWithToken()` returns, and what it asks the AuthService to sign.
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
import { TenantContext } from '../../../tenant/tenant-context';

describe('UsersAuthService.registerWithToken', () => {
	const TENANT = '0000000000000000000000aa';
	const input = {
		user: {
			apartment: '3',
			geoLocation: { loc: { type: 'Point', coordinates: [23, 42] } },
		},
	} as any;

	let create: jest.Mock;
	let issueToken: jest.Mock;
	let service: UsersAuthService;

	beforeEach(() => {
		create = jest.fn(async (obj) => ({
			...obj,
			id: 'new-user',
			tenantId: TENANT,
		}));
		issueToken = jest.fn(async () => 'signed-token');

		service = new UsersAuthService(
			{ create } as any,
			{} as any,
			(() => ({ issueToken })) as any,
		);
	});

	it('returns the new customer and a token signed for that record only', async () => {
		const res = await service.registerWithToken(input);

		expect(res.token).toBe('signed-token');
		expect(res.user.id).toBe('new-user');
		expect(create).toHaveBeenCalledTimes(1);
		expect(issueToken).toHaveBeenCalledTimes(1);
		expect(issueToken).toHaveBeenCalledWith({
			id: 'new-user',
			tenantId: TENANT,
		});
	});

	it("signs for the shop's tenant when the record does not say it", async () => {
		create.mockResolvedValue({ id: 'new-user' });

		await TenantContext.run({ tenantId: TENANT }, () =>
			service.registerWithToken(input),
		);

		expect(issueToken).toHaveBeenCalledWith({
			id: 'new-user',
			tenantId: TENANT,
		});
	});

	it('creates nothing and signs nothing for an invalid position', async () => {
		await expect(
			service.registerWithToken({
				user: { geoLocation: { loc: { type: 'Point', coordinates: [999, 0] } } },
			} as any),
		).rejects.toThrow('Invalid location');

		expect(create).not.toHaveBeenCalled();
		expect(issueToken).not.toHaveBeenCalled();
	});

	it('fails when the tenant is not active, instead of returning a missing token', async () => {
		issueToken.mockResolvedValue(null);

		await expect(service.registerWithToken(input)).rejects.toThrow(
			'not active',
		);
	});

	it('leaves register() as it was: the customer only, no token', async () => {
		const user = await service.register(input);

		expect(user).toMatchObject({ id: 'new-user' });
		expect(issueToken).not.toHaveBeenCalled();
	});
});
