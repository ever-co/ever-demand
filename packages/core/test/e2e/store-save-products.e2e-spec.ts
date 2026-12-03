import { MongoClient, ObjectId } from 'mongodb';
import {
	addProductToWarehouse,
	ANONYMOUS,
	createProduct,
	createWarehouse,
	geoLocation,
	gql,
	gqlData,
	PyroClient,
	unique,
} from './helpers';
import { DB_NAME, MONGO_URL } from './server';

/**
 * Orders take a product's stock and add to its sold count with one `$inc`
 * each. Saving the store's settings (warehouse.save, with the whole store the
 * app read) and removing products of the store (warehouse-products.remove,
 * GraphQL removeWarehouseProducts) must keep those counts: they used to write
 * back the products array of an older read, which put the stock an order took
 * back and dropped a product added meanwhile (T-2932).
 *
 * The calls go through the socket.io routers and the GraphQL API the apps
 * use, with the store's or the admin's login; the database is the judge.
 */
describe('saving store settings or removing store products while orders take stock', () => {
	let mongo: MongoClient;
	// the customer's shop app, with the login token it gets at registration
	let shop: PyroClient;
	let customerId: string;

	/** A new store with one product per `counts` entry, and its merchant app. */
	async function storeWithProducts(counts: number[]) {
		const warehouse = await createWarehouse();
		const productIds: string[] = [];

		for (const count of counts) {
			const product = await createProduct();
			await addProductToWarehouse(warehouse.id, product.id, count, 1200);
			productIds.push(product.id);
		}

		const { warehouseLogin } = await gqlData<{
			warehouseLogin: { token: string };
		}>(
			`mutation Login($username: String!) {
				warehouseLogin(username: $username, password: "store-password") { token }
			}`,
			{ username: warehouse.username },
			ANONYMOUS,
		);
		const token = warehouseLogin.token;

		return {
			warehouseId: warehouse.id,
			productIds,
			token,
			merchant: new PyroClient({ token }),
		};
	}

	/**
	 * The store as the merchant and admin apps read it before they save it
	 * (warehouse.get, products populated).
	 */
	async function readStore(
		client: PyroClient,
		warehouseId: string,
	): Promise<Record<string, any>> {
		const store = await client.observe<Record<string, any>>(
			'warehouse',
			'get',
			warehouseId,
			true,
		);

		try {
			return await store.next();
		} finally {
			store.unsubscribe();
		}
	}

	/** The store and the counts of each of its products, from the database. */
	async function stored(warehouseId: string) {
		const store = await mongo
			.db(DB_NAME)
			.collection('warehouses')
			.findOne({ _id: new ObjectId(warehouseId) });

		const products: Record<string, { count: number; soldCount: number }> =
			{};
		for (const p of store!.products) {
			products[String(p.product)] = {
				count: p.count,
				soldCount: p.soldCount,
			};
		}

		return { name: store!.name as string, products };
	}

	/** A customer orders `count` items: the order takes them from the stock. */
	function order(warehouseId: string, productId: string, count: number) {
		return shop.call('warehouse-orders', 'create', {
			warehouseId,
			userId: customerId,
			products: [{ productId, count }],
		});
	}

	beforeAll(async () => {
		mongo = await MongoClient.connect(MONGO_URL);

		// order calls need the customer's login (T-3089)
		const signup = new PyroClient();
		let registered: { user: { _id: string }; token: string };
		try {
			registered = await signup.call<{
				user: { _id: string };
				token: string;
			}>('user-auth', 'registerWithToken', {
				user: {
					email: `store_save_${unique()}@example.com`,
					firstName: 'Store',
					lastName: 'Customer',
					apartment: '1',
					geoLocation: geoLocation(),
				},
				password: 'store-save-password',
			});
		} finally {
			signup.close();
		}
		const { user, token } = registered;

		customerId = user._id;
		shop = new PyroClient({ token });
	});

	afterAll(async () => {
		shop?.close();
		await mongo?.close();
	});

	it("a settings save with the store read before an order keeps the order's lower stock and higher sold count", async () => {
		const {
			warehouseId,
			productIds: [ordered, other],
			token,
			merchant,
		} = await storeWithProducts([10, 5]);

		try {
			// the merchant opens the settings: the app holds the whole store
			const copy = await readStore(merchant, warehouseId);
			expect(copy.products).toHaveLength(2);

			// meanwhile a customer orders 2
			await order(warehouseId, ordered, 2);
			expect((await stored(warehouseId)).products[ordered]).toEqual({
				count: 8,
				soldCount: 2,
			});

			// the merchant saves a new name with the store it read
			await merchant.call(
				'warehouse',
				'save',
				{ ...copy, name: 'Renamed store' },
				token,
			);

			expect(await stored(warehouseId)).toEqual({
				name: 'Renamed store',
				products: {
					[ordered]: { count: 8, soldCount: 2 },
					[other]: { count: 5, soldCount: 0 },
				},
			});

			// the stock is still what the order left: 8 more, not 10
			await expect(order(warehouseId, ordered, 9)).rejects.toThrow(
				/more products than available/,
			);
		} finally {
			merchant.close();
		}
	});

	it('a save with the store read before a product was added (from another device) keeps that product', async () => {
		const {
			warehouseId,
			productIds: [first],
			token,
			merchant,
		} = await storeWithProducts([10]);

		try {
			const copy = await readStore(merchant, warehouseId);

			// another device adds a product to the store
			const added = (await createProduct()).id;
			await addProductToWarehouse(warehouseId, added, 4, 900);

			await merchant.call(
				'warehouse',
				'save',
				{ ...copy, name: 'Renamed store' },
				token,
			);

			expect(await stored(warehouseId)).toEqual({
				name: 'Renamed store',
				products: {
					[first]: { count: 10, soldCount: 0 },
					[added]: { count: 4, soldCount: 0 },
				},
			});
		} finally {
			merchant.close();
		}
	});

	it('removeWarehouseProducts (the admin) takes out only the given products, answers true, and keeps the counts of an order', async () => {
		const {
			warehouseId,
			productIds: [ordered, removed, kept],
			merchant,
		} = await storeWithProducts([10, 5, 3]);
		merchant.close();

		await order(warehouseId, ordered, 2);

		const res = await gql(
			`mutation Remove($warehouseId: String!, $productsIds: [String!]!) {
				removeWarehouseProducts(warehouseId: $warehouseId, productsIds: $productsIds)
			}`,
			{ warehouseId, productsIds: [removed] },
		);

		expect(res.errors).toBeUndefined();
		expect(res.data).toEqual({ removeWarehouseProducts: true });

		expect((await stored(warehouseId)).products).toEqual({
			[ordered]: { count: 8, soldCount: 2 },
			[kept]: { count: 3, soldCount: 0 },
		});
	});

	it('removeWarehouseProducts refuses a bad product id and changes nothing', async () => {
		const {
			warehouseId,
			productIds: [first, second],
			merchant,
		} = await storeWithProducts([10, 5]);
		merchant.close();

		const res = await gql(
			`mutation Remove($warehouseId: String!, $productsIds: [String!]!) {
				removeWarehouseProducts(warehouseId: $warehouseId, productsIds: $productsIds)
			}`,
			{ warehouseId, productsIds: [second, 'not-an-id'] },
		);

		expect(res.errors?.[0]?.message).toMatch(
			/There is no product with the id not-an-id/,
		);
		expect((await stored(warehouseId)).products).toEqual({
			[first]: { count: 10, soldCount: 0 },
			[second]: { count: 5, soldCount: 0 },
		});
	});

	it("removes that run while orders take a product's stock keep every order's decrement", async () => {
		const ORDERS = 48;
		const REMOVED = 8;
		const {
			warehouseId,
			productIds: [ordered, ...removed],
			merchant,
		} = await storeWithProducts([
			ORDERS + 12,
			...Array.from({ length: REMOVED }, () => 1),
		]);

		try {
			// connect both apps first, so the calls below start together
			await merchant.connect('warehouse-products');
			await shop.connect('warehouse-orders');

			// the orders and the removes of the other products, interleaved
			const calls: Promise<unknown>[] = [];
			let next = 0;
			for (let i = 0; i < ORDERS; i++) {
				calls.push(order(warehouseId, ordered, 1));

				if (i % (ORDERS / REMOVED) === 2 && next < REMOVED) {
					calls.push(
						merchant.call(
							'warehouse-products',
							'remove',
							warehouseId,
							[removed[next++]],
						),
					);
				}
			}

			await Promise.all(calls);
			expect(next).toBe(REMOVED);

			// every order took its item; every remove took out its product
			expect((await stored(warehouseId)).products).toEqual({
				[ordered]: { count: 12, soldCount: ORDERS },
			});
		} finally {
			merchant.close();
		}
	});
});
