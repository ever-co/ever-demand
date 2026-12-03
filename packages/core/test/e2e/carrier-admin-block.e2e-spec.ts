import { MongoClient, ObjectId } from 'mongodb';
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
import { DB_NAME, MONGO_URL } from './server';

/**
 * An admin blocks a carrier (status Blocked: banned from work) or sets it
 * inactive (isActive: fired, out of the stores' carrier catalog). Both are
 * the admin's call, "not by carrier itself" (carriers.types.graphql). The
 * carrier's own login used to undo both: carrier.updateActivity,
 * carrier.updateById and the GraphQL updateCarrier took its own id
 * (ownRecord) and wrote isActive, status, numberOfDeliveries and
 * isSharedCarrier, and carrier.updateStatus / updateCarrierStatus wrote any
 * status, Blocked to Online too (T-3003).
 *
 * Now activity and the whole record are the admins' (stores keep
 * updateCarrier, the merchant app), and a carrier login sets its own status
 * to Online or Offline only, never while it is Blocked.
 *
 * The calls go through the socket.io routers and the GraphQL API the apps
 * use, with each login; the database is the judge.
 */
describe('a carrier login and the block or deactivation of its own record', () => {
	/** CarrierStatus.Online / Offline / Blocked */
	const ONLINE = 0;
	const OFFLINE = 1;
	const BLOCKED = 2;

	let mongo: MongoClient;

	/** A new carrier and its login token (the carrier app). */
	async function carrierWithLogin() {
		const carrier = await createCarrier();
		const { carrierLogin } = await gqlData<{
			carrierLogin: { token: string } | null;
		}>(
			`mutation Login($username: String!, $password: String!) {
				carrierLogin(username: $username, password: $password) { token }
			}`,
			{ username: carrier.username, password: 'carrier-password' },
			ANONYMOUS,
		);

		if (!carrierLogin?.token) {
			throw new Error(`carrier ${carrier.username} could not log in`);
		}

		return { carrierId: carrier.id, token: carrierLogin.token };
	}

	/** What an admin sets on a carrier, from the database. */
	async function savedCarrier(carrierId: string) {
		const carrier = await mongo
			.db(DB_NAME)
			.collection('carriers')
			.findOne({ _id: new ObjectId(carrierId) });

		return {
			status: carrier!.status,
			isActive: carrier!.isActive,
			numberOfDeliveries: carrier!.numberOfDeliveries,
			isSharedCarrier: carrier!.isSharedCarrier ?? false,
			firstName: carrier!.firstName,
		};
	}

	/** The error message of a call, or `done` when it succeeded. */
	const outcome = (call: Promise<unknown>) =>
		call.then(
			() => 'done',
			(err: Error) => err.message,
		);

	/** The error message of a GraphQL call, or `done` when it succeeded. */
	const gqlOutcome = async (
		query: string,
		variables: Record<string, unknown>,
		token: string,
	) => {
		const res = await gql(query, variables, token);

		return res.errors?.[0]?.message ?? 'done';
	};

	async function activeCarrierIds(adminToken: string): Promise<string[]> {
		const { getActiveCarriers } = await gqlData<{
			getActiveCarriers: { id: string }[];
		}>(`{ getActiveCarriers { id } }`, {}, adminToken);

		return getActiveCarriers.map((c) => c.id);
	}

	const mutations = {
		updateCarrier: `mutation U($id: String!, $updateInput: CarrierUpdateInput!) {
			updateCarrier(id: $id, updateInput: $updateInput) { id }
		}`,
		updateCarrierStatus: `mutation S($id: String!, $status: CarrierStatus) {
			updateCarrierStatus(id: $id, status: $status) { id }
		}`,
	};

	/** what a carrier would like to set on its own record */
	const selfPromotion = {
		isActive: true,
		status: ONLINE,
		numberOfDeliveries: 1000,
		isSharedCarrier: true,
	};

	const blocked = (carrierId: string) =>
		`Not allowed: carrier ${carrierId} is blocked, only an admin unblocks it`;
	const onlineOrOffline =
		'Not allowed: a carrier login sets its own status to Online or Offline only';

	beforeAll(async () => {
		mongo = await MongoClient.connect(MONGO_URL);
	});

	afterAll(async () => {
		await mongo?.close();
	});

	it("refuses every call of carrier A's login that would undo an admin's block and deactivation, and A stays blocked and inactive", async () => {
		const A = await carrierWithLogin();
		const adminToken = await defaultAdminToken();
		const admin = new PyroClient({ token: adminToken });
		const carrierAppA = new PyroClient({ token: A.token });

		try {
			// the admin app: block A and set it inactive
			await admin.call('carrier', 'updateStatus', A.carrierId, BLOCKED);
			await admin.call('carrier', 'updateActivity', A.carrierId, false);

			const before = await savedCarrier(A.carrierId);
			expect(before).toEqual({
				status: BLOCKED,
				isActive: false,
				numberOfDeliveries: 0,
				isSharedCarrier: false,
				firstName: 'Carl',
			});
			expect(await activeCarrierIds(adminToken)).not.toContain(
				A.carrierId,
			);

			const results: [string, string][] = [];

			results.push([
				'updateCarrierStatus Online',
				await gqlOutcome(
					mutations.updateCarrierStatus,
					{ id: A.carrierId, status: 'Online' },
					A.token,
				),
			]);
			results.push([
				'updateCarrier',
				await gqlOutcome(
					mutations.updateCarrier,
					{ id: A.carrierId, updateInput: selfPromotion },
					A.token,
				),
			]);

			const socket: [string, unknown[]][] = [
				['updateActivity', [A.carrierId, true]],
				['updateById', [A.carrierId, selfPromotion]],
				['updateStatus', [A.carrierId, ONLINE]],
				['updateStatus', [A.carrierId, OFFLINE]],
			];

			for (const [method, args] of socket) {
				results.push([
					`carrier.${method} ${JSON.stringify(args[1])}`,
					await outcome(carrierAppA.call('carrier', method, ...args)),
				]);
			}

			expect({
				results,
				saved: await savedCarrier(A.carrierId),
				inCarrierCatalog: (await activeCarrierIds(adminToken)).includes(
					A.carrierId,
				),
			}).toEqual({
				results: [
					['updateCarrierStatus Online', blocked(A.carrierId)],
					['updateCarrier', 'Not allowed: updateCarrier'],
					[
						'carrier.updateActivity true',
						'Not allowed: carrier.updateActivity',
					],
					[
						`carrier.updateById ${JSON.stringify(selfPromotion)}`,
						'Not allowed: carrier.updateById',
					],
					[`carrier.updateStatus ${ONLINE}`, blocked(A.carrierId)],
					[`carrier.updateStatus ${OFFLINE}`, blocked(A.carrierId)],
				],
				// still blocked and inactive, out of the stores' carrier catalog
				saved: before,
				inCarrierCatalog: false,
			});
		} finally {
			admin.close();
			carrierAppA.close();
		}
	});

	it("refuses carrier A's login its activity, delivery count, sharing and a Blocked status of its own record while it works", async () => {
		const A = await carrierWithLogin();
		const carrierAppA = new PyroClient({ token: A.token });

		try {
			const before = await savedCarrier(A.carrierId);
			expect(before).toMatchObject({
				// new carriers start offline and active
				status: OFFLINE,
				isActive: true,
				numberOfDeliveries: 0,
				isSharedCarrier: false,
			});

			const results: [string, string][] = [
				[
					'updateCarrierStatus Blocked',
					await gqlOutcome(
						mutations.updateCarrierStatus,
						{ id: A.carrierId, status: 'Blocked' },
						A.token,
					),
				],
				[
					'updateCarrier',
					await gqlOutcome(
						mutations.updateCarrier,
						{
							id: A.carrierId,
							updateInput: {
								numberOfDeliveries: 1000,
								isSharedCarrier: true,
								firstName: 'Mallory',
							},
						},
						A.token,
					),
				],
				[
					'carrier.updateActivity',
					await outcome(
						carrierAppA.call(
							'carrier',
							'updateActivity',
							A.carrierId,
							false,
						),
					),
				],
				[
					'carrier.updateById',
					await outcome(
						carrierAppA.call('carrier', 'updateById', A.carrierId, {
							numberOfDeliveries: 1000,
							isSharedCarrier: true,
							firstName: 'Mallory',
						}),
					),
				],
				[
					'carrier.updateStatus',
					await outcome(
						carrierAppA.call(
							'carrier',
							'updateStatus',
							A.carrierId,
							BLOCKED,
						),
					),
				],
			];

			expect({
				results,
				saved: await savedCarrier(A.carrierId),
			}).toEqual({
				results: [
					['updateCarrierStatus Blocked', onlineOrOffline],
					['updateCarrier', 'Not allowed: updateCarrier'],
					[
						'carrier.updateActivity',
						'Not allowed: carrier.updateActivity',
					],
					['carrier.updateById', 'Not allowed: carrier.updateById'],
					['carrier.updateStatus', onlineOrOffline],
				],
				saved: before,
			});
		} finally {
			carrierAppA.close();
		}
	});

	it('lets an admin unblock and reactivate carrier A, and A then goes Online and Offline (the carrier app)', async () => {
		const A = await carrierWithLogin();
		const adminToken = await defaultAdminToken();
		const admin = new PyroClient({ token: adminToken });
		const carrierAppA = new PyroClient({ token: A.token });

		try {
			await admin.call('carrier', 'updateStatus', A.carrierId, BLOCKED);
			await admin.call('carrier', 'updateActivity', A.carrierId, false);

			// the admin app: unblock (carrier-info) and reactivate (carrier-edit)
			const unblocked = await admin.call(
				'carrier',
				'updateStatus',
				A.carrierId,
				OFFLINE,
			);
			expect(unblocked.status).toBe(OFFLINE);
			await admin.call('carrier', 'updateById', A.carrierId, {
				isActive: true,
			});
			expect(await savedCarrier(A.carrierId)).toMatchObject({
				status: OFFLINE,
				isActive: true,
			});
			expect(await activeCarrierIds(adminToken)).toContain(A.carrierId);

			// the carrier app's "start working" and "stop working"
			const online = await carrierAppA.call(
				'carrier',
				'updateStatus',
				A.carrierId,
				ONLINE,
			);
			expect(online.status).toBe(ONLINE);
			const offline = await carrierAppA.call(
				'carrier',
				'updateStatus',
				A.carrierId,
				OFFLINE,
			);
			expect(offline.status).toBe(OFFLINE);

			// the GraphQL updateCarrierStatus of its own record too
			expect(
				await gqlOutcome(
					mutations.updateCarrierStatus,
					{ id: A.carrierId, status: 'Online' },
					A.token,
				),
			).toBe('done');
			expect((await savedCarrier(A.carrierId)).status).toBe(ONLINE);

			// an admin blocks a working carrier, and unblocks it again
			await admin.call('carrier', 'updateStatus', A.carrierId, BLOCKED);
			expect(
				await outcome(
					carrierAppA.call(
						'carrier',
						'updateStatus',
						A.carrierId,
						OFFLINE,
					),
				),
			).toBe(blocked(A.carrierId));
			expect(
				await gqlOutcome(
					mutations.updateCarrierStatus,
					{ id: A.carrierId, status: 'Online' },
					adminToken,
				),
			).toBe('done');
			expect(await savedCarrier(A.carrierId)).toMatchObject({
				status: ONLINE,
				isActive: true,
				numberOfDeliveries: 0,
				isSharedCarrier: false,
			});
		} finally {
			admin.close();
			carrierAppA.close();
		}
	});

	/**
	 * cancelDelivery gives a carrier's orders back and sets the carrier
	 * Online. The admin app calls it to free the orders of a carrier it
	 * blocked (carrier-orders-status), the carrier app for its own orders
	 * (drive-to-warehouse). The Online write used to unblock the carrier when
	 * the admin called it, and to fail a carrier login after its orders were
	 * already given back (T-3014).
	 */
	describe("cancelDelivery of a carrier's order", () => {
		/** OrderCarrierStatus.NoCarrier / CarrierSelectedOrder */
		const NO_CARRIER = 0;
		const CARRIER_SELECTED_ORDER = 1;
		/** OrderWarehouseStatus.PackagingFinished */
		const PACKAGING_FINISHED = 6;

		let shop: PyroClient;
		let admin: PyroClient;
		let warehouseId: string;
		let productId: string;
		let customerId: string;

		/**
		 * A customer's delivery order the store has packed: an order the
		 * carrier app offers to carriers.
		 */
		async function packedOrder(): Promise<string> {
			const order = await shop.call<{ _id: string }>(
				'warehouse-orders',
				'create',
				{
					warehouseId,
					userId: customerId,
					products: [{ productId, count: 1 }],
				},
			);

			await admin.call(
				'order',
				'updateWarehouseStatus',
				order._id,
				PACKAGING_FINISHED,
			);

			return order._id;
		}

		/** The carrier of an order, from the database. */
		async function savedOrder(orderId: string) {
			const order = await mongo
				.db(DB_NAME)
				.collection('orders')
				.findOne({ _id: new ObjectId(orderId) });

			return {
				carrier: order!.carrier == null ? null : String(order!.carrier),
				carrierStatus: order!.carrierStatus,
			};
		}

		/** Carrier A takes a packed order in the carrier app. */
		async function carrierWithOrder() {
			const A = await carrierWithLogin();
			const orderId = await packedOrder();
			const carrierAppA = new PyroClient({ token: A.token });

			await carrierAppA.call(
				'carrier-orders',
				'selectedForDelivery',
				A.carrierId,
				[orderId],
			);
			expect(await savedOrder(orderId)).toEqual({
				carrier: A.carrierId,
				carrierStatus: CARRIER_SELECTED_ORDER,
			});

			return { ...A, orderId, carrierAppA };
		}

		/** The carrier status cancelDelivery answers, or its error message. */
		const cancelOutcome = (call: Promise<{ status: number }>) =>
			call.then(
				(carrier) => `done: status ${carrier.status}`,
				(err: Error) => err.message,
			);

		beforeAll(async () => {
			// order calls need a login (T-3089): the fixtures are made by an admin,
			// which may order for any customer
			shop = new PyroClient({ token: await defaultAdminToken() });
			admin = new PyroClient({ token: await defaultAdminToken() });

			const warehouse = await createWarehouse();
			const product = await createProduct();
			await addProductToWarehouse(warehouse.id, product.id, 50, 1200);
			warehouseId = warehouse.id;
			productId = product.id;

			const customer = await shop.call<{ _id: string }>(
				'user-auth',
				'register',
				{
					user: {
						email: `admin_block_${unique()}@example.com`,
						firstName: 'Admin',
						lastName: 'Block',
						apartment: '1',
						geoLocation: geoLocation(),
					},
					password: 'admin-block-password',
				},
			);
			customerId = customer._id;
		});

		afterAll(() => {
			shop?.close();
			admin?.close();
		});

		it.each([
			['the admin app', 'admin'],
			["carrier A's own app", 'carrier A'],
		])(
			'frees the order of a blocked carrier A when %s cancels the delivery, and A stays Blocked',
			async (_label, caller) => {
				const A = await carrierWithOrder();

				try {
					// the admin app blocks A, then frees A's order
					await admin.call(
						'carrier',
						'updateStatus',
						A.carrierId,
						BLOCKED,
					);

					const client = caller === 'admin' ? admin : A.carrierAppA;

					expect({
						result: await cancelOutcome(
							client.call(
								'carrier-orders',
								'cancelDelivery',
								A.carrierId,
								[A.orderId],
							),
						),
						order: await savedOrder(A.orderId),
						status: (await savedCarrier(A.carrierId)).status,
					}).toEqual({
						result: `done: status ${BLOCKED}`,
						order: { carrier: null, carrierStatus: NO_CARRIER },
						status: BLOCKED,
					});
				} finally {
					A.carrierAppA.close();
				}
			},
		);

		it("sets carrier A Online when A's own app cancels a delivery while A is not blocked", async () => {
			const A = await carrierWithOrder();

			try {
				// new carriers start offline
				expect((await savedCarrier(A.carrierId)).status).toBe(OFFLINE);

				expect(
					await cancelOutcome(
						A.carrierAppA.call(
							'carrier-orders',
							'cancelDelivery',
							A.carrierId,
							[A.orderId],
						),
					),
				).toBe(`done: status ${ONLINE}`);
				expect(await savedOrder(A.orderId)).toEqual({
					carrier: null,
					carrierStatus: NO_CARRIER,
				});
				expect((await savedCarrier(A.carrierId)).status).toBe(ONLINE);
			} finally {
				A.carrierAppA.close();
			}
		});
	});
});
