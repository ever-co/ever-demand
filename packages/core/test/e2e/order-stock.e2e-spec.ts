import { MongoClient, ObjectId } from 'mongodb';
import {
	addProductToWarehouse,
	createProduct,
	createWarehouse,
	defaultAdminToken,
	geoLocation,
	PyroClient,
	unique,
} from './helpers';
import { DB_NAME, MONGO_URL } from './server';

/**
 * Customers who order the last items of a store at the same moment, through
 * the socket.io routers the shops use. Every order passes the stock check,
 * but the store's guarded stock write lets only one of them take the items.
 * The orders that are refused must not stay saved, and the lines they had
 * already taken must go back into stock.
 *
 * The database is the judge: for every product, the stock that left the
 * store and its sold count both equal what the saved orders hold.
 */
describe('orders racing for the last items keep orders and stock consistent', () => {
	const CUSTOMERS = 6;
	// one socket per customer, as each shop app has its own
	const shops: PyroClient[] = [];
	/** a second device of each customer (same login), for calls at once on one order */
	const secondDevices: PyroClient[] = [];
	const customerIds: string[] = [];
	let mongo: MongoClient;

	/** A new store with a product in plenty and one with only 2 items left. */
	async function storeWithLastItems() {
		const warehouseId = (await createWarehouse()).id;
		const plenty = (await createProduct()).id;
		const last = (await createProduct()).id;

		await addProductToWarehouse(warehouseId, plenty, 100, 500);
		await addProductToWarehouse(warehouseId, last, 2, 900);

		return { warehouseId, plenty, last, initial: { [plenty]: 100, [last]: 2 } };
	}

	/** The saved orders of the store, read from the database. */
	function savedOrders(warehouseId: string) {
		return mongo
			.db(DB_NAME)
			.collection('orders')
			.find({
				// the order keeps the store id as a string
				warehouse: { $in: [warehouseId, new ObjectId(warehouseId)] },
				isDeleted: { $ne: true },
				isCancelled: { $ne: true },
			})
			.toArray();
	}

	/** Stock and sold count of every product of the store, from the database. */
	async function storeCounts(warehouseId: string) {
		const store = await mongo
			.db(DB_NAME)
			.collection('warehouses')
			.findOne({ _id: new ObjectId(warehouseId) });

		const counts: Record<string, { count: number; soldCount: number }> = {};
		for (const p of store!.products) {
			counts[String(p.product)] = { count: p.count, soldCount: p.soldCount };
		}

		return counts;
	}

	/**
	 * For every product: the stock taken from the store and its sold count
	 * equal the count the saved orders hold.
	 */
	async function expectOrdersMatchStock(
		warehouseId: string,
		initial: Record<string, number>
	) {
		const orders = await savedOrders(warehouseId);
		const counts = await storeCounts(warehouseId);

		const held: Record<string, number> = {};
		for (const productId of Object.keys(initial)) {
			held[productId] = 0;
		}
		for (const order of orders) {
			for (const line of order.products) {
				held[String(line.product._id)] += line.count;
			}
		}

		for (const productId of Object.keys(initial)) {
			const { count, soldCount } = counts[productId];

			expect({
				productId,
				takenFromStock: initial[productId] - count,
				soldCount,
			}).toEqual({
				productId,
				takenFromStock: held[productId],
				soldCount: held[productId],
			});
		}

		return orders;
	}

	const refusedOnly = (results: PromiseSettledResult<unknown>[]) => {
		const refused = results.filter(
			(r): r is PromiseRejectedResult => r.status === 'rejected'
		);
		for (const r of refused) {
			expect(r.reason.message).toMatch(/more products than available/);
		}
		return refused;
	};

	beforeAll(async () => {
		mongo = await MongoClient.connect(MONGO_URL);

		for (let i = 0; i < CUSTOMERS; i++) {
			// order calls need the customer's login (T-3089), which the shop
			// gets at registration
			const signup = new PyroClient();
			let registered: { user: { _id: string }; token: string };
			try {
				registered = await signup.call<{
					user: { _id: string };
					token: string;
				}>('user-auth', 'registerWithToken', {
					user: {
						email: `race_${unique()}@example.com`,
						firstName: 'Race',
						lastName: `Customer ${i}`,
						apartment: String(i + 1),
						geoLocation: geoLocation(),
					},
					password: 'race-password',
				});
			} finally {
				signup.close();
			}
			const { user, token } = registered;

			shops.push(new PyroClient({ token }));
			secondDevices.push(new PyroClient({ token }));
			customerIds.push(user._id);
		}
	});

	afterAll(async () => {
		shops.forEach((shop) => shop.close());
		secondDevices.forEach((device) => device.close());
		await mongo?.close();
	});

	it('saves only the order that got the last items (warehouse-orders.create)', async () => {
		const { warehouseId, plenty, last, initial } = await storeWithLastItems();

		// every customer orders 1 x plenty and the last 2 items, all at once
		const results = await Promise.allSettled(
			shops.map((shop, i) =>
				shop.call('warehouse-orders', 'create', {
					warehouseId,
					userId: customerIds[i],
					products: [
						{ productId: plenty, count: 1 },
						{ productId: last, count: 2 },
					],
				})
			)
		);

		expect(refusedOnly(results)).toHaveLength(CUSTOMERS - 1);

		const orders = await expectOrdersMatchStock(warehouseId, initial);
		// no order is left behind without its stock
		expect(orders).toHaveLength(1);
		expect(await storeCounts(warehouseId)).toMatchObject({
			[plenty]: { count: 99, soldCount: 1 },
			[last]: { count: 0, soldCount: 2 },
		});
	});

	it('adds the last items only to the order that got them (warehouse-orders.addMore)', async () => {
		const { warehouseId, plenty, last, initial } = await storeWithLastItems();

		// every customer already has an order of 1 x plenty
		const created: { _id: string }[] = [];
		for (let i = 0; i < CUSTOMERS; i++) {
			created.push(
				await shops[i].call('warehouse-orders', 'create', {
					warehouseId,
					userId: customerIds[i],
					products: [{ productId: plenty, count: 1 }],
				})
			);
		}

		// then all of them add 1 x plenty and the last 2 items at once
		const results = await Promise.allSettled(
			shops.map((shop, i) =>
				shop.call(
					'warehouse-orders',
					'addMore',
					warehouseId,
					customerIds[i],
					created[i]._id,
					[
						{ productId: plenty, count: 1 },
						{ productId: last, count: 2 },
					]
				)
			)
		);

		expect(refusedOnly(results)).toHaveLength(CUSTOMERS - 1);

		const orders = await expectOrdersMatchStock(warehouseId, initial);
		expect(orders).toHaveLength(CUSTOMERS);
		// one order holds 3 lines, the others still hold only their first one
		expect(orders.map((o) => o.products.length).sort()).toEqual([
			1, 1, 1, 1, 1, 3,
		]);
		expect(await storeCounts(warehouseId)).toMatchObject({
			[plenty]: { count: 100 - CUSTOMERS - 1, soldCount: CUSTOMERS + 1 },
			[last]: { count: 0, soldCount: 2 },
		});
	});

	/** A new store with two products in plenty. */
	async function storeWithPlenty() {
		const warehouseId = (await createWarehouse()).id;
		const first = (await createProduct()).id;
		const second = (await createProduct()).id;

		await addProductToWarehouse(warehouseId, first, 100, 500);
		await addProductToWarehouse(warehouseId, second, 50, 900);

		return {
			warehouseId,
			first,
			second,
			initial: { [first]: 100, [second]: 50 },
		};
	}

	it('keeps the lines of two addMore calls on one order at once', async () => {
		const { warehouseId, first, second, initial } = await storeWithPlenty();

		// every customer has an order of 1 x first
		const created: { _id: string }[] = [];
		for (let i = 0; i < CUSTOMERS; i++) {
			created.push(
				await shops[i].call('warehouse-orders', 'create', {
					warehouseId,
					userId: customerIds[i],
					products: [{ productId: first, count: 1 }],
				})
			);
		}

		// each customer adds two lines from two devices at the same moment
		// (the shop socket and a second device of the same customer), for all
		// orders at once
		const addMore = (
			device: PyroClient,
			i: number,
			productId: string,
			count: number
		) =>
			device.call(
				'warehouse-orders',
				'addMore',
				warehouseId,
				customerIds[i],
				created[i]._id,
				[{ productId, count }]
			);

		const results = await Promise.allSettled(
			created.flatMap((_order, i) => [
				addMore(shops[i], i, first, 2),
				addMore(secondDevices[i], i, second, 1),
			])
		);

		expect(results.filter((r) => r.status === 'rejected')).toEqual([]);

		const orders = await expectOrdersMatchStock(warehouseId, initial);
		expect(orders).toHaveLength(CUSTOMERS);
		// no add lost its line to the other one
		for (const order of orders) {
			expect(
				order.products
					.map(
						(line: any) =>
							`${String(line.product._id)} x ${line.count}`
					)
					.sort()
			).toEqual([`${first} x 1`, `${first} x 2`, `${second} x 1`].sort());
		}
		expect(await storeCounts(warehouseId)).toMatchObject({
			[first]: { count: 100 - 3 * CUSTOMERS, soldCount: 3 * CUSTOMERS },
			[second]: { count: 50 - CUSTOMERS, soldCount: CUSTOMERS },
		});
	});

	it('refuses addMore on a cancelled order and takes no stock for it', async () => {
		const { warehouseId, first, second, initial } = await storeWithPlenty();

		const order = await shops[0].call<{ _id: string }>(
			'warehouse-orders',
			'create',
			{
				warehouseId,
				userId: customerIds[0],
				products: [{ productId: first, count: 1 }],
			}
		);
		await shops[0].call('warehouse-orders', 'cancel', order._id);

		await expect(
			shops[0].call(
				'warehouse-orders',
				'addMore',
				warehouseId,
				customerIds[0],
				order._id,
				[
					{ productId: first, count: 2 },
					{ productId: second, count: 1 },
				]
			)
		).rejects.toThrow(/is cancelled/);

		// the cancel put the first line back, and nothing else left the store
		await expectOrdersMatchStock(warehouseId, initial);
		expect(await storeCounts(warehouseId)).toMatchObject({
			[first]: { count: 100, soldCount: 0 },
			[second]: { count: 50, soldCount: 0 },
		});

		const saved = await mongo
			.db(DB_NAME)
			.collection('orders')
			.findOne({ _id: new ObjectId(order._id) });
		expect(saved!.isCancelled).toBe(true);
		expect(saved!.products).toHaveLength(1);
	});

	it('order.addProducts: a later line with too little stock puts the earlier lines back and raises no sold count', async () => {
		const { warehouseId, plenty, last, initial } = await storeWithLastItems();
		// the admin order page, with the admin's login in the socket handshake
		const staff = new PyroClient({ token: await defaultAdminToken() });

		try {
			const order = await shops[0].call<{ _id: string }>(
				'warehouse-orders',
				'create',
				{
					warehouseId,
					userId: customerIds[0],
					products: [{ productId: plenty, count: 1 }],
				}
			);

			// 1 more x plenty gets its stock, then 3 x last (2 left) is refused
			await expect(
				staff.call(
					'order',
					'addProducts',
					order._id,
					[
						{ productId: plenty, count: 1 },
						{ productId: last, count: 3 },
					],
					warehouseId
				)
			).rejects.toThrow(/more products than available/);

			// the order is unchanged, and so are the stock and the sold counts
			await expectOrdersMatchStock(warehouseId, initial);
			expect(await storeCounts(warehouseId)).toMatchObject({
				[plenty]: { count: 99, soldCount: 1 },
				[last]: { count: 2, soldCount: 0 },
			});

			const saved = await mongo
				.db(DB_NAME)
				.collection('orders')
				.findOne({ _id: new ObjectId(order._id) });
			expect(
				saved!.products.map(
					(line: any) => `${String(line.product._id)} x ${line.count}`
				)
			).toEqual([`${plenty} x 1`]);
		} finally {
			staff.close();
		}
	});

	/** The lines of the order in the database, as `<product id> x <count>`. */
	async function savedLines(orderId: string) {
		const saved = await mongo
			.db(DB_NAME)
			.collection('orders')
			.findOne({ _id: new ObjectId(orderId) });

		return {
			isCancelled: saved!.isCancelled,
			lines: saved!.products.map(
				(line: any) => `${String(line.product._id)} x ${line.count}`
			),
		};
	}

	it('order.addProducts adds more of a product held on two lines to one line and takes its stock once', async () => {
		const { warehouseId, first, initial } = await storeWithPlenty();
		const staff = new PyroClient({ token: await defaultAdminToken() });

		try {
			// the customer buys 1 x first, then 2 more x first: two lines
			const order = await shops[0].call<{ _id: string }>(
				'warehouse-orders',
				'create',
				{
					warehouseId,
					userId: customerIds[0],
					products: [{ productId: first, count: 1 }],
				}
			);
			await shops[0].call(
				'warehouse-orders',
				'addMore',
				warehouseId,
				customerIds[0],
				order._id,
				[{ productId: first, count: 2 }]
			);

			// the store adds 1 x first on the admin order page
			await staff.call(
				'order',
				'addProducts',
				order._id,
				[{ productId: first, count: 1 }],
				warehouseId
			);

			// 1 more on the first line, so the order holds 4 and is charged for 4
			expect(await savedLines(order._id)).toEqual({
				isCancelled: false,
				lines: [`${first} x 2`, `${first} x 2`],
			});
			await expectOrdersMatchStock(warehouseId, initial);
			expect(await storeCounts(warehouseId)).toMatchObject({
				[first]: { count: 96, soldCount: 4 },
			});
		} finally {
			staff.close();
		}
	});

	it('order.addProducts racing a cancel leaves the stock and the sold counts as before', async () => {
		const warehouseId = (await createWarehouse()).id;
		const held = (await createProduct()).id;
		await addProductToWarehouse(warehouseId, held, 100, 500);

		// many new lines: the add takes their stock one after the other,
		// and the cancel lands while it does
		const extras: string[] = [];
		for (let i = 0; i < 20; i++) {
			const productId = (await createProduct()).id;
			await addProductToWarehouse(warehouseId, productId, 10, 300);
			extras.push(productId);
		}

		const initial: Record<string, number> = { [held]: 100 };
		for (const productId of extras) {
			initial[productId] = 10;
		}

		const staff = new PyroClient({ token: await defaultAdminToken() });

		try {
			const order = await shops[1].call<{ _id: string }>(
				'warehouse-orders',
				'create',
				{
					warehouseId,
					userId: customerIds[1],
					products: [{ productId: held, count: 1 }],
				}
			);

			const adding = staff.call(
				'order',
				'addProducts',
				order._id,
				[
					{ productId: held, count: 1 },
					...extras.map((productId) => ({ productId, count: 1 })),
				],
				warehouseId
			);

			// the add read the order and takes the stock of its first line
			const deadline = Date.now() + 15_000;
			while ((await storeCounts(warehouseId))[held].count !== 98) {
				if (Date.now() > deadline) {
					throw new Error('order.addProducts took no stock');
				}
			}

			const [added, cancelled] = await Promise.allSettled([
				adding,
				shops[1].call('warehouse-orders', 'cancel', order._id),
			]);

			expect(cancelled.status).toBe('fulfilled');
			if (added.status === 'rejected') {
				expect(added.reason.message).toMatch(
					/was cancelled, handed over or changed while products were added/
				);
			}

			// the order stays cancelled, so it holds nothing: every product
			// is back in stock and none counts as sold
			expect((await savedLines(order._id)).isCancelled).toBe(true);
			expect(await savedOrders(warehouseId)).toHaveLength(0);
			await expectOrdersMatchStock(warehouseId, initial);
		} finally {
			staff.close();
		}
	});

	/**
	 * A new store with a product in plenty and 16 more; every customer has an
	 * order of 1 x first and 1 of each of the 16 (the lines to remove). Many
	 * lines keep a remove busy, so the customer's call lands while it runs.
	 */
	async function ordersWithLinesToRemove() {
		const warehouseId = (await createWarehouse()).id;
		const first = (await createProduct()).id;
		await addProductToWarehouse(warehouseId, first, 100, 500);

		const removed: string[] = [];
		for (let i = 0; i < 16; i++) {
			const productId = (await createProduct()).id;
			await addProductToWarehouse(warehouseId, productId, 50, 300);
			removed.push(productId);
		}

		const initial: Record<string, number> = { [first]: 100 };
		for (const productId of removed) {
			initial[productId] = 50;
		}

		const created: { _id: string; products: { _id: string }[] }[] = [];
		for (let i = 0; i < CUSTOMERS; i++) {
			created.push(
				await shops[i].call('warehouse-orders', 'create', {
					warehouseId,
					userId: customerIds[i],
					products: [
						{ productId: first, count: 1 },
						...removed.map((productId) => ({
							productId,
							count: 1,
						})),
					],
				})
			);
		}

		return { warehouseId, first, removed, initial, created };
	}

	/** A refused order.removeProducts says the order changed under it. */
	const expectRemoveRefusedAsStale = (
		result: PromiseSettledResult<unknown>
	) => {
		if (result.status === 'rejected') {
			expect(result.reason.message).toMatch(
				/is cancelled|was cancelled, handed over or changed while products were removed/
			);
		}
	};

	it('order.removeProducts racing a customer addMore keeps the added line and the stock right', async () => {
		const { warehouseId, first, removed, initial, created } =
			await ordersWithLinesToRemove();
		const staff = new PyroClient({ token: await defaultAdminToken() });

		try {
			// the store removes the 16 lines of every order while each
			// customer adds 2 more x first, all at once
			const results = await Promise.allSettled(
				created.flatMap((order, i) => [
					staff.call('order', 'removeProducts', order._id, removed),
					shops[i].call(
						'warehouse-orders',
						'addMore',
						warehouseId,
						customerIds[i],
						order._id,
						[{ productId: first, count: 2 }]
					),
				])
			);

			const removes = results.filter((_r, i) => i % 2 === 0);
			const adds = results.filter((_r, i) => i % 2 === 1);

			// no add is refused, and a refused remove only says it was stale
			expect(adds.filter((r) => r.status === 'rejected')).toEqual([]);
			removes.forEach(expectRemoveRefusedAsStale);

			const orders = await expectOrdersMatchStock(warehouseId, initial);
			expect(orders).toHaveLength(CUSTOMERS);

			// every order keeps the line its customer added, and holds the 16
			// lines only when their remove was refused
			for (let i = 0; i < CUSTOMERS; i++) {
				const { lines } = await savedLines(created[i]._id);
				const kept =
					removes[i].status === 'rejected'
						? removed.map((productId) => `${productId} x 1`)
						: [];

				expect([...lines].sort()).toEqual(
					[`${first} x 1`, `${first} x 2`, ...kept].sort()
				);
			}
		} finally {
			staff.close();
		}
	});

	it('order.removeProducts racing a customer cancel puts every product back into stock once', async () => {
		const { initial, warehouseId, removed, created } =
			await ordersWithLinesToRemove();
		const staff = new PyroClient({ token: await defaultAdminToken() });

		try {
			const removing = created.map((order) =>
				staff.call('order', 'removeProducts', order._id, removed)
			);

			// a remove puts its first line back (its sold count drops): the
			// customers cancel now, while the other removes still run
			const deadline = Date.now() + 15_000;
			for (;;) {
				const counts = await storeCounts(warehouseId);
				if (removed.some((p) => counts[p].soldCount < CUSTOMERS)) {
					break;
				}
				if (Date.now() > deadline) {
					throw new Error('order.removeProducts put no line back');
				}
			}

			const results = await Promise.allSettled([
				...removing,
				...created.map((order, i) =>
					shops[i].call('warehouse-orders', 'cancel', order._id)
				),
			]);

			const removes = results.slice(0, CUSTOMERS);
			const cancels = results.slice(CUSTOMERS);

			expect(cancels.filter((r) => r.status === 'rejected')).toEqual([]);
			removes.forEach(expectRemoveRefusedAsStale);

			// every order is cancelled, so none holds anything: every
			// product is back in stock exactly once and none counts as sold
			for (const order of created) {
				expect((await savedLines(order._id)).isCancelled).toBe(true);
			}
			expect(await savedOrders(warehouseId)).toHaveLength(0);
			await expectOrdersMatchStock(warehouseId, initial);
		} finally {
			staff.close();
		}
	});

	it('order.addProductComment calls at once on one order keep every comment and a line added meanwhile', async () => {
		const { warehouseId, first, removed, initial, created } =
			await ordersWithLinesToRemove();

		// each customer comments on every line of the order at once, from
		// one device, while adding 2 more x first from a second device
		const results = await Promise.allSettled(
			created.flatMap((order, i) => [
				...order.products.map((line, k) =>
					shops[i].call(
						'order',
						'addProductComment',
						order._id,
						line._id,
						`note ${k}`
					)
				),
				secondDevices[i].call(
					'warehouse-orders',
					'addMore',
					warehouseId,
					customerIds[i],
					order._id,
					[{ productId: first, count: 2 }]
				),
			])
		);

		expect(results.filter((r) => r.status === 'rejected')).toEqual([]);

		// no comment overwrote another one, nor the line the add appended
		for (const order of created) {
			const saved = await mongo
				.db(DB_NAME)
				.collection('orders')
				.findOne({ _id: new ObjectId(order._id) });

			expect(
				saved!.products.map((line: any) => ({
					line: `${String(line.product._id)} x ${line.count}`,
					comment: line.comment,
				}))
			).toEqual([
				...[first, ...removed].map((productId, k) => ({
					line: `${productId} x 1`,
					comment: `note ${k}`,
				})),
				{ line: `${first} x 2`, comment: undefined },
			]);
		}
		await expectOrdersMatchStock(warehouseId, initial);
	});

	it('order.removeProducts and decreaseOrderProducts put the stock back even when the sold count is lower than the line', async () => {
		const { warehouseId, first, second } = await storeWithPlenty();
		const staff = new PyroClient({ token: await defaultAdminToken() });

		try {
			const order = await shops[0].call<{ _id: string }>(
				'warehouse-orders',
				'create',
				{
					warehouseId,
					userId: customerIds[0],
					products: [
						{ productId: first, count: 3 },
						{ productId: second, count: 2 },
					],
				}
			);

			// the sold counts lag behind the order (a seeded order, or a
			// sold-count raise that failed and was only logged)
			await mongo
				.db(DB_NAME)
				.collection('warehouses')
				.updateOne(
					{ _id: new ObjectId(warehouseId) },
					{ $set: { 'products.$[].soldCount': 0 } }
				);

			await staff.call(
				'order',
				'decreaseOrderProducts',
				order._id,
				[{ productId: first, count: 2 }],
				warehouseId
			);
			await staff.call('order', 'removeProducts', order._id, [second]);

			expect((await savedLines(order._id)).lines).toEqual([
				`${first} x 1`,
			]);
			// the order holds 1 x first: every other item is back in stock
			expect(await storeCounts(warehouseId)).toMatchObject({
				[first]: { count: 99, soldCount: 0 },
				[second]: { count: 50, soldCount: 0 },
			});
		} finally {
			staff.close();
		}
	});
});
