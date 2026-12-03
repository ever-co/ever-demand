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
 * Orders are for their customer, their store, their assigned carrier (reads
 * and carrier actions only) and admins (T-3089, phase C of T-3080).
 *
 * Customer A has an order at store S1, carried by carrier C1. Customer B (who
 * has an order at store S2), store S2, carrier C2 (not assigned) and a socket
 * or request without a login must not read, cancel, complete, pay, confirm,
 * change or comment on A's order, and must not order for A or at S1. A, S1, C1
 * (carrier actions only) and an admin can. The answer for an order that is not
 * there is the answer for the order of somebody else. Each denial case fails
 * on a server where those operations are public.
 *
 * Socket.io: order.get, cancel, confirm, payWithStripe, refundWithStripe,
 * removeProducts, addProductComment, warehouse-orders.create,
 * createByProductType, addMore, userComplete, cancel. GraphQL: getOrder,
 * createOrder, payOrderWithStripe and users (store login).
 */
describe('orders: the customer, the store, the assigned carrier or an admin only', () => {
	/** OrderWarehouseStatus.PackagingFinished / OrderCarrierStatus.CarrierPickedUpOrder */
	const PACKAGING_FINISHED = 6;
	const CARRIER_PICKED_UP_ORDER = 2;

	type Customer = { id: string; token: string };
	type Login = { id: string; token: string; username: string };

	let shop: PyroClient;
	let staff: PyroClient;
	let adminToken: string;
	let A: Customer;
	let B: Customer;
	let S1: Login;
	let S2: Login;
	let C1: Login;
	let C2: Login;
	let asA: PyroClient;
	let asB: PyroClient;
	let asS1: PyroClient;
	let asS2: PyroClient;
	let asC1: PyroClient;
	let asC2: PyroClient;
	let productS1: string;
	let productS2: string;
	const clients: PyroClient[] = [];

	/** What the server refused for, and not the operation itself failing for another reason. */
	const REFUSED = /Not allowed|Log in to use/;

	/**
	 * 'refused' when the access check stopped the call, 'done' when it
	 * succeeded, else `failed: <message>`: another error is never taken for a
	 * pass, a test that expects the call to get past the access check names
	 * the error the work after it ends with.
	 */
	async function outcome(call: Promise<unknown>): Promise<string> {
		try {
			await call;
			return 'done';
		} catch (err: any) {
			const message = String(err?.message);
			return REFUSED.test(message) ? 'refused' : `failed: ${message}`;
		}
	}

	/** the work after the access check: an order paid already is not charged again */
	const ALREADY_PAID = 'failed: Order is already paid';
	/** the work after the access check: no card was charged for the cancelled order */
	const NO_CHARGE_TO_REFUND = /^failed: There is no order with stripeChargeId field/;

	/** The error message of a call, or null when it succeeded. */
	async function errorOf(call: Promise<unknown>): Promise<string | null> {
		try {
			await call;
			return null;
		} catch (err: any) {
			return String(err?.message);
		}
	}

	/** First value of an observable listener, or the error that stopped it. */
	async function firstOf(
		client: PyroClient,
		router: string,
		method: string,
		...args: unknown[]
	): Promise<{ value?: any; error?: string }> {
		const subscription = await client.observe(router, method, ...args);

		try {
			for (let waited = 0; waited < 5000; waited += 50) {
				if (subscription.errors.length > 0) {
					expect(subscription.values).toEqual([]);
					return { error: String(subscription.errors[0].message) };
				}

				if (subscription.values.length > 0) {
					return { value: subscription.values[0] };
				}

				await new Promise((resolve) => setTimeout(resolve, 50));
			}

			throw new Error(`${router}.${method} gave neither a value nor an error`);
		} finally {
			subscription.unsubscribe();
		}
	}

	const read = (client: PyroClient, orderId: string) =>
		firstOf(client, 'order', 'get', orderId);

	/** The order as the admin sees it. */
	async function stored(orderId: string): Promise<any> {
		const { value, error } = await read(staff, orderId);
		expect(error).toBeUndefined();
		return value;
	}

	const customerClient = (customer: Customer) => {
		const client = new PyroClient({ token: customer.token });
		clients.push(client);
		return client;
	};

	/** The sign-up of the shops: registers and gets the customer's login token. */
	async function register(name: string): Promise<Customer> {
		const { user, token } = await shop.call<{ user: { _id: string }; token: string }>(
			'user-auth',
			'registerWithToken',
			{
				user: {
					email: `${name}_${unique()}@example.com`,
					firstName: name,
					lastName: 'Customer',
					apartment: '1',
					geoLocation: geoLocation(),
				},
				password: 'customer-password',
			},
		);

		return { id: user._id, token };
	}

	async function storeLogin(
		overrides: Record<string, unknown> = {},
	): Promise<Login & { productId: string }> {
		const store = await createWarehouse(undefined, overrides);
		const product = await createProduct();
		await addProductToWarehouse(store.id, product.id, 100, 1200);
		const { warehouseLogin } = await gqlData(
			`mutation L($u: String!) { warehouseLogin(username: $u, password: "store-password") { token } }`,
			{ u: store.username },
			ANONYMOUS,
		);

		return {
			id: store.id,
			username: store.username,
			token: warehouseLogin.token,
			productId: product.id,
		};
	}

	async function carrierLogin(): Promise<Login> {
		const carrier = await createCarrier();
		const { carrierLogin: login } = await gqlData(
			`mutation L($u: String!) { carrierLogin(username: $u, password: "carrier-password") { token } }`,
			{ u: carrier.username },
			ANONYMOUS,
		);

		return { id: carrier.id, username: carrier.username, token: login.token };
	}

	/** An order of customer A at store S1, made by A's shop. */
	async function orderOfA(): Promise<string> {
		const order = await asA.call('warehouse-orders', 'create', {
			warehouseId: S1.id,
			userId: A.id,
			products: [
				{ productId: productS1, count: 1 },
				{ productId: productS1, count: 1 },
			],
		});

		return order._id;
	}

	/** An order of A the store packed and carrier C1 took (a delivery order). */
	async function carriedOrderOfA(): Promise<string> {
		const orderId = await orderOfA();

		await staff.call('order', 'updateWarehouseStatus', orderId, PACKAGING_FINISHED);
		await staff.call('carrier-orders', 'selectedForDelivery', C1.id, [orderId]);

		return orderId;
	}

	beforeAll(async () => {
		adminToken = await defaultAdminToken();
		shop = new PyroClient();
		staff = new PyroClient({ token: adminToken });
		clients.push(shop, staff);

		A = await register('alice');
		B = await register('bob');
		asA = customerClient(A);
		asB = customerClient(B);

		const s1 = await storeLogin();
		const s2 = await storeLogin();
		S1 = s1;
		S2 = s2;
		productS1 = s1.productId;
		productS2 = s2.productId;
		C1 = await carrierLogin();
		C2 = await carrierLogin();

		for (const [login, set] of [
			[S1, (c: PyroClient) => (asS1 = c)],
			[S2, (c: PyroClient) => (asS2 = c)],
			[C1, (c: PyroClient) => (asC1 = c)],
			[C2, (c: PyroClient) => (asC2 = c)],
		] as [Login, (c: PyroClient) => void][]) {
			const client = new PyroClient({ token: login.token });
			clients.push(client);
			set(client);
		}

		// B is a customer of store S2 (not a new customer a store may still order for)
		await asB.call('warehouse-orders', 'create', {
			warehouseId: S2.id,
			userId: B.id,
			products: [{ productId: productS2, count: 1 }],
		});
	});

	afterAll(() => {
		for (const client of clients) {
			client.close();
		}
	});

	describe('socket.io: reads', () => {
		it("refuses a socket without a login, B, S2 and the unassigned carrier on A's order", async () => {
			const orderId = await carriedOrderOfA();

			for (const [who, client] of [
				['anonymous', shop],
				['B', asB],
				['S2', asS2],
				['C2', asC2],
			] as [string, PyroClient][]) {
				const { value, error } = await read(client, orderId);

				expect([who, value]).toEqual([who, undefined]);
				expect([who, error]).toEqual([who, expect.stringMatching(REFUSED)]);
			}
		});

		it("lets A, S1, the assigned carrier and an admin read A's order", async () => {
			const orderId = await carriedOrderOfA();

			for (const [who, client] of [
				['A', asA],
				['S1', asS1],
				['C1', asC1],
				['admin', staff],
			] as [string, PyroClient][]) {
				const { value, error } = await read(client, orderId);

				expect([who, error]).toEqual([who, undefined]);
				expect([who, value._id]).toEqual([who, orderId]);
			}
		});

		it('lets a carrier open an order offered for work (no carrier yet), as the carrier app does before it takes it', async () => {
			// offered: a delivery order its store packed (GeoLocationsOrdersService)
			const orderId = await orderOfA();
			await staff.call('order', 'updateWarehouseStatus', orderId, PACKAGING_FINISHED);

			for (const [who, client] of [
				['C1', asC1],
				['C2', asC2],
			] as [string, PyroClient][]) {
				const { value, error } = await read(client, orderId);

				expect([who, error]).toEqual([who, undefined]);
				expect([who, value._id]).toEqual([who, orderId]);
			}

			// customer B and store S2 still get nothing of it
			expect((await read(asB, orderId)).error).toMatch(REFUSED);
			expect((await read(asS2, orderId)).error).toMatch(REFUSED);
		});

		it('gives a carrier no order the work lists do not offer: not packed yet, or a takeaway order', async () => {
			const unpacked = await orderOfA();
			const takeaway = (
				await asA.call('warehouse-orders', 'create', {
					warehouseId: S1.id,
					userId: A.id,
					orderType: 1,
					products: [{ productId: productS1, count: 1 }],
				})
			)._id;
			await staff.call('order', 'updateWarehouseStatus', takeaway, PACKAGING_FINISHED);

			for (const orderId of [unpacked, takeaway]) {
				expect((await read(asC2, orderId)).error).toMatch(REFUSED);
				// its customer and store still read it
				expect((await read(asA, orderId)).error).toBeUndefined();
				expect((await read(asS1, orderId)).error).toBeUndefined();
			}
		});

		it('lets a competing carrier open an order another carrier selected where carriers compete, and take it', async () => {
			const store = await storeLogin({ carrierCompetition: true });
			const orderId = (
				await asA.call('warehouse-orders', 'create', {
					warehouseId: store.id,
					userId: A.id,
					products: [{ productId: store.productId, count: 1 }],
				})
			)._id;
			await staff.call('order', 'updateWarehouseStatus', orderId, PACKAGING_FINISHED);
			await asC1.call('carrier-orders', 'selectedForDelivery', C1.id, [orderId]);

			// still offered to C2 (the carrier app opens it, then "got product")
			const { value, error } = await read(asC2, orderId);
			expect(error).toBeUndefined();
			expect(value._id).toBe(orderId);

			await asC2.call('carrier-orders', 'selectedForDelivery', C2.id, [orderId], true);

			// C2 picked it up: C1 reads it no more
			expect((await read(asC1, orderId)).error).toMatch(REFUSED);
			expect((await read(asC2, orderId)).value._id).toBe(orderId);
		});

		it('ends the stream of a carrier when another carrier takes the order, with no later version', async () => {
			const orderId = await orderOfA();
			await staff.call('order', 'updateWarehouseStatus', orderId, PACKAGING_FINISHED);

			// C2 follows the offered order, then C1 takes it
			const stream = await asC2.observe('order', 'get', orderId);
			try {
				await stream.next((o) => o?._id === orderId);
				const seen = stream.values.length;

				await staff.call('carrier-orders', 'selectedForDelivery', C1.id, [orderId]);
				await new Promise((resolve) => setTimeout(resolve, 1000));

				// nothing of the order carried by C1 reached C2
				expect(stream.values.filter((o) => o?.carrier != null)).toEqual([]);
				expect(stream.values.length).toBeGreaterThanOrEqual(seen);
			} finally {
				stream.unsubscribe();
			}
		});

		it('answers an order that is not there like the order of somebody else', async () => {
			// carried by C1: an order offered for work is readable to carrier C2
			const orderId = await carriedOrderOfA();
			const missing = '0'.repeat(24);

			for (const client of [asB, asS2, asC2]) {
				const foreign = await read(client, orderId);
				const none = await read(client, missing);

				expect(foreign.error).toMatch(REFUSED);
				expect(none.error).toBe(foreign.error);
			}
		});
	});

	describe('socket.io: changes', () => {
		/** every socket call that changes an order, for the order `orderId` (line `lineId`) */
		const changes = (orderId: string, lineId: string) => ({
			'order.cancel': (c: PyroClient) => c.call('order', 'cancel', orderId),
			'warehouse-orders.cancel': (c: PyroClient) =>
				c.call('warehouse-orders', 'cancel', orderId),
			'warehouse-orders.userComplete': (c: PyroClient) =>
				c.call('warehouse-orders', 'userComplete', orderId),
			'warehouse-orders.addMore': (c: PyroClient) =>
				c.call('warehouse-orders', 'addMore', S1.id, A.id, orderId, [
					{ productId: productS1, count: 1 },
				]),
			'order.payWithStripe': (c: PyroClient) =>
				c.call('order', 'payWithStripe', orderId, 'card_x'),
			'order.confirm': (c: PyroClient) => c.call('order', 'confirm', orderId),
			'order.refundWithStripe': (c: PyroClient) =>
				c.call('order', 'refundWithStripe', orderId),
			'order.removeProducts': (c: PyroClient) =>
				c.call('order', 'removeProducts', orderId, [productS1]),
			'order.addProductComment': (c: PyroClient) =>
				c.call('order', 'addProductComment', orderId, lineId, 'extra cheese'),
		});

		it("refuses a socket without a login, B, S2 and the carriers on every operation on A's order, which stays as it was", async () => {
			const orderId = await carriedOrderOfA();
			const before = await stored(orderId);
			const lineId = before.products[0]._id;

			for (const [who, client] of [
				['anonymous', shop],
				['B', asB],
				['S2', asS2],
				['C2', asC2],
				// the assigned carrier reads the order and moves its status, nothing else
				['C1', asC1],
			] as [string, PyroClient][]) {
				for (const [name, run] of Object.entries(changes(orderId, lineId))) {
					expect([who, name, await outcome(run(client))]).toEqual([
						who,
						name,
						'refused',
					]);
				}
			}

			const after = await stored(orderId);
			expect(after.isCancelled).toBe(false);
			expect(after.isConfirmed).toBe(false);
			expect(after.isPaid).toBe(false);
			expect(after.waitForCompletion).toBe(before.waitForCompletion);
			expect(after.products).toEqual(before.products);
			expect(after.products[0].comment ?? null).toBeNull();
		});

		it("gives B the answer of an order that is not there on A's order, for every operation", async () => {
			const orderId = await orderOfA();
			const missing = '0'.repeat(24);
			const lineId = (await stored(orderId)).products[0]._id;

			for (const name of Object.keys(changes(orderId, lineId))) {
				const foreign = await errorOf(changes(orderId, lineId)[name](asB));
				const none = await errorOf(changes(missing, lineId)[name](asB));

				expect([name, foreign]).toEqual([name, expect.stringMatching(REFUSED)]);
				expect([name, none]).toEqual([name, foreign]);
			}
		});

		it('lets A confirm, comment on, add to, complete and cancel its order', async () => {
			const orderId = await orderOfA();
			const lineId = (await stored(orderId)).products[0]._id;

			expect((await asA.call('order', 'confirm', orderId)).isConfirmed).toBe(true);

			const commented = await asA.call('order', 'addProductComment', orderId, lineId, 'no onions');
			expect(commented.products.find((p) => p._id === lineId).comment).toBe('no onions');

			const more = await asA.call('warehouse-orders', 'addMore', S1.id, A.id, orderId, [
				{ productId: productS1, count: 1 },
			]);
			expect(more.products.length).toBe(3);

			await asA.call('warehouse-orders', 'userComplete', orderId);

			// paying and refunding pass the access check, and end with the answer of
			// the work after it (no card is charged: Stripe is not the point here)
			await staff.call('order', 'paid', orderId);
			expect(await outcome(asA.call('order', 'payWithStripe', orderId, 'card_x'))).toBe(ALREADY_PAID);
			expect((await asA.call('warehouse-orders', 'cancel', orderId)).isCancelled).toBe(true);
			expect(await outcome(asA.call('order', 'refundWithStripe', orderId))).toMatch(NO_CHARGE_TO_REFUND);
		});

		it("lets A remove products of its order, and S1 comment on, change and cancel its store's order", async () => {
			const orderId = await orderOfA();
			const first = (await stored(orderId)).products[0];

			const removed = await asA.call('order', 'removeProducts', orderId, [first.product._id]);
			expect(removed.products.length).toBeLessThan(2);

			const second = await orderOfA();
			const line = (await stored(second)).products[0];
			const commented = await asS1.call('order', 'addProductComment', second, line._id, 'from the store');
			expect(commented.products.find((p) => p._id === line._id).comment).toBe('from the store');

			expect((await asS1.call('order', 'cancel', second)).isCancelled).toBe(true);
			expect(await outcome(asS1.call('order', 'refundWithStripe', second))).toMatch(NO_CHARGE_TO_REFUND);
		});

		it('lets an admin act on every order of the tenant', async () => {
			const orderId = await orderOfA();
			const lineId = (await stored(orderId)).products[0]._id;

			expect((await staff.call('order', 'confirm', orderId)).isConfirmed).toBe(true);
			await staff.call('order', 'addProductComment', orderId, lineId, 'by the admin');
			expect((await staff.call('warehouse-orders', 'cancel', orderId)).isCancelled).toBe(true);
		});

		it('lets the assigned carrier move the status of its order (a carrier action), and no other carrier', async () => {
			const orderId = await carriedOrderOfA();

			expect(await outcome(asC2.call('order', 'updateCarrierStatus', orderId, CARRIER_PICKED_UP_ORDER))).toBe(
				'refused',
			);
			expect((await stored(orderId)).carrierStatus).toBe(1);

			const picked = await asC1.call('order', 'updateCarrierStatus', orderId, CARRIER_PICKED_UP_ORDER);
			expect(picked.carrierStatus).toBe(CARRIER_PICKED_UP_ORDER);
		});
	});

	describe('socket.io: ordering', () => {
		const create = (userId: string, warehouseId: string, productId: string) => ({
			create: (c: PyroClient) =>
				c.call('warehouse-orders', 'create', {
					userId,
					warehouseId,
					products: [{ productId, count: 1 }],
				}),
			createByProductType: (c: PyroClient) =>
				c.call('warehouse-orders', 'createByProductType', userId, warehouseId, productId),
		});

		it('refuses an anonymous socket, B, a carrier and another store on an order for A at S1, and nothing is ordered', async () => {
			const before = (await firstOf(staff, 'user-orders', 'get', A.id)).value.length;

			for (const [who, client] of [
				['anonymous', shop],
				['B', asB],
				['C1', asC1],
				// A has an order at S1 only: S2 has no business ordering for A at S1 or S2
				['S2', asS2],
			] as [string, PyroClient][]) {
				for (const [name, run] of Object.entries(create(A.id, S1.id, productS1))) {
					expect([who, name, await outcome(run(client))]).toEqual([who, name, 'refused']);
				}
			}

			// S2 at its own store, for A, who is not its customer and no new customer
			for (const [name, run] of Object.entries(create(A.id, S2.id, productS2))) {
				expect([name, await outcome(run(asS2))]).toEqual([name, 'refused']);
			}

			// S1 for B, who is a customer of S2 and has orders
			for (const [name, run] of Object.entries(create(B.id, S1.id, productS1))) {
				expect([name, await outcome(run(asS1))]).toEqual([name, 'refused']);
			}

			expect((await firstOf(staff, 'user-orders', 'get', A.id)).value.length).toBe(before);
		});

		it('lets A order for itself, S1 for its customer A and for a new walk-in customer, and an admin for anyone', async () => {
			for (const [name, run] of Object.entries(create(A.id, S1.id, productS1))) {
				const order = await run(asA);
				expect([name, order.user._id]).toEqual([name, A.id]);
			}

			for (const [name, run] of Object.entries(create(A.id, S1.id, productS1))) {
				const order = await run(asS1);
				expect([name, order.user._id, order.warehouse]).toEqual([name, A.id, S1.id]);
			}

			// the merchant app registers a walk-in customer and orders for them
			const walkIn = await register('walkin');
			for (const [name, run] of Object.entries(create(walkIn.id, S1.id, productS1))) {
				expect([name, (await run(asS1)).user._id]).toEqual([name, walkIn.id]);
			}

			// an admin orders for a customer at a store that is not theirs (a
			// fresh customer: A and B must keep their stores for the other tests)
			const other = await register('dave');
			for (const [name, run] of Object.entries(create(other.id, S2.id, productS2))) {
				expect([name, (await run(staff)).user._id]).toEqual([name, other.id]);
			}
		});
	});

	describe('GraphQL', () => {
		const getOrder = `query G($id: String!) { getOrder(id: $id) { id user { id } } }`;
		const createOrder = `mutation C($input: OrderCreateInput!) { createOrder(createInput: $input) { id user { id } } }`;
		const pay = `mutation P($id: String!) { payOrderWithStripe(orderId: $id, cardId: "card_x") { id } }`;
		const users = `{ users { id } }`;

		const orderInput = (userId: string, warehouseId: string, productId: string) => ({
			input: { userId, warehouseId, products: [{ productId, count: 1 }] },
		});

		it("refuses a request without a login, B, S2 and the unassigned carrier on A's order, with the answer of an order that is not there", async () => {
			const orderId = await carriedOrderOfA();
			const missing = '0'.repeat(24);

			for (const token of [ANONYMOUS, B.token, S2.token, C2.token]) {
				const foreign = await gql(getOrder, { id: orderId }, token);
				expect(foreign.errors?.[0]?.message).toMatch(REFUSED);
				expect(foreign.data?.getOrder ?? null).toBeNull();
				expect(JSON.stringify(foreign.data ?? {})).not.toContain(A.id);

				const none = await gql(getOrder, { id: missing }, token);
				expect(none.errors?.[0]?.message).toBe(foreign.errors?.[0]?.message);
			}
		});

		it("lets A, S1, the assigned carrier and an admin read A's order", async () => {
			const orderId = await carriedOrderOfA();

			for (const token of [A.token, S1.token, C1.token, adminToken]) {
				const order = await gqlData(getOrder, { id: orderId }, token);
				expect(order.getOrder.id).toBe(orderId);
				expect(order.getOrder.user.id).toBe(A.id);
			}
		});

		it('refuses createOrder without a login, by B or a carrier for A, and by S2 at S1 or for a customer of another store', async () => {
			for (const [who, token, input] of [
				['anonymous', ANONYMOUS, orderInput(A.id, S1.id, productS1)],
				['B', B.token, orderInput(A.id, S1.id, productS1)],
				['C1', C1.token, orderInput(A.id, S1.id, productS1)],
				['S2 at S1', S2.token, orderInput(A.id, S1.id, productS1)],
				['S2 for A', S2.token, orderInput(A.id, S2.id, productS2)],
				['S1 for B', S1.token, orderInput(B.id, S1.id, productS1)],
			] as [string, string | null, Record<string, unknown>][]) {
				const res = await gql(createOrder, input, token);

				expect([who, res.errors?.[0]?.message]).toEqual([who, expect.stringMatching(REFUSED)]);
				expect([who, res.data?.createOrder ?? null]).toEqual([who, null]);
			}
		});

		it('lets A order for itself, S1 for its customer and for a walk-in customer, and an admin for anyone', async () => {
			const walkIn = await register('walkin');
			// a fresh customer: B must stay out of S1 for the other tests
			const other = await register('dave');

			for (const [token, input, userId] of [
				[A.token, orderInput(A.id, S1.id, productS1), A.id],
				[S1.token, orderInput(A.id, S1.id, productS1), A.id],
				[S1.token, orderInput(walkIn.id, S1.id, productS1), walkIn.id],
				[adminToken, orderInput(other.id, S1.id, productS1), other.id],
			] as [string, Record<string, unknown>, string][]) {
				const created = await gqlData(createOrder, input, token);
				expect(created.createOrder.user.id).toBe(userId);
			}
		});

		it("refuses paying A's order without a login, as B, S2 or a carrier, and lets A and an admin through to the payment", async () => {
			const orderId = await orderOfA();
			// paid already: a call that passes the access check ends with this
			// answer, and no card is charged (Stripe is not the point here)
			await staff.call('order', 'paid', orderId);

			for (const token of [ANONYMOUS, B.token, S1.token, S2.token, C1.token]) {
				const res = await gql(pay, { id: orderId }, token);
				expect(res.errors?.[0]?.message).toMatch(REFUSED);
			}

			for (const token of [A.token, adminToken]) {
				const res = await gql(pay, { id: orderId }, token);
				expect(res.errors?.[0]?.message).toBe('Order is already paid');
			}
		});

		it("lists a store's own customers only (users), and every customer for an admin", async () => {
			const own = await gqlData(users, {}, S1.token);
			const ids = own.users.map((u) => u.id);
			expect(ids).toContain(A.id);
			expect(ids).not.toContain(B.id);

			const other = (await gqlData(users, {}, S2.token)).users.map((u) => u.id);
			expect(other).toContain(B.id);
			expect(other).not.toContain(A.id);

			const all = (await gqlData(users, {}, adminToken)).users.map((u) => u.id);
			expect(all).toEqual(expect.arrayContaining([A.id, B.id]));

			// no login, and a carrier login, get no customers
			for (const token of [ANONYMOUS, C1.token, A.token]) {
				const res = await gql(users, {}, token);
				expect(res.errors?.[0]?.message).toMatch(REFUSED);
			}
		});
	});
});
