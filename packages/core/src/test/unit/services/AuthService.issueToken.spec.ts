import 'reflect-metadata';
import jwt from 'jsonwebtoken';

// Only AuthService.issueToken / login / getVerifiedId run for real: the model
// is a stub, bcrypt a fake, and the tenant directory is spied on.
jest.mock('@pyro/db-server/entity-service', () => ({
	EntityService: class {
		DBObject: new (raw: unknown) => unknown;

		parse(raw: unknown) {
			return raw == null ? null : new this.DBObject(raw);
		}
	},
}));
jest.mock('bcrypt', () => ({
	hash: jest.fn(async (data: unknown) => `hashed:${String(data)}`),
	compare: jest.fn(
		async (data: unknown, hash: unknown) => hash === `hashed:${data}`,
	),
}));
jest.mock('../../../env', () => ({
	env: { JWT_SECRET: 'unit-test-jwt-secret' },
}));

import { AuthService } from '../../../services/auth/AuthService';
import { TenantContext } from '../../../tenant/tenant-context';
import { tenantDirectory } from '../../../tenant/tenant-directory';

const SECRET = 'unit-test-jwt-secret';
const TENANT = '0000000000000000000000aa';
const DEFAULT_TENANT = '0000000000000000000000dd';

class Account {
	_id: string;
	tenantId?: string;
	hash?: string;

	constructor(raw: Record<string, unknown>) {
		Object.assign(this, raw);
	}

	get id(): string {
		return String(this._id);
	}
}

describe('AuthService.issueToken', () => {
	let service: AuthService<any>;
	let stored: Record<string, unknown> | null;
	let status: 'active' | 'suspended';

	beforeEach(() => {
		stored = null;
		status = 'active';

		jest.spyOn(tenantDirectory, 'getDefaultTenantId').mockReturnValue(
			DEFAULT_TENANT,
		);
		jest.spyOn(tenantDirectory, 'byId').mockImplementation(
			async () => ({ status }) as any,
		);

		service = new AuthService<any>();
		service.setConfig({ role: 'user', Entity: Account, saltRounds: 4 });
		Object.assign(service, {
			Model: {
				findOne: jest.fn(() => ({
					select: () => ({
						lean: () => ({ exec: async () => stored }),
					}),
				})),
			},
		});
	});

	afterEach(() => jest.restoreAllMocks());

	it('signs { id, role, tenantId } with the JWT secret, without an expiry', async () => {
		const token = await service.issueToken({ id: 'u1', tenantId: TENANT });

		const payload = jwt.verify(token!, SECRET) as Record<string, unknown>;

		expect(payload).toMatchObject({ id: 'u1', role: 'user', tenantId: TENANT });
		expect(payload.exp).toBeUndefined();
	});

	it('puts an account without a tenant in the default tenant, as login does', async () => {
		const token = await service.issueToken({ id: 'u1' });

		expect(jwt.decode(token!)).toMatchObject({ tenantId: DEFAULT_TENANT });
	});

	it('returns null when the tenant is not active, or unknown', async () => {
		status = 'suspended';
		await expect(
			service.issueToken({ id: 'u1', tenantId: TENANT }),
		).resolves.toBeNull();

		jest.spyOn(tenantDirectory, 'byId').mockResolvedValue(null as any);
		await expect(
			service.issueToken({ id: 'u1', tenantId: TENANT }),
		).resolves.toBeNull();
	});

	it('gives login the same claims as issueToken, and the token verifies for the new id', async () => {
		stored = { _id: 'u1', tenantId: TENANT, hash: 'hashed:secret' };

		const res = await TenantContext.run({ tenantId: TENANT }, () =>
			service.login({ email: 'a@example.com' }, 'secret'),
		);

		expect(res!.entity.hash).toBeUndefined();

		const issued = await service.issueToken({ id: 'u1', tenantId: TENANT });

		const { iat: _a, ...fromLogin } = jwt.decode(res!.token) as Record<
			string,
			unknown
		>;
		const { iat: _b, ...fromIssue } = jwt.decode(issued!) as Record<
			string,
			unknown
		>;

		expect(fromLogin).toEqual(fromIssue);

		TenantContext.run({ tenantId: TENANT }, () => {
			expect(service.getVerifiedId(issued!)).toBe('u1');
		});
	});

	it('still refuses a login whose tenant is not active', async () => {
		stored = { _id: 'u1', tenantId: TENANT, hash: 'hashed:secret' };
		status = 'suspended';

		await expect(
			TenantContext.run({ tenantId: TENANT }, () =>
				service.login({ email: 'a@example.com' }, 'secret'),
			),
		).resolves.toBeNull();
	});

	it('still refuses a wrong password', async () => {
		stored = { _id: 'u1', tenantId: TENANT, hash: 'hashed:secret' };

		await expect(
			TenantContext.run({ tenantId: TENANT, clientIp: '203.0.113.99' }, () =>
				service.login({ email: 'b@example.com' }, 'wrong'),
			),
		).resolves.toBeNull();
	});
});
