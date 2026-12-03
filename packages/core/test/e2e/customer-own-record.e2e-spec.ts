import {
	addProductToWarehouse,
	ANONYMOUS,
	createCarrier,
	createProduct,
	createWarehouse,
	defaultAdminToken,
	geoLocation,
	gql,
	gqlData,
	PyroClient,
	unique,
} from './helpers';

/**
 * Customer data is for the customer and admins (T-3084, phase B of T-3080).
 * Two customers A and B of the same tenant, each with the login token the
 * shops get at registration (user-auth.registerWithToken). B's token, and a
 * socket or request without a login, must not read or change A's data;
 * A's token can, for A; an admin can, for both.
 *
 * Socket.io: user.get, getCards, addPaymentMethod, updateEmail, updateUser,
 * updateGeoLocation and user-orders.get. GraphQL: user, getOrders, updateUser,
 * updateUserEmail, getOrder and createOrder. Each denial case fails on a
 * server where those operations are public.
 */
describe('customer data: the customer or an admin only', () => {
	type Customer = { id: string; token: string; email: string };

	let shop: PyroClient;
	let asA: PyroClient;
	let asB: PyroClient;
	let asAdmin: PyroClient;
	let A: Customer;
	let B: Customer;
	let adminToken: string;
	let warehouseId: string;
	let storeUsername: string;
	let productId: string;
	let orderOfA: string;

	/** The sign-up of the shops: registers and gets the customer's login token. */
	async function register(name: string): Promise<Customer> {
		const email = `${name}_${unique()}@example.com`;
		const { user, token } = await shop.call<{
			user: { _id: string };
			token: string;
		}>('user-auth', 'registerWithToken', {
			user: {
				email,
				firstName: name,
				lastName: 'Customer',
				apartment: '1',
				geoLocation: geoLocation(),
			},
			password: 'customer-password',
		});

		return { id: user._id, token, email };
	}

	/** What the server refused for, and not the operation itself failing for another reason. */
	const REFUSED = /Not allowed|Log in to use/;

	/** 'refused' when the access check stopped the call; 'allowed' for any other outcome. */
	async function outcome(call: Promise<unknown>): Promise<string> {
		try {
			await call;
			return 'allowed';
		} catch (err: any) {
			return REFUSED.test(String(err?.message)) ? 'refused' : 'allowed';
		}
	}

	/** First value of an observable listener, or 'refused' when the access check stopped it. */
	async function firstOf(
		client: PyroClient,
		router: string,
		method: string,
		...args: unknown[]
	): Promise<any> {
		const subscription = await client.observe(router, method, ...args);

		try {
			for (let waited = 0; waited < 5000; waited += 50) {
				if (subscription.errors.length > 0) {
					expect(subscription.values).toEqual([]);
					expect(String(subscription.errors[0].message)).toMatch(REFUSED);
					return 'refused';
				}

				if (subscription.values.length > 0) {
					return subscription.values[0];
				}

				await new Promise((resolve) => setTimeout(resolve, 50));
			}

			throw new Error(`${router}.${method} gave neither a value nor an error`);
		} finally {
			subscription.unsubscribe();
		}
	}

	/** The stored customer, read as an admin. */
	const record = (id: string) => firstOf(asAdmin, 'user', 'get', id);

	/**
	 * The customer's email now: the tests change it (`Customer.email` is the
	 * one it registered with), so a later login or lookup must read it back.
	 */
	const currentEmail = async (customer: Customer): Promise<string> =>
		(await record(customer.id)).email;

	/** The socket.io operations on a customer, called by `client` for the customer `id`. */
	const socketOps = (client: PyroClient, id: string) => ({
		'user.get': async () =>
			(await firstOf(client, 'user', 'get', id)) === 'refused'
				? 'refused'
				: 'allowed',
		'user-orders.get': async () =>
			(await firstOf(client, 'user-orders', 'get', id)) === 'refused'
				? 'refused'
				: 'allowed',
		'user.getCards': () => outcome(client.call('user', 'getCards', id)),
		'user.addPaymentMethod': () =>
			outcome(client.call('user', 'addPaymentMethod', id, 'tok_visa')),
		'user.updateEmail': () =>
			outcome(client.call('user', 'updateEmail', id, `x_${unique()}@example.com`)),
		'user.updateUser': () =>
			outcome(client.call('user', 'updateUser', id, { apartment: '55' })),
		'user.updateGeoLocation': () =>
			outcome(
				client.call('user', 'updateGeoLocation', id, geoLocation([23.33, 42.7], '9')),
			),
	});

	beforeAll(async () => {
		adminToken = await defaultAdminToken();
		shop = new PyroClient();
		asAdmin = new PyroClient({ token: adminToken });

		A = await register('alice');
		B = await register('bob');
		asA = new PyroClient({ token: A.token });
		asB = new PyroClient({ token: B.token });

		const store = await createWarehouse();
		warehouseId = store.id;
		storeUsername = store.username;
		productId = (await createProduct()).id;
		await addProductToWarehouse(warehouseId, productId, 10, 1200);

		// A's order, made by an admin
		const created = await gqlData(
			`mutation O($input: OrderCreateInput!) { createOrder(createInput: $input) { id } }`,
			{
				input: {
					userId: A.id,
					warehouseId,
					products: [{ productId, count: 1 }],
				},
			},
			adminToken,
		);
		orderOfA = created.createOrder.id;
	});

	afterAll(() => {
		for (const client of [shop, asA, asB, asAdmin]) {
			client?.close();
		}
	});

	describe('socket.io', () => {
		it("refuses B's token on every operation on A, and A's data stays", async () => {
			const before = await record(A.id);

			for (const [name, run] of Object.entries(socketOps(asB, A.id))) {
				expect([name, await run()]).toEqual([name, 'refused']);
			}

			const after = await record(A.id);
			expect(after.email).toBe(before.email);
			expect(after.apartment).toBe(before.apartment);
			expect(after.geoLocation).toEqual(before.geoLocation);
			expect(after.stripeCustomerId ?? null).toBeNull();
		});

		it('refuses a socket without a login on every operation', async () => {
			const emailBefore = await currentEmail(A);

			for (const [name, run] of Object.entries(socketOps(shop, A.id))) {
				expect([name, await run()]).toEqual([name, 'refused']);
			}

			expect(await currentEmail(A)).toBe(emailBefore);
		});

		it("lets A's token read A's data and change it", async () => {
			const ops = socketOps(asA, A.id);

			// reads
			expect((await firstOf(asA, 'user', 'get', A.id))._id).toBe(A.id);
			const orders = await firstOf(asA, 'user-orders', 'get', A.id);
			expect(orders.map((o) => o._id)).toContain(orderOfA);

			// cards and payment methods pass the access check (Stripe is not the point here)
			expect(await ops['user.getCards']()).toBe('allowed');
			expect(await ops['user.addPaymentMethod']()).toBe('allowed');

			// writes
			const email = `alice_new_${unique()}@example.com`;
			await asA.call('user', 'updateEmail', A.id, email);
			await asA.call('user', 'updateUser', A.id, { apartment: '55' });
			await asA.call('user', 'updateGeoLocation', A.id, geoLocation([23.33, 42.7], '9'));

			const after = await record(A.id);
			expect(after.email).toBe(email);
			expect(after.apartment).toBe('55');
			expect(after.geoLocation.house).toBe('9');
			expect(after.geoLocation.loc.coordinates).toEqual([23.33, 42.7]);
		});

		it("lets an admin read and change both customers' data", async () => {
			for (const customer of [A, B]) {
				for (const [name, run] of Object.entries(socketOps(asAdmin, customer.id))) {
					expect([name, await run()]).toEqual([name, 'allowed']);
				}
			}
		});

		it('lets a store login edit and list a customer only with an order at its store', async () => {
			const storeLogin = async (username: string) =>
				(
					await gqlData(
						`mutation L($u: String!) { warehouseLogin(username: $u, password: "store-password") { token } }`,
						{ u: username },
						ANONYMOUS,
					)
				).warehouseLogin.token as string;

			// A has an order at this store (orderOfA); B has none there
			const asStore = new PyroClient({ token: await storeLogin(storeUsername) });
			// a store without any order of A or B
			const otherStore = await createWarehouse();
			const asOtherStore = new PyroClient({
				token: await storeLogin(otherStore.username),
			});

			try {
				// the merchant app: its customer's orders at its store, and edits
				const orders = await firstOf(asStore, 'user-orders', 'get', A.id);
				expect(orders.map((o) => o._id)).toContain(orderOfA);
				expect(orders.every((o) => o.warehouse === warehouseId)).toBe(true);

				await asStore.call('user', 'updateUser', A.id, { apartment: '77' });
				expect((await record(A.id)).apartment).toBe('77');

				// not a customer of the store: nothing to list, nothing to change
				expect(await firstOf(asOtherStore, 'user-orders', 'get', A.id)).toEqual([]);

				for (const [client, customer] of [
					[asOtherStore, A],
					[asStore, B],
				] as [PyroClient, Customer][]) {
					const email = `store_set_${unique()}@example.com`;
					expect(
						await outcome(
							client.call('user', 'updateUser', customer.id, {
								apartment: '88',
								email,
							}),
						),
					).toBe('refused');

					const stored = await record(customer.id);
					expect(stored.apartment).not.toBe('88');
					expect(stored.email).not.toBe(email);
				}
			} finally {
				asStore.close();
				asOtherStore.close();
			}
		});

		it('keeps registration, login and the existence checks open to a socket without a login', async () => {
			const login = await shop.call(
				'user-auth',
				'login',
				await currentEmail(B),
				'customer-password',
			);
			expect(login.user._id).toBe(B.id);
			expect(login.token.split('.')).toHaveLength(3);

			const registered = await shop.call('user-auth', 'register', {
				user: { apartment: '2', geoLocation: geoLocation() },
			});
			expect(registered._id).toMatch(/^[0-9a-f]{24}$/);

			expect(await shop.call('user-auth', 'getRegistrationsSettings')).toEqual({
				registrationRequiredOnStart: expect.any(Boolean),
			});
		});

		it("refuses B's token on A's registration info, and A's password change keeps its rules", async () => {
			// adding an email and a password takes the customer's login or an admin's
			const info = { email: `taken_${unique()}@example.com`, password: 'taken-over' };
			expect(
				await outcome(shop.call('user-auth', 'addRegistrationInfo', A.id, info)),
			).toBe('refused');
			expect(
				await outcome(asB.call('user-auth', 'addRegistrationInfo', A.id, info)),
			).toBe('refused');

			// the email may have changed in the tests above: ask the record
			const email = await currentEmail(A);

			// a customer login changes its own password only ...
			const password = { current: 'customer-password', new: 'changed-by-bob' };
			await expect(asB.call('user-auth', 'updatePassword', A.id, password)).rejects.toThrow(
				/Not allowed/,
			);
			expect((await shop.call('user-auth', 'login', email, 'changed-by-bob')) ?? null).toBeNull();

			// ... and the call still works without a login, with the current password
			await shop.call('user-auth', 'updatePassword', A.id, {
				current: 'customer-password',
				new: 'changed-by-alice',
			});
			await asA.call('user-auth', 'updatePassword', A.id, {
				current: 'changed-by-alice',
				new: 'customer-password',
			});
			expect((await shop.call('user-auth', 'login', email, 'customer-password')).user._id).toBe(
				A.id,
			);
		});
	});

	/**
	 * T-3096: the store-scoped customer lists take a store id; a store login
	 * passes its own id only. Another store of the tenant gets the answer for a
	 * store that is not there (so the two cannot be told apart); admins any store.
	 */
	describe('store-scoped customer lists', () => {
		const NO_STORE = /Store with id '[^']*' does not exists!/;
		const missingStore = '0'.repeat(24);

		let asS1: PyroClient;
		let asS2: PyroClient;
		let s1Token: string;
		let s2Token: string;
		let s2Id: string;

		const login = async (username: string) =>
			(
				await gqlData(
					`mutation L($u: String!) { warehouseLogin(username: $u, password: "store-password") { token } }`,
					{ u: username },
					ANONYMOUS,
				)
			).warehouseLogin.token as string;

		beforeAll(async () => {
			const s2 = await createWarehouse();
			s2Id = s2.id;
			s1Token = await login(storeUsername);
			s2Token = await login(s2.username);
			asS1 = new PyroClient({ token: s1Token });
			asS2 = new PyroClient({ token: s2Token });
		});

		afterAll(() => {
			asS1?.close();
			asS2?.close();
		});

		/** The observable listeners among the store reads; the others are calls. */
		const OBSERVABLE = ['warehouse-users.get', 'warehouse-orders.get', 'warehouse-carriers.get'];

		/** The error text of a refused socket call or observable (`router.method`), else 'answered'. */
		async function storeSocketAnswer(
			client: PyroClient,
			name: string,
			storeId: string,
		): Promise<string> {
			const [router, method] = name.split('.');

			if (!OBSERVABLE.includes(name)) {
				try {
					await client.call(router, method, storeId);
					return 'answered';
				} catch (err: any) {
					return String(err?.message);
				}
			}

			const subscription = await client.observe(router, method, storeId);

			try {
				for (let waited = 0; waited < 5000; waited += 50) {
					if (subscription.errors.length > 0) {
						return String(subscription.errors[0].message);
					}

					if (subscription.values.length > 0) {
						return 'answered';
					}

					await new Promise((resolve) => setTimeout(resolve, 50));
				}

				return 'answered';
			} finally {
				subscription.unsubscribe();
			}
		}

		/** warehouse-users.get / getPromise (the customer lists) */
		const socketAnswer = (client: PyroClient, method: 'get' | 'getPromise', storeId: string) =>
			storeSocketAnswer(client, `warehouse-users.${method}`, storeId);

		const gqlAnswer = async (query: string, storeId: string, token: string) =>
			(await gql(query, { id: storeId }, token)).errors?.[0]?.message ?? 'answered';

		const listQuery = `query C($id: String!) { getStoreCustomers(storeId: $id) { id } }`;
		const countQuery = `query C($id: String!) { countStoreCustomers(storeId: $id) }`;

		it("refuses S2's login on S1's customers, by every operation, as for a missing store", async () => {
			for (const method of ['get', 'getPromise'] as const) {
				expect([method, await socketAnswer(asS2, method, warehouseId)]).toEqual([
					method,
					expect.stringMatching(NO_STORE),
				]);
				// the answer for a store that is not there has the same form
				expect([method, await socketAnswer(asS2, method, missingStore)]).toEqual([
					method,
					expect.stringMatching(NO_STORE),
				]);
			}

			for (const query of [listQuery, countQuery]) {
				const foreign = await gql(query, { id: warehouseId }, s2Token);
				expect([query, foreign.errors?.[0]?.message]).toEqual([
					query,
					expect.stringMatching(NO_STORE),
				]);
				expect(JSON.stringify(foreign.data ?? {})).not.toContain(A.id);
			}
		});

		it("lets S1's login reach its own store's customers, and an admin any store", async () => {
			// the list itself, not an error: A ordered at S1 only, nobody at S2
			const socketList = (client: PyroClient, method: 'get' | 'getPromise', id: string) =>
				method === 'get'
					? firstOf(client, 'warehouse-users', 'get', id)
					: client.call('warehouse-users', 'getPromise', id);
			const ids = (users: { _id: string }[]) => users.map((u) => u._id);

			for (const method of ['get', 'getPromise'] as const) {
				for (const client of [asS1, asAdmin]) {
					const users = await socketList(client, method, warehouseId);
					expect([method, ids(users)]).toEqual([method, [A.id]]);
					expect(users[0].firstName).toBe('alice');
				}

				expect([method, await socketList(asAdmin, method, s2Id)]).toEqual([method, []]);
			}

			for (const token of [s1Token, adminToken]) {
				const list = await gqlData(listQuery, { id: warehouseId }, token);
				expect(list.getStoreCustomers.map((u) => u.id)).toEqual([A.id]);

				// the admin store page: the `users` of the store
				const store = await gqlData(
					`query S($id: String!) { warehouse(id: $id) { users { id } } }`,
					{ id: warehouseId },
					token,
				);
				expect(store.warehouse.users.map((u) => u.id)).toEqual([A.id]);
			}

			expect(
				(await gqlData(listQuery, { id: s2Id }, adminToken)).getStoreCustomers,
			).toEqual([]);
			expect(
				(await gqlData(listQuery, { id: s2Id }, s2Token)).getStoreCustomers,
			).toEqual([]);

			// A ordered at S1 only
			const count = await gqlData(countQuery, { id: warehouseId }, s1Token);
			expect(count.countStoreCustomers).toBeGreaterThanOrEqual(1);
			const none = await gqlData(countQuery, { id: s2Id }, s2Token);
			expect(none.countStoreCustomers).toBe(0);
		});

		it("serves S1's orders in delivery with their ids (the merchant Track page), and keeps S2 out", async () => {
			const carrier = await createCarrier();
			const { carrierLogin } = await gqlData(
				`mutation L($u: String!) { carrierLogin(username: $u, password: "carrier-password") { token } }`,
				{ u: carrier.username },
				ANONYMOUS,
			);
			const asCarrier = new PyroClient({ token: carrierLogin.token });
			const query = `query C($id: String!) { getOrdersInDelivery(storeId: $id) { id _id user { id } } }`;

			try {
				// nothing is in delivery yet
				expect(
					(await gqlData(query, { id: warehouseId }, s1Token)).getOrdersInDelivery,
				).toEqual([]);

				// another order of A at S1 (orderOfA stays as it is for the other
				// tests): the store packs it, the carrier takes it and picks it up
				const { createOrder } = await gqlData(
					`mutation O($input: OrderCreateInput!) { createOrder(createInput: $input) { id } }`,
					{ input: { userId: A.id, warehouseId, products: [{ productId, count: 1 }] } },
					adminToken,
				);
				const orderId = createOrder.id;

				/** OrderWarehouseStatus.PackagingFinished / OrderCarrierStatus.CarrierPickedUpOrder */
				await asAdmin.call('order', 'updateWarehouseStatus', orderId, 6);
				await asCarrier.call('carrier-orders', 'selectedForDelivery', carrier.id, [orderId]);
				await asCarrier.call('order', 'updateCarrierStatus', orderId, 2);

				for (const token of [s1Token, adminToken]) {
					const res = await gql(query, { id: warehouseId }, token);

					expect(res.errors).toBeUndefined();
					expect(res.data.getOrdersInDelivery).toEqual([
						{ id: orderId, _id: orderId, user: { id: A.id } },
					]);
				}

				const foreign = await gql(query, { id: warehouseId }, s2Token);
				expect(foreign.errors?.[0]?.message).toMatch(NO_STORE);
			} finally {
				asCarrier.close();
			}
		});

		it('keeps the customer counts of every store for the admin app', async () => {
			for (const query of [
				`{ getCountExistingCustomers { total } }`,
				`{ getCountExistingCustomersToday { total } }`,
			]) {
				for (const token of [s1Token, s2Token, A.token, ANONYMOUS]) {
					expect([query, (await gql(query, {}, token)).errors?.[0]?.message]).toEqual([
						query,
						expect.stringMatching(REFUSED),
					]);
				}

				const res = await gql(query, {}, adminToken);
				expect(res.errors).toBeUndefined();
				expect(Object.values(res.data)[0]).toEqual({ total: expect.any(Number) });
			}
		});

		it('keeps customer logins and a socket or request without a login out', async () => {
			for (const client of [asA, shop]) {
				expect(await socketAnswer(client, 'getPromise', warehouseId)).toMatch(REFUSED);
			}

			for (const token of [A.token, ANONYMOUS]) {
				expect((await gql(listQuery, { id: warehouseId }, token)).errors?.[0]?.message).toMatch(
					REFUSED,
				);
			}
		});

		/**
		 * The other store reads that take a store id list the store's orders
		 * (with their customer), customers or carriers, or count them: the same
		 * rule (the merchant app's customers page is getOrderedUsersInfo).
		 */
		const storeQueries: Record<string, string> = {
			getOrderedUsersInfo: `query C($id: String!) { getOrderedUsersInfo(storeId: $id) { user { id } } }`,
			getStoreOrders: `query C($id: String!) { getStoreOrders(storeId: $id) { id user { id } } }`,
			getStoreOrdersTableData: `query C($id: String!) { getStoreOrdersTableData(storeId: $id, pagingOptions: { skip: 0, limit: 10 }) { orders { id user { id } } page } }`,
			getOrdersInDelivery: `query C($id: String!) { getOrdersInDelivery(storeId: $id) { id } }`,
			getCountOfStoreOrders: `query C($id: String!) { getCountOfStoreOrders(storeId: $id, status: "all") }`,
			getCompletedOrdersInfo: `query C($id: String!) { getCompletedOrdersInfo(storeId: $id) { totalOrders } }`,
			getNextOrderNumber: `query C($id: String!) { getNextOrderNumber(storeId: $id) }`,
			getStoreCarriers: `query C($id: String!) { getStoreCarriers(storeId: $id) { id } }`,
			orders: `query C($id: String!) { orders(findInput: { warehouse: $id, warehouseStatus: 0, carrierStatus: 0 }) { id user { id } } }`,
		};

		const storeSocketOps = [
			'order.getOrderedUsersInfo',
			'order.getOrdersInDelivery',
			'order.getStoreOrdersChartTotalOrders',
			'warehouse-orders.get',
			'warehouse-carriers.get',
		];

		it("refuses S2's login on S1's orders, customers and carriers by the other store reads, as for a missing store", async () => {
			for (const [name, query] of Object.entries(storeQueries)) {
				for (const id of [warehouseId, missingStore]) {
					const res = await gql(query, { id }, s2Token);
					expect([name, res.errors?.[0]?.message]).toEqual([
						name,
						expect.stringMatching(NO_STORE),
					]);
					expect(JSON.stringify(res.data ?? {})).not.toContain(A.id);
				}
			}

			// every order of the tenant, without a store filter
			const all = await gql(`{ orders { id user { id } } }`, {}, s2Token);
			expect(all.errors?.[0]?.message).toMatch(NO_STORE);
			expect(JSON.stringify(all.data ?? {})).not.toContain(A.id);

			for (const name of storeSocketOps) {
				for (const id of [warehouseId, missingStore]) {
					expect([name, await storeSocketAnswer(asS2, name, id)]).toEqual([
						name,
						expect.stringMatching(NO_STORE),
					]);
				}
			}
		});

		it("lets S1's login and an admin read S1 by the other store reads, with S1's customer", async () => {
			for (const [name, query] of Object.entries(storeQueries)) {
				for (const token of [s1Token, adminToken]) {
					expect([name, await gqlAnswer(query, warehouseId, token)]).toEqual([
						name,
						'answered',
					]);
				}
			}

			for (const name of storeSocketOps) {
				for (const client of [asS1, asAdmin]) {
					expect([name, await storeSocketAnswer(client, name, warehouseId)]).toEqual([
						name,
						'answered',
					]);
				}
			}

			// A ordered at S1: S1's customers page lists A, and S1's orders carry A
			const info = await gqlData(storeQueries.getOrderedUsersInfo, { id: warehouseId }, s1Token);
			expect(info.getOrderedUsersInfo.map((i) => i.user.id)).toContain(A.id);
			const orders = await gqlData(storeQueries.getStoreOrders, { id: warehouseId }, s1Token);
			expect(orders.getStoreOrders.map((o) => o.user.id)).toContain(A.id);
		});
	});

	describe('GraphQL', () => {
		const readUser = `query U($id: String!) { user(id: $id) { id email } }`;
		const readOrders = `query O($id: String!) { getOrders(userId: $id) { id } }`;
		const updateUser = `mutation U($id: String!) {
			updateUser(id: $id, updateObject: { apartment: "66", geoLocation: { loc: { type: "Point", coordinates: [23.3219, 42.6977] } } }) { id apartment }
		}`;
		const updateEmail = `mutation E($id: String!, $email: String!) {
			updateUserEmail(userId: $id, email: $email) { id email }
		}`;
		const getOrder = `query G($id: String!) { getOrder(id: $id) { id user { id } } }`;
		const createOrder = `mutation C($input: OrderCreateInput!) { createOrder(createInput: $input) { id user { id } } }`;

		const orderInput = (userId: string) => ({
			input: { userId, warehouseId, products: [{ productId, count: 1 }] },
		});

		it("refuses B's token and a request without a login on A's customer data", async () => {
			for (const token of [B.token, ANONYMOUS]) {
				for (const [query, variables] of [
					[readUser, { id: A.id }],
					[readOrders, { id: A.id }],
					[updateUser, { id: A.id }],
					[updateEmail, { id: A.id, email: `evil_${unique()}@example.com` }],
					[getOrder, { id: orderOfA }],
					[createOrder, orderInput(A.id)],
				] as [string, Record<string, unknown>][]) {
					const res = await gql(query, variables, token);

					expect([query, res.errors?.[0]?.message]).toEqual([
						query,
						expect.stringMatching(REFUSED),
					]);
					expect(JSON.stringify(res.data ?? {})).not.toContain(A.id);
				}
			}

			const stored = await record(A.id);
			expect(stored.email).not.toMatch(/^evil_/);
			expect(stored.apartment).not.toBe('66');
		});

		it("lets A's token read A's data, change it and order for A, never as B", async () => {
			const user = await gqlData(readUser, { id: A.id }, A.token);
			expect(user.user.id).toBe(A.id);

			const orders = await gqlData(readOrders, { id: A.id }, A.token);
			expect(orders.getOrders.map((o) => o.id)).toContain(orderOfA);

			const order = await gqlData(getOrder, { id: orderOfA }, A.token);
			expect(order.getOrder.user.id).toBe(A.id);

			const updated = await gqlData(updateUser, { id: A.id }, A.token);
			expect(updated.updateUser.apartment).toBe('66');

			const email = `alice_gql_${unique()}@example.com`;
			const changed = await gqlData(updateEmail, { id: A.id, email }, A.token);
			expect(changed.updateUserEmail.email).toBe(email);

			const created = await gqlData(createOrder, orderInput(A.id), A.token);
			expect(created.createOrder.user.id).toBe(A.id);

			// A's token cannot order for B
			const forB = await gql(createOrder, orderInput(B.id), A.token);
			expect(forB.errors?.[0]?.message).toMatch(/Not allowed/);
			expect(forB.data?.createOrder ?? null).toBeNull();
		});

		it("refuses B's token on A's order by id", async () => {
			const foreign = await gql(getOrder, { id: orderOfA }, B.token);
			expect(foreign.errors?.[0]?.message).toMatch(/Not allowed/);
			expect(foreign.data?.getOrder ?? null).toBeNull();

			// the same answer for an order id that is not there: no existence check
			const missing = await gql(getOrder, { id: '0'.repeat(24) }, B.token);
			expect(missing.errors?.[0]?.message).toBe(foreign.errors?.[0]?.message);
		});

		it("lets an admin read and change both customers' data and order for both", async () => {
			for (const customer of [A, B]) {
				expect((await gqlData(readUser, { id: customer.id }, adminToken)).user.id).toBe(
					customer.id,
				);
				await gqlData(readOrders, { id: customer.id }, adminToken);
				await gqlData(updateUser, { id: customer.id }, adminToken);
				await gqlData(
					updateEmail,
					{ id: customer.id, email: `admin_set_${unique()}@example.com` },
					adminToken,
				);
				const created = await gqlData(createOrder, orderInput(customer.id), adminToken);
				expect(created.createOrder.user.id).toBe(customer.id);
				await gqlData(getOrder, { id: created.createOrder.id }, adminToken);
			}
		});

		it('keeps registration, login, the existence checks and browsing open without a login', async () => {
			const registered = await gqlData(
				`mutation R($input: UserRegisterInput!) {
					registerUserWithToken(registerInput: $input) { token user { id } }
				}`,
				{ input: { user: { apartment: '3', geoLocation: geoLocation() } } },
				ANONYMOUS,
			);
			expect(registered.registerUserWithToken.token.split('.')).toHaveLength(3);

			// an admin changed B's email in the tests above
			const emailOfB = await currentEmail(B);

			const open = await gqlData(
				`query Q($email: String!) {
					isUserEmailExists(email: $email)
					getAllActiveStores(fullProducts: false) { id }
					products { id }
				}`,
				{ email: emailOfB },
				ANONYMOUS,
			);
			expect(open.isUserEmailExists).toBe(true);
			expect(open.getAllActiveStores.length).toBeGreaterThan(0);

			const login = await gqlData(
				`mutation L($email: String!) {
					userLogin(email: $email, password: "customer-password") { token user { id } }
				}`,
				{ email: emailOfB },
				ANONYMOUS,
			);
			expect(login.userLogin.user.id).toBe(B.id);
		});
	});
});
