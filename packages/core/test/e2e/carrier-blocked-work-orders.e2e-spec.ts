import {
	addProductToWarehouse,
	ANONYMOUS,
	createCarrier,
	createProduct,
	createWarehouse,
	defaultAdminToken,
	geoLocation,
	gqlData,
	PyroClient,
	unique,
} from './helpers';

/**
 * An admin blocks a carrier (status Blocked: banned from work) or sets it
 * inactive (isActive false: fired). By design its login keeps working, so it
 * can finish the orders it has (T-3013). The work queries never read the
 * calling carrier, so that login still listed the packed delivery orders of
 * the stores near any location it named, each with its customer's name,
 * phone and address: GraphQL getOrderForWork, getOrdersForWork and
 * getCountOfOrdersForWork, and the socket.io geo-location-orders get,
 * getOrdersForWork and getCountOfOrdersForWork (T-3026).
 *
 * Now a carrier login of a Blocked or inactive carrier gets no order and a
 * count of 0. Admins (the admin carrier-orders page) and active carriers,
 * Online or Offline, still get the orders.
 *
 * The calls go through GraphQL and the socket.io routers the apps use, with
 * the carrier's login or the admin's.
 */
describe('a blocked or inactive carrier login sees no orders offered for work', () => {
	/** CarrierStatus.Online / Offline / Blocked */
	const ONLINE = 0;
	const OFFLINE = 1;
	const BLOCKED = 2;
	/** OrderWarehouseStatus.PackagingFinished */
	const PACKAGING_FINISHED = 6;
	/** DeliveryType.Delivery */
	const DELIVERY = 0;

	let shop: PyroClient;
	let admin: PyroClient;
	let adminToken: string;
	let customerId: string;
	let productId: string;
	let storeId: string;
	/**
	 * The customer's first name, unique to this suite: the work queries
	 * search by it, so they see only this suite's orders.
	 */
	let firstName: string;
	/** the customer's packed delivery order, offered to carriers */
	let orderId: string;

	/** A carrier login of `username` (the carrier app). */
	async function login(username: string): Promise<string> {
		const { carrierLogin } = await gqlData<{
			carrierLogin: { token: string } | null;
		}>(
			`mutation Login($username: String!) {
				carrierLogin(username: $username, password: "carrier-password") { token }
			}`,
			{ username },
			ANONYMOUS,
		);

		if (!carrierLogin?.token) {
			throw new Error(`carrier ${username} could not log in`);
		}

		return carrierLogin.token;
	}

	/** A new carrier and its login token. */
	async function carrierWithLogin() {
		const carrier = await createCarrier();

		return {
			carrierId: carrier.id,
			username: carrier.username,
			token: await login(carrier.username),
		};
	}

	/** A customer's new delivery order of the store: not packed, not offered. */
	async function newOrder(): Promise<string> {
		const order = await shop.call<{ _id: string }>(
			'warehouse-orders',
			'create',
			{
				warehouseId: storeId,
				userId: customerId,
				products: [{ productId, count: 1 }],
				orderType: DELIVERY,
			},
		);

		return order._id;
	}

	/** A customer's packed delivery order of the store, without a carrier. */
	async function packedOrder(): Promise<string> {
		const id = await newOrder();

		await admin.call(
			'order',
			'updateWarehouseStatus',
			id,
			PACKAGING_FINISHED,
		);

		return id;
	}

	const orderIdOf = (order: { _id?: string; id?: string }) =>
		String(order._id ?? order.id);

	/** What a list of orders the socket `get` stream emitted shows. */
	const streamed = (orders: { _id?: string; id?: string }[]) =>
		orders.length === 0
			? 'no order'
			: orders.some((order) => orderIdOf(order) === orderId)
				? 'the packed order'
				: 'other orders only';

	/** The customer's orders only, as the admin carrier-orders page searches. */
	const searchObj = () => ({
		byRegex: [{ key: 'user.firstName', value: firstName }],
	});

	/**
	 * What every work query gives the login of `token` (undefined: the
	 * admin's), through GraphQL and socket.io.
	 */
	async function workSeenBy(token?: string) {
		const { getOrderForWork, getOrdersForWork, getCountOfOrdersForWork } =
			await gqlData<{
				getOrderForWork: { id: string } | null;
				getOrdersForWork: { id: string }[];
				getCountOfOrdersForWork: number;
			}>(
				`query Work($geoLocation: GeoLocationFindInput!, $searchObj: SearchOrdersForWork) {
					getOrderForWork(
						geoLocation: $geoLocation
						skippedOrderIds: []
						options: { sort: "desc", limit: 1 }
						searchObj: $searchObj
					) { id user { firstName lastName phone apartment } }
					getOrdersForWork(
						geoLocation: $geoLocation
						skippedOrderIds: []
						options: { sort: "desc", limit: 10 }
						searchObj: $searchObj
					) { id user { firstName lastName phone apartment } }
					getCountOfOrdersForWork(
						geoLocation: $geoLocation
						skippedOrderIds: []
						searchObj: $searchObj
					)
				}`,
				{ geoLocation: geoLocation(), searchObj: searchObj() },
				token,
			);

		const app = new PyroClient({ token: token ?? adminToken });

		try {
			const socketOrders = await app.call<{ _id: string }[]>(
				'geo-location-orders',
				'getOrdersForWork',
				geoLocation(),
				[],
				{ sort: 'desc', limit: 10 },
				searchObj(),
			);
			const socketCount = await app.call<number>(
				'geo-location-orders',
				'getCountOfOrdersForWork',
				geoLocation(),
				[],
				searchObj(),
			);
			const stream = await app.observe<{ _id: string }[]>(
				'geo-location-orders',
				'get',
				geoLocation(),
			);
			const firstList = await stream.next();
			stream.unsubscribe();

			return {
				graphqlOrder: getOrderForWork?.id ?? null,
				graphqlOrders: getOrdersForWork.map(orderIdOf),
				graphqlCount: getCountOfOrdersForWork,
				socketOrders: socketOrders.map(orderIdOf),
				socketCount,
				socketStream: streamed(firstList),
			};
		} finally {
			app.close();
		}
	}

	/** What a login that may see the orders for work gets. */
	const offered = () => ({
		graphqlOrder: orderId,
		graphqlOrders: [orderId],
		graphqlCount: 1,
		socketOrders: [orderId],
		socketCount: 1,
		socketStream: 'the packed order',
	});

	/** What a blocked or inactive carrier's login gets. */
	const nothing = {
		graphqlOrder: null,
		graphqlOrders: [],
		graphqlCount: 0,
		socketOrders: [],
		socketCount: 0,
		socketStream: 'no order',
	};

	/** The carrier's own app sets it Online or Offline. */
	async function setOwnStatus(
		token: string,
		carrierId: string,
		status: number,
	) {
		const app = new PyroClient({ token });

		try {
			await app.call('carrier', 'updateStatus', carrierId, status);
		} finally {
			app.close();
		}
	}

	beforeAll(async () => {
		// order calls need a login (T-3089): the fixtures are made by an admin,
		// which may order for any customer
		adminToken = await defaultAdminToken();
		shop = new PyroClient({ token: adminToken });
		admin = new PyroClient({ token: adminToken });

		const product = await createProduct();
		productId = product.id;

		const store = await createWarehouse();
		await addProductToWarehouse(store.id, productId, 50, 1200);
		storeId = store.id;

		firstName = `Work${unique()}`;
		const customer = await shop.call<{ _id: string }>(
			'user-auth',
			'register',
			{
				user: {
					email: `blocked_work_${unique()}@example.com`,
					firstName,
					lastName: 'Customer',
					phone: '+359888000111',
					apartment: '7',
					geoLocation: geoLocation(),
				},
				password: 'blocked-work-password',
			},
		);
		customerId = customer._id;

		orderId = await packedOrder();
	});

	afterAll(() => {
		shop?.close();
		admin?.close();
	});

	it('offers the packed order to an active carrier, Offline or Online, and to an admin', async () => {
		const A = await carrierWithLogin();

		// new carriers start Offline
		const offline = await workSeenBy(A.token);

		await setOwnStatus(A.token, A.carrierId, ONLINE);

		expect({
			offline,
			online: await workSeenBy(A.token),
			admin: await workSeenBy(),
		}).toEqual({
			offline: offered(),
			online: offered(),
			admin: offered(),
		});
	});

	it("gives a Blocked carrier A's login nothing, with A's old token and a new one, while an admin still sees the order", async () => {
		const A = await carrierWithLogin();
		await setOwnStatus(A.token, A.carrierId, ONLINE);
		expect(await workSeenBy(A.token)).toEqual(offered());

		await admin.call('carrier', 'updateStatus', A.carrierId, BLOCKED);

		// carrierLogin still answers a blocked carrier (by design)
		const newToken = await login(A.username);

		expect({
			oldToken: await workSeenBy(A.token),
			newToken: await workSeenBy(newToken),
			admin: await workSeenBy(),
		}).toEqual({
			oldToken: nothing,
			newToken: nothing,
			admin: offered(),
		});
	});

	it("gives an inactive carrier A's login nothing, though A is still Online", async () => {
		const A = await carrierWithLogin();
		await setOwnStatus(A.token, A.carrierId, ONLINE);
		expect(await workSeenBy(A.token)).toEqual(offered());

		await admin.call('carrier', 'updateActivity', A.carrierId, false);

		expect(await workSeenBy(A.token)).toEqual(nothing);
	});

	it('offers the order to carrier A again only once an admin both unblocked and reactivated A', async () => {
		const A = await carrierWithLogin();

		await admin.call('carrier', 'updateStatus', A.carrierId, BLOCKED);
		await admin.call('carrier', 'updateActivity', A.carrierId, false);
		const blockedAndInactive = await workSeenBy(A.token);

		// unblocked, still inactive
		await admin.call('carrier', 'updateStatus', A.carrierId, OFFLINE);
		const inactive = await workSeenBy(A.token);

		// reactivated too: an active Offline carrier
		await admin.call('carrier', 'updateActivity', A.carrierId, true);

		expect({
			blockedAndInactive,
			inactive,
			active: await workSeenBy(A.token),
		}).toEqual({
			blockedAndInactive: nothing,
			inactive: nothing,
			active: offered(),
		});
	});

	it('a socket get stream carrier A opened while it worked offers no order once an admin blocked A', async () => {
		const A = await carrierWithLogin();
		await setOwnStatus(A.token, A.carrierId, ONLINE);
		const app = new PyroClient({ token: A.token });

		try {
			const stream = await app.observe<{ _id: string }[]>(
				'geo-location-orders',
				'get',
				geoLocation(),
			);

			try {
				expect(streamed(await stream.next())).toBe('the packed order');

				await admin.call(
					'carrier',
					'updateStatus',
					A.carrierId,
					BLOCKED,
				);

				// a customer orders from a store near A: the stream answers again
				await newOrder();

				expect(
					streamed(
						await stream.next((orders) => orders.length === 0),
					),
				).toBe('no order');
				expect(stream.errors).toEqual([]);
			} finally {
				stream.unsubscribe();
			}
		} finally {
			app.close();
		}
	});
});
