import { MongoClient, ObjectId } from 'mongodb';
import {
	addProductToWarehouse,
	ANONYMOUS,
	createProduct,
	createWarehouse,
	defaultAdminToken,
	gql,
	gqlData,
	PyroClient,
} from './helpers';
import { DB_NAME, MONGO_URL } from './server';

/**
 * A store login (the merchant app) changes its own store's products only.
 * Store A's login used to change or remove store B's products: the
 * warehouse-products writes over socket.io and the GraphQL
 * addWarehouseProducts / removeWarehouseProducts checked the role only, never
 * the store id (T-2963). Admins still change the products of every store of
 * their tenant.
 *
 * The calls go through the socket.io routers and the GraphQL API the apps
 * use, with each store's login or the admin's; the database is the judge.
 */
describe("a store login and another store's products", () => {
	let mongo: MongoClient;
	let admin: PyroClient;

	/** A new store with one product per `counts` entry, and its login token. */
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

		return {
			warehouseId: warehouse.id,
			productIds,
			token: warehouseLogin.token,
		};
	}

	/** The products of a store, by product id, from the database. */
	async function stored(warehouseId: string) {
		const store = await mongo
			.db(DB_NAME)
			.collection('warehouses')
			.findOne({ _id: new ObjectId(warehouseId) });

		const products: Record<string, Record<string, unknown>> = {};
		for (const p of store!.products) {
			products[String(p.product)] = {
				count: p.count,
				soldCount: p.soldCount,
				price: p.price,
				isProductAvailable: p.isProductAvailable,
				isTakeaway: p.isTakeaway,
				isDeliveryRequired: p.isDeliveryRequired,
			};
		}

		return products;
	}

	/** The product as the apps read it (warehouse-products.get is public). */
	async function readProduct(
		client: PyroClient,
		warehouseId: string,
		productId: string,
	): Promise<Record<string, any>> {
		const products = await client.observe<Record<string, any>[]>(
			'warehouse-products',
			'get',
			warehouseId,
		);

		try {
			const list = await products.next();
			const found = list.find((wp) => wp.product._id === productId);
			expect(found).toBeDefined();
			return found!;
		} finally {
			products.unsubscribe();
		}
	}

	const removeMutation = `mutation Remove($warehouseId: String!, $productsIds: [String!]!) {
		removeWarehouseProducts(warehouseId: $warehouseId, productsIds: $productsIds)
	}`;
	const addMutation = `mutation Add($warehouseId: String!, $products: [WarehouseProductInput!]!) {
		addWarehouseProducts(warehouseId: $warehouseId, products: $products) { id }
	}`;
	const newProduct = (product: string, count = 3) => ({
		product,
		price: 1,
		initialPrice: 1,
		count,
		isDeliveryRequired: true,
		isProductAvailable: true,
	});

	beforeAll(async () => {
		mongo = await MongoClient.connect(MONGO_URL);
		admin = new PyroClient({ token: await defaultAdminToken() });
	});

	afterAll(async () => {
		admin?.close();
		await mongo?.close();
	});

	it("refuses every product write of store A's socket on store B, and store B keeps its products", async () => {
		const A = await storeWithProducts([10]);
		const B = await storeWithProducts([10, 5]);
		const [productB, otherB] = B.productIds;
		const merchantA = new PyroClient({ token: A.token });

		try {
			const before = await stored(B.warehouseId);
			// store A can read store B's product (public), as any shop can
			const openedB = await readProduct(
				merchantA,
				B.warehouseId,
				productB,
			);
			const intruder = (await createProduct()).id;

			const attempts: [string, unknown[]][] = [
				['remove', [[productB, otherB]]],
				['add', [[newProduct(intruder)]]],
				['saveUpdated', [{ ...openedB, price: 1, count: 0 }]],
				['changePrice', [productB, 1]],
				['increaseCount', [productB, 100]],
				['decreaseCount', [productB, 10]],
				['increaseSoldCount', [productB, 100]],
				['decreaseSoldCount', [productB, 0]],
				['changeProductAvailability', [productB, false]],
				['changeProductTakeaway', [productB, true]],
				['changeProductDelivery', [productB, false]],
			];

			for (const [method, args] of attempts) {
				await expect(
					merchantA.call(
						'warehouse-products',
						method,
						B.warehouseId,
						...args,
					),
				).rejects.toThrow(`Not allowed: warehouse-products.${method}`);
			}

			expect(await stored(B.warehouseId)).toEqual(before);
		} finally {
			merchantA.close();
		}
	});

	it("lets store A's socket remove, save and re-price its own products", async () => {
		const A = await storeWithProducts([10, 5]);
		const [kept, removed] = A.productIds;
		const merchantA = new PyroClient({ token: A.token });

		try {
			await merchantA.call(
				'warehouse-products',
				'changePrice',
				A.warehouseId,
				kept,
				999,
			);
			expect((await stored(A.warehouseId))[kept].price).toBe(999);

			const opened = await readProduct(merchantA, A.warehouseId, kept);
			const { count, ...withoutCount } = opened;
			await merchantA.call(
				'warehouse-products',
				'saveUpdated',
				A.warehouseId,
				{ ...withoutCount, price: 777, isTakeaway: true },
			);

			await merchantA.call(
				'warehouse-products',
				'remove',
				A.warehouseId,
				[removed],
			);

			expect(await stored(A.warehouseId)).toEqual({
				[kept]: expect.objectContaining({
					count: 10,
					price: 777,
					isTakeaway: true,
				}),
			});
		} finally {
			merchantA.close();
		}
	});

	it("lets an admin's socket change store B's products", async () => {
		const B = await storeWithProducts([10, 5]);
		const [kept, removed] = B.productIds;

		await admin.call(
			'warehouse-products',
			'changePrice',
			B.warehouseId,
			kept,
			1500,
		);

		const opened = await readProduct(admin, B.warehouseId, kept);
		const { count, ...withoutCount } = opened;
		await admin.call('warehouse-products', 'saveUpdated', B.warehouseId, {
			...withoutCount,
			price: 1600,
		});

		await admin.call('warehouse-products', 'remove', B.warehouseId, [
			removed,
		]);

		expect(await stored(B.warehouseId)).toEqual({
			[kept]: expect.objectContaining({ count: 10, price: 1600 }),
		});
	});

	it("refuses store A's token removeWarehouseProducts and addWarehouseProducts on store B", async () => {
		const A = await storeWithProducts([10]);
		const B = await storeWithProducts([10]);
		const [productB] = B.productIds;
		const intruder = (await createProduct()).id;
		const before = await stored(B.warehouseId);

		const removed = await gql(
			removeMutation,
			{ warehouseId: B.warehouseId, productsIds: [productB] },
			A.token,
		);
		expect(removed.errors?.[0]?.message).toBe(
			'Not allowed: removeWarehouseProducts',
		);
		expect(removed.data?.removeWarehouseProducts ?? null).toBeNull();

		const added = await gql(
			addMutation,
			{ warehouseId: B.warehouseId, products: [newProduct(intruder)] },
			A.token,
		);
		expect(added.errors?.[0]?.message).toBe(
			'Not allowed: addWarehouseProducts',
		);
		expect(added.data?.addWarehouseProducts ?? null).toBeNull();

		expect(await stored(B.warehouseId)).toEqual(before);
	});

	it("lets store A's token add and remove its own products, and the admin's token store B's", async () => {
		const A = await storeWithProducts([10]);
		const B = await storeWithProducts([10]);
		const addedA = (await createProduct()).id;
		const addedB = (await createProduct()).id;

		// store A, on its own store
		expect(
			await gqlData(
				addMutation,
				{
					warehouseId: A.warehouseId,
					products: [newProduct(addedA, 4)],
				},
				A.token,
			),
		).toEqual({ addWarehouseProducts: expect.any(Array) });
		expect(
			await gqlData(
				removeMutation,
				{ warehouseId: A.warehouseId, productsIds: [A.productIds[0]] },
				A.token,
			),
		).toEqual({ removeWarehouseProducts: true });
		expect(Object.keys(await stored(A.warehouseId))).toEqual([addedA]);

		// the admin, on store B
		const adminToken = await defaultAdminToken();
		await gqlData(
			addMutation,
			{ warehouseId: B.warehouseId, products: [newProduct(addedB, 4)] },
			adminToken,
		);
		expect(
			await gqlData(
				removeMutation,
				{ warehouseId: B.warehouseId, productsIds: [B.productIds[0]] },
				adminToken,
			),
		).toEqual({ removeWarehouseProducts: true });
		expect(Object.keys(await stored(B.warehouseId))).toEqual([addedB]);
	});
});
