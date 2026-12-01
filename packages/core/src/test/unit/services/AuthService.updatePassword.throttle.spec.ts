import 'reflect-metadata';
import bcrypt from 'bcrypt';
import { WrongPasswordError } from '@modules/server.common/errors/WrongPasswordError';

// Only AuthService.updatePassword and the login throttle run for real. The
// model is an in-memory record; bcrypt is a fake that, like the real one,
// throws on anything but strings and answers after a tick.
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
	compare: jest.fn(async (data: unknown, hash: unknown) => {
		if (typeof data !== 'string' || typeof hash !== 'string') {
			throw new Error('data and hash must be strings');
		}

		await new Promise((resolve) => setImmediate(resolve));

		return hash === `hashed:${data}`;
	}),
}));
jest.mock('../../../env', () => ({
	env: { JWT_SECRET: 'unit-test-jwt-secret' },
}));

import { AuthService } from '../../../services/auth/AuthService';
import { LOGIN_MAX_FAILURES } from '../../../services/auth/login-throttle';
import { TenantContext } from '../../../tenant/tenant-context';
import { tenantDirectory } from '../../../tenant/tenant-directory';

const TENANT = '0000000000000000000000aa';
const compare = bcrypt.compare as unknown as jest.Mock;

class Account {
	_id: string;
	hash?: string;

	constructor(raw: Record<string, unknown>) {
		Object.assign(this, raw);
	}

	get id(): string {
		return String(this._id);
	}
}

/**
 * updatePassword lets a caller try a current password and, when it is right,
 * set a new one. Wrong guesses count against the login throttle (10 per 15
 * minutes per client address and account), so the call cannot be used to
 * guess a store's or a customer's password without limit and take the
 * account over (T-3043).
 */
describe.each(['warehouse', 'user'])(
	'AuthService.updatePassword of a %s login',
	(role) => {
		let records: Map<string, { _id: string; hash?: string }>;
		let findByIdAndUpdate: jest.Mock;
		/** the account a login finds (Model.findOne) */
		let ownLogin: Record<string, unknown> | null;
		let service: AuthService<any>;
		let seq = 0;

		/** A new account (ids are never reused: the throttle is per process). */
		function account(hash: string | null = 'hashed:right') {
			seq += 1;
			const id = `5f00000000000000000${role === 'user' ? 'c' : 'b'}${String(seq).padStart(4, '0')}`;
			records.set(id, hash == null ? { _id: id } : { _id: id, hash });
			return id;
		}

		function updatePassword(
			id: string,
			password: unknown,
			clientIp = '203.0.113.7',
		) {
			return TenantContext.run({ tenantId: TENANT, clientIp }, () =>
				service.updatePassword(id, password as any),
			);
		}

		/** `count` calls with a wrong current password, each refused. */
		async function guessWrong(
			id: string,
			count: number,
			clientIp?: string,
		) {
			for (let i = 0; i < count; i++) {
				await expect(
					updatePassword(
						id,
						{ current: `guess-${i}`, new: 'taken-over' },
						clientIp,
					),
				).rejects.toBeInstanceOf(WrongPasswordError);
			}
		}

		beforeEach(() => {
			records = new Map();
			compare.mockClear();
			// Mongo casts an ObjectId from hex of either case
			const find = (id: unknown) => records.get(String(id).toLowerCase());

			findByIdAndUpdate = jest.fn((id: unknown, update: object) => ({
				lean: () => ({
					exec: async () => {
						const record = find(id);
						if (record) {
							Object.assign(record, update);
						}
						return record ? { ...record } : null;
					},
				}),
			}));

			service = new AuthService<any>();
			service.setConfig({ role, Entity: Account, saltRounds: 4 });
			Object.assign(service, {
				Model: {
					findById: jest.fn((id: unknown) => ({
						select: () => ({
							lean: () => ({
								exec: async () => {
									const record = find(id);
									return record ? { ...record } : null;
								},
							}),
						}),
					})),
					findByIdAndUpdate,
					findOne: jest.fn(() => ({
						select: () => ({
							lean: () => ({ exec: async () => ownLogin }),
						}),
					})),
				},
			});
		});

		it('changes the password when the current one is right', async () => {
			const id = account();

			await updatePassword(id, { current: 'right', new: 'next' });

			expect(records.get(id)!.hash).toBe('hashed:next');
		});

		it(`refuses the right password after ${LOGIN_MAX_FAILURES} wrong ones, without checking it, and keeps the hash`, async () => {
			const id = account();

			await guessWrong(id, LOGIN_MAX_FAILURES);
			expect(compare).toHaveBeenCalledTimes(LOGIN_MAX_FAILURES);

			await expect(
				updatePassword(id, { current: 'right', new: 'taken-over' }),
			).rejects.toBeInstanceOf(WrongPasswordError);

			expect(compare).toHaveBeenCalledTimes(LOGIN_MAX_FAILURES);
			expect(findByIdAndUpdate).not.toHaveBeenCalled();
			expect(records.get(id)!.hash).toBe('hashed:right');
		});

		it('does not block the same account from another client address', async () => {
			const id = account();

			await guessWrong(id, LOGIN_MAX_FAILURES, '198.51.100.1');

			await updatePassword(
				id,
				{ current: 'right', new: 'next' },
				'198.51.100.2',
			);

			expect(records.get(id)!.hash).toBe('hashed:next');
		});

		it('starts the count again after a right password', async () => {
			const id = account();

			await guessWrong(id, LOGIN_MAX_FAILURES - 1);
			await updatePassword(id, { current: 'right', new: 'second' });

			// without the reset this would be the 19th failure: blocked
			await guessWrong(id, LOGIN_MAX_FAILURES - 1);
			await updatePassword(id, { current: 'second', new: 'third' });
			expect(records.get(id)!.hash).toBe('hashed:third');

			await guessWrong(id, LOGIN_MAX_FAILURES);
			await expect(
				updatePassword(id, { current: 'third', new: 'taken-over' }),
			).rejects.toBeInstanceOf(WrongPasswordError);
			expect(records.get(id)!.hash).toBe('hashed:third');
		});

		it('counts the account, however its id is spelled', async () => {
			const id = account();

			await guessWrong(id, LOGIN_MAX_FAILURES);

			await expect(
				updatePassword(id.toUpperCase(), {
					current: 'right',
					new: 'taken-over',
				}),
			).rejects.toBeInstanceOf(WrongPasswordError);
			expect(records.get(id)!.hash).toBe('hashed:right');
		});

		it("does not let a login named after the account's count reset it", async () => {
			const id = account();
			const subject = `password:${id}`;
			// the caller's own account, whose username / email spells that name
			ownLogin = {
				_id: '5f0000000000000000000fff',
				username: subject,
				email: subject,
				hash: 'hashed:mine',
			};
			// the login stops after its check of the password
			const byId = jest
				.spyOn(tenantDirectory, 'byId')
				.mockResolvedValue(null as any);

			try {
				await guessWrong(id, LOGIN_MAX_FAILURES - 1);

				await TenantContext.run(
					{ tenantId: TENANT, clientIp: '203.0.113.7' },
					() =>
						service.login(
							role === 'user'
								? { email: subject }
								: { username: subject },
							'mine',
						),
				);
				expect(compare).toHaveBeenLastCalledWith('mine', 'hashed:mine');

				await guessWrong(id, 1);
				await expect(
					updatePassword(id, { current: 'right', new: 'taken-over' }),
				).rejects.toBeInstanceOf(WrongPasswordError);
				expect(records.get(id)!.hash).toBe('hashed:right');
			} finally {
				byId.mockRestore();
			}
		});

		it(`checks at most ${LOGIN_MAX_FAILURES} guesses sent at once`, async () => {
			const id = account();

			const results = await Promise.allSettled(
				Array.from({ length: 3 * LOGIN_MAX_FAILURES }, (_, i) =>
					updatePassword(id, { current: `guess-${i}`, new: 'x' }),
				),
			);

			expect(results.every((r) => r.status === 'rejected')).toBe(true);
			expect(compare.mock.calls.length).toBeLessThanOrEqual(
				LOGIN_MAX_FAILURES,
			);

			await expect(
				updatePassword(id, { current: 'right', new: 'taken-over' }),
			).rejects.toBeInstanceOf(WrongPasswordError);
			expect(records.get(id)!.hash).toBe('hashed:right');
		});

		it.each([
			['a missing password object', undefined],
			['a number as the current password', { current: 1234, new: 'x' }],
			[
				'an operator object as the current password',
				{ current: { $ne: '' }, new: 'x' },
			],
			['no new password', { current: 'right' }],
			['an array as the new password', { current: 'right', new: ['x'] }],
		])('refuses %s with WrongPasswordError', async (_what, password) => {
			const id = account();

			await expect(updatePassword(id, password)).rejects.toBeInstanceOf(
				WrongPasswordError,
			);

			expect(compare).not.toHaveBeenCalled();
			expect(findByIdAndUpdate).not.toHaveBeenCalled();
			expect(records.get(id)!.hash).toBe('hashed:right');
		});

		it('refuses an account that does not exist with WrongPasswordError', async () => {
			await expect(
				updatePassword('5f0000000000000000000000', {
					current: 'right',
					new: 'x',
				}),
			).rejects.toBeInstanceOf(WrongPasswordError);

			expect(findByIdAndUpdate).not.toHaveBeenCalled();
		});

		it('refuses an account without a password with WrongPasswordError', async () => {
			const id = account(null);

			await expect(
				updatePassword(id, { current: 'anything', new: 'x' }),
			).rejects.toBeInstanceOf(WrongPasswordError);

			expect(compare).not.toHaveBeenCalled();
			expect(findByIdAndUpdate).not.toHaveBeenCalled();
		});
	},
);
