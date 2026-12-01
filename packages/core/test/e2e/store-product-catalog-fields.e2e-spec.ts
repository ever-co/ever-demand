import { MongoClient, ObjectId } from 'mongodb';
import {
	addProductToWarehouse,
	ANONYMOUS,
	createProduct,
	createWarehouse,
	geoLocation,
	gqlData,
	PyroClient,
} from './helpers';
import { DB_NAME, MONGO_URL } from './server';

/**
 * product.update and product.save are open to every store login: the
 * catalog is shared by the stores of a tenant. Only an admin removes a
 * catalog product (removeProductsByIds). A store login used to send
 * `{ isDeleted: true }` and remove any catalog product, so no store could edit
 * it any more, or `{ $unset: { images: 1 } }` and make every nearby product
 * feed that passes options throw (T-3046).
 *
 * The calls go through the socket.io routers and the GraphQL API the apps
 * use; the database is the judge.
 */
describe('a store login and the fields of a catalog product', () => {
	let mongo: MongoClient;

	// What the shops send (shop-web-angular products.component.ts).
	const SHOP_OPTIONS = { isDeliveryRequired: true, isTakeaway: false };

	/** A new store selling one new product, and its login token. */
	async function storeWithProduct() {
		const warehouse = await createWarehouse();
		const product = await createProduct();
		await addProductToWarehouse(warehouse.id, product.id, 10, 1200);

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
			productId: product.id,
			token: warehouseLogin.token,
		};
	}

	/** The product document, from the database. */
	async function stored(productId: string) {
		return mongo
			.db(DB_NAME)
			.collection('products')
			.findOne({ _id: new ObjectId(productId) });
	}

	const title = (value: string) => [{ locale: 'en-US', value }];

	beforeAll(async () => {
		mongo = await MongoClient.connect(MONGO_URL);
	});

	afterAll(async () => {
		await mongo?.close();
	});

	it('product.update of a store login writes the title only, never the delete flag or an operator', async () => {
		const A = await storeWithProduct();
		const B = await storeWithProduct();
		const merchantA = new PyroClient({ token: A.token });
		const merchantB = new PyroClient({ token: B.token });

		try {
			const before = await stored(A.productId);

			await merchantA.call('product', 'update', A.productId, {
				isDeleted: true,
				$unset: { images: 1 },
				$set: { isDeleted: true },
				_createdAt: '2020-01-01T00:00:00.000Z',
				title: title('Edited by A'),
			});

			const after = await stored(A.productId);
			expect(after).toEqual({
				...before,
				title: title('Edited by A'),
				_updatedAt: expect.any(Date),
			});
			expect(after!.isDeleted).toBe(false);
			expect(after!.images).toEqual(before!.images);

			// another store can still edit the product
			await merchantB.call('product', 'update', A.productId, {
				title: title('Edited by B'),
			});
			expect((await stored(A.productId))!.title).toEqual(
				title('Edited by B'),
			);
		} finally {
			merchantA.close();
			merchantB.close();
		}
	});

	it('product.save of a store login with isDeleted true leaves the product not deleted', async () => {
		const A = await storeWithProduct();
		const merchantA = new PyroClient({ token: A.token });

		try {
			const opened = await merchantA.call<Record<string, any>>(
				'product',
				'save',
				{
					...(await stored(A.productId)),
					_id: A.productId,
					isDeleted: true,
					title: title('Saved by A'),
				},
			);

			expect(opened.isDeleted).toBe(false);
			expect(await stored(A.productId)).toEqual(
				expect.objectContaining({
					isDeleted: false,
					title: title('Saved by A'),
				}),
			);
		} finally {
			merchantA.close();
		}
	});

	it("the admin app's saveProduct (GraphQL) still saves the product", async () => {
		const A = await storeWithProduct();
		const product = (await stored(A.productId))!;

		const { saveProduct } = await gqlData<{
			saveProduct: { id: string; title: { value: string }[] };
		}>(
			`mutation Save($product: ProductSaveInput!) {
				saveProduct(product: $product) { id title { value } }
			}`,
			{
				product: {
					_id: A.productId,
					id: A.productId,
					title: title('Saved by the admin'),
					description: product.description,
					images: product.images,
				},
			},
		);

		expect(saveProduct).toEqual({
			id: A.productId,
			title: [{ value: 'Saved by the admin' }],
		});
		expect((await stored(A.productId))!.isDeleted).toBe(false);
	});

	it('the nearby product feed skips a product without images instead of failing', async () => {
		const A = await storeWithProduct();
		// a store whose product keeps its images: the feed still lists it
		const B = await storeWithProduct();
		const merchantA = new PyroClient({ token: A.token });
		const shop = new PyroClient();
		const original = (await stored(A.productId))!.images;
		// what the mobile shops send (shop-mobile-ionic slides view):
		// the images are filtered by orientation and locale
		const MOBILE_OPTIONS = {
			...SHOP_OPTIONS,
			imageOrientation: 1,
			locale: 'en-US',
		};

		async function feed(options: Record<string, unknown>) {
			const page = await shop.call<any[]>(
				'geo-location-products',
				'geoLocationProductsByPaging',
				geoLocation(),
				{ skip: 0, limit: 100000 },
				options,
			);
			const count = await shop.call<number>(
				'geo-location-products',
				'getCountOfGeoLocationProducts',
				geoLocation(),
				options,
			);

			expect(count).toBe(page.length);
			return page.map((info) => info.warehouseProduct.product._id);
		}

		try {
			// still a normal field: a store login can clear it, or leave
			// only entries that are not images
			for (const images of [null, [null]]) {
				await merchantA.call('product', 'update', A.productId, {
					images,
				});
				expect((await stored(A.productId))!.images).toEqual(images);

				for (const options of [SHOP_OPTIONS, MOBILE_OPTIONS]) {
					const productIds = await feed(options);

					expect(productIds).not.toContain(A.productId);
					expect(productIds).toContain(B.productId);
				}
			}
		} finally {
			// the stores of later suites are near the same point
			await mongo
				.db(DB_NAME)
				.collection('products')
				.updateOne(
					{ _id: new ObjectId(A.productId) },
					{ $set: { images: original } },
				);
			merchantA.close();
			shop.close();
		}
	});
});
