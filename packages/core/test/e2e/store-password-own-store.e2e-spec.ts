import {
	ANONYMOUS,
	createWarehouse,
	defaultAdminToken,
	geoLocation,
	gql,
	gqlData,
	PyroClient,
	unique,
} from './helpers';

/**
 * updateWarehousePassword / updateUserPassword (and their socket.io
 * listeners) check the current password, then set a new one. They never
 * counted wrong current passwords, so a caller could guess without limit,
 * past the login throttle, and a right guess took the account over. Store A's
 * login could do that to any store of the tenant: the store rules checked
 * the role only, never the store id (T-3043).
 *
 * Now a store login changes its own store's password only (admins still
 * change every store's: the admin app's store page), and after 10 wrong
 * current passwords from one address in 15 minutes the account's
 * updatePassword is refused, even with the right one.
 *
 * The calls go through the GraphQL API and the socket.io routers the apps
 * use; whether the old password still logs in is the judge.
 */
describe('updatePassword: own store only, wrong current passwords throttled', () => {
	const STORE_PASSWORD = 'store-password';
	const MAX_FAILURES = 10;

	const updateWarehousePassword = `mutation P($id: String!, $password: WarehousePasswordUpdateInput!) {
		updateWarehousePassword(id: $id, password: $password)
	}`;
	const updateUserPassword = `mutation P($id: String!, $password: UserPasswordUpdateInput!) {
		updateUserPassword(id: $id, password: $password)
	}`;

	/** A store login's token, or null when the password is refused. */
	async function warehouseLogin(
		username: string,
		password: string,
	): Promise<string | null> {
		const { warehouseLogin } = await gqlData<{
			warehouseLogin: { token: string } | null;
		}>(
			`mutation Login($username: String!, $password: String!) {
				warehouseLogin(username: $username, password: $password) { token }
			}`,
			{ username, password },
			ANONYMOUS,
		);

		return warehouseLogin?.token ?? null;
	}

	/** A new store and its login token. */
	async function storeWithLogin() {
		const warehouse = await createWarehouse();
		const token = await warehouseLogin(warehouse.username, STORE_PASSWORD);

		expect(token).toEqual(expect.any(String));

		return {
			id: warehouse.id,
			username: warehouse.username,
			token: token!,
		};
	}

	it("refuses store A's login on store B's password over GraphQL and socket.io, even with the right current password", async () => {
		const A = await storeWithLogin();
		const B = await storeWithLogin();
		const password = { current: STORE_PASSWORD, new: 'taken-over' };

		const res = await gql(
			updateWarehousePassword,
			{ id: B.id, password },
			A.token,
		);
		expect(res.errors?.[0]?.message).toBe(
			'Not allowed: updateWarehousePassword',
		);

		const merchantA = new PyroClient({ token: A.token });
		try {
			await expect(
				merchantA.call('warehouse', 'updatePassword', B.id, password),
			).rejects.toThrow('Not allowed: warehouse.updatePassword');
		} finally {
			merchantA.close();
		}

		expect(await warehouseLogin(B.username, 'taken-over')).toBeNull();
		expect(await warehouseLogin(B.username, STORE_PASSWORD)).toEqual(
			expect.any(String),
		);
	});

	it("lets a store change its own password, and an admin any store's", async () => {
		const B = await storeWithLogin();

		const own = await gql(
			updateWarehousePassword,
			{ id: B.id, password: { current: STORE_PASSWORD, new: 'b-own' } },
			B.token,
		);
		expect(own.errors).toBeUndefined();
		expect(await warehouseLogin(B.username, 'b-own')).toEqual(
			expect.any(String),
		);

		// the admin app's store page, over socket.io
		const admin = new PyroClient({ token: await defaultAdminToken() });
		try {
			await admin.call('warehouse', 'updatePassword', B.id, {
				current: 'b-own',
				new: 'b-admin',
			});
		} finally {
			admin.close();
		}

		expect(await warehouseLogin(B.username, 'b-own')).toBeNull();
		expect(await warehouseLogin(B.username, 'b-admin')).toEqual(
			expect.any(String),
		);
	});

	it(`refuses a store's right current password after ${MAX_FAILURES} wrong ones, and it keeps its password`, async () => {
		const C = await storeWithLogin();

		for (let i = 0; i < MAX_FAILURES; i++) {
			const wrong = await gql(
				updateWarehousePassword,
				{ id: C.id, password: { current: `guess-${i}`, new: 'x' } },
				C.token,
			);
			expect(wrong.errors?.length).toBe(1);
		}

		const right = await gql(
			updateWarehousePassword,
			{
				id: C.id,
				password: { current: STORE_PASSWORD, new: 'taken-over' },
			},
			C.token,
		);
		expect(right.errors?.length).toBe(1);

		expect(await warehouseLogin(C.username, 'taken-over')).toBeNull();
		expect(await warehouseLogin(C.username, STORE_PASSWORD)).toEqual(
			expect.any(String),
		);
	});

	it(`refuses a customer's right current password after ${MAX_FAILURES} wrong ones from an anonymous caller`, async () => {
		const email = `customer_${unique()}@example.com`;
		const { registerUser } = await gqlData<{
			registerUser: { id: string };
		}>(
			`mutation Register($registerInput: UserRegisterInput!) {
				registerUser(registerInput: $registerInput) { id }
			}`,
			{
				registerInput: {
					user: {
						email,
						firstName: 'Ada',
						lastName: 'Lovelace',
						apartment: '3',
						geoLocation: geoLocation(),
					},
					password: 'customer-password',
				},
			},
		);
		const customerLogin = async (password: string) =>
			(
				await gqlData<{ userLogin: { token: string } | null }>(
					`mutation Login($email: String!, $password: String!) {
						userLogin(email: $email, password: $password) { token }
					}`,
					{ email, password },
					ANONYMOUS,
				)
			).userLogin;

		// the shops call it over socket.io (user-auth is public, as before)
		const shop = new PyroClient();
		try {
			for (let i = 0; i < MAX_FAILURES; i++) {
				await expect(
					shop.call('user-auth', 'updatePassword', registerUser.id, {
						current: `guess-${i}`,
						new: 'x',
					}),
				).rejects.toThrow();
			}
		} finally {
			shop.close();
		}

		const right = await gql(
			updateUserPassword,
			{
				id: registerUser.id,
				password: { current: 'customer-password', new: 'taken-over' },
			},
			ANONYMOUS,
		);
		expect(right.errors?.length).toBe(1);

		expect(await customerLogin('taken-over')).toBeNull();
		expect(await customerLogin('customer-password')).toEqual(
			expect.objectContaining({ token: expect.any(String) }),
		);
	});
});
