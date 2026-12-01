import { MongoClient, ObjectId } from 'mongodb';
import {
	ANONYMOUS,
	createCarrier,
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
 * A carrier login (the carrier app) changes its own carrier record only.
 * Carrier B's login used to block carrier A, set it inactive, move it, change
 * its email, username and devices, and change its password: the carrier
 * listeners over socket.io (updateStatus, updateActivity, updateEmail,
 * updateGeoLocation, updateById) and the GraphQL updateCarrier,
 * updateCarrierStatus, updateCarrierEmail and updateCarrierPassword checked
 * the role only, never the carrier id (T-2996). updateCarrierEmail read an
 * argument the schema does not have, so it never found the carrier. Admins
 * still change every carrier of their tenant, and a store login still edits
 * carriers with updateCarrier (the merchant app).
 *
 * The calls go through the socket.io routers and the GraphQL API the apps
 * use, with each login; the database is the judge.
 */
describe("a carrier login and another carrier's record", () => {
	/** CarrierStatus.Online / Offline / Blocked */
	const ONLINE = 0;
	const OFFLINE = 1;
	const BLOCKED = 2;
	const PASSWORD = 'carrier-password';

	let mongo: MongoClient;

	/** Logs a carrier in; the token, or null when the login is refused. */
	async function login(
		username: string,
		password = PASSWORD,
	): Promise<string | null> {
		const { carrierLogin } = await gqlData<{
			carrierLogin: { token: string } | null;
		}>(
			`mutation Login($username: String!, $password: String!) {
				carrierLogin(username: $username, password: $password) { token }
			}`,
			{ username, password },
			ANONYMOUS,
		);

		return carrierLogin?.token ?? null;
	}

	/** A new carrier and its login token. */
	async function carrierWithLogin() {
		const carrier = await createCarrier();
		const token = await login(carrier.username);

		if (!token) {
			throw new Error(`carrier ${carrier.username} could not log in`);
		}

		return { carrierId: carrier.id, username: carrier.username, token };
	}

	/** What the carrier writes change on a carrier, from the database. */
	async function savedCarrier(carrierId: string) {
		const carrier = await mongo
			.db(DB_NAME)
			.collection('carriers')
			.findOne({ _id: new ObjectId(carrierId) });

		return {
			firstName: carrier!.firstName,
			lastName: carrier!.lastName,
			username: carrier!.username,
			email: carrier!.email ?? null,
			status: carrier!.status,
			isActive: carrier!.isActive,
			coordinates: carrier!.geoLocation?.loc?.coordinates ?? null,
			devicesIds: (carrier!.devicesIds ?? []).map(String),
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

	const mutations = {
		updateCarrier: `mutation U($id: String!, $updateInput: CarrierUpdateInput!) {
			updateCarrier(id: $id, updateInput: $updateInput) { id }
		}`,
		updateCarrierStatus: `mutation S($id: String!, $status: CarrierStatus) {
			updateCarrierStatus(id: $id, status: $status) { id }
		}`,
		updateCarrierEmail: `mutation E($id: String!, $email: String!) {
			updateCarrierEmail(id: $id, email: $email) { id email }
		}`,
		updateCarrierPassword: `mutation P($id: String!, $password: CarrierPasswordUpdateInput!) {
			updateCarrierPassword(id: $id, password: $password)
		}`,
	};

	/** A location away from the one carriers are created with. */
	const elsewhere = () => geoLocation([23.4, 42.75], '99');

	beforeAll(async () => {
		mongo = await MongoClient.connect(MONGO_URL);
	});

	afterAll(async () => {
		await mongo?.close();
	});

	it("refuses every write of carrier B's login on carrier A's record, and carrier A stays the same", async () => {
		const A = await carrierWithLogin();
		const B = await carrierWithLogin();
		const admin = new PyroClient({ token: await defaultAdminToken() });
		const carrierAppB = new PyroClient({ token: B.token });

		try {
			// carrier A has a device (its push channel) and an email
			await admin.call('carrier', 'updateById', A.carrierId, {
				devicesIds: [new ObjectId().toHexString()],
				email: `carrier_a_${unique()}@example.com`,
			});

			const before = await savedCarrier(A.carrierId);

			const socket: [string, unknown[]][] = [
				['updateStatus', [A.carrierId, BLOCKED]],
				['updateActivity', [A.carrierId, false]],
				[
					'updateEmail',
					[A.carrierId, `mallory_${unique()}@example.com`],
				],
				['updateGeoLocation', [A.carrierId, elsewhere()]],
				[
					'updateById',
					[
						A.carrierId,
						{
							username: `mallory_${unique()}`,
							firstName: 'Mallory',
							devicesIds: [],
						},
					],
				],
			];

			const results: [string, string][] = [];

			for (const [method, args] of socket) {
				results.push([
					`carrier.${method}`,
					await outcome(carrierAppB.call('carrier', method, ...args)),
				]);
			}

			const graphql: [keyof typeof mutations, Record<string, unknown>][] =
				[
					[
						'updateCarrier',
						{
							id: A.carrierId,
							updateInput: {
								username: `mallory_${unique()}`,
								firstName: 'Mallory',
								status: BLOCKED,
								isActive: false,
								devicesIds: [],
							},
						},
					],
					[
						'updateCarrierStatus',
						{ id: A.carrierId, status: 'Blocked' },
					],
					[
						'updateCarrierEmail',
						{
							id: A.carrierId,
							email: `mallory_${unique()}@example.com`,
						},
					],
					[
						'updateCarrierPassword',
						{
							id: A.carrierId,
							// every carrier of the suite starts with this password
							password: {
								current: PASSWORD,
								new: 'mallory-password',
							},
						},
					],
				];

			for (const [op, variables] of graphql) {
				results.push([
					op,
					await gqlOutcome(mutations[op], variables, B.token),
				]);
			}

			expect(results).toEqual([
				['carrier.updateStatus', 'Not allowed: carrier.updateStatus'],
				[
					'carrier.updateActivity',
					'Not allowed: carrier.updateActivity',
				],
				['carrier.updateEmail', 'Not allowed: carrier.updateEmail'],
				[
					'carrier.updateGeoLocation',
					'Not allowed: carrier.updateGeoLocation',
				],
				['carrier.updateById', 'Not allowed: carrier.updateById'],
				['updateCarrier', 'Not allowed: updateCarrier'],
				['updateCarrierStatus', 'Not allowed: updateCarrierStatus'],
				['updateCarrierEmail', 'Not allowed: updateCarrierEmail'],
				['updateCarrierPassword', 'Not allowed: updateCarrierPassword'],
			]);

			expect(await savedCarrier(A.carrierId)).toEqual(before);
			expect(before).toMatchObject({
				username: A.username,
				firstName: 'Carl',
				// new carriers start offline
				status: OFFLINE,
				isActive: true,
			});
			expect(before.devicesIds).toHaveLength(1);
			// carrier A still logs in with its own username and password
			expect(await login(A.username)).toEqual(expect.any(String));
		} finally {
			admin.close();
			carrierAppB.close();
		}
	});

	it("lets carrier A's login (the carrier app) change its own status, location, email and password", async () => {
		const A = await carrierWithLogin();
		const carrierAppA = new PyroClient({ token: A.token });
		const email = `carrier_a_${unique()}@example.com`;

		try {
			// the carrier app's "start working", "stop working" and again
			const online = await carrierAppA.call(
				'carrier',
				'updateStatus',
				A.carrierId,
				ONLINE,
			);
			expect(online.status).toBe(ONLINE);
			await carrierAppA.call(
				'carrier',
				'updateStatus',
				A.carrierId,
				OFFLINE,
			);
			expect((await savedCarrier(A.carrierId)).status).toBe(OFFLINE);
			await carrierAppA.call(
				'carrier',
				'updateStatus',
				A.carrierId,
				ONLINE,
			);
			await carrierAppA.call(
				'carrier',
				'updateGeoLocation',
				A.carrierId,
				elsewhere(),
			);

			expect(
				await gql(
					mutations.updateCarrierEmail,
					{ id: A.carrierId, email },
					A.token,
				),
			).toMatchObject({
				data: { updateCarrierEmail: { id: A.carrierId, email } },
			});
			expect(
				await gqlOutcome(
					mutations.updateCarrierPassword,
					{
						id: A.carrierId,
						password: {
							current: PASSWORD,
							new: 'carrier-password-2',
						},
					},
					A.token,
				),
			).toBe('done');

			expect(await savedCarrier(A.carrierId)).toMatchObject({
				username: A.username,
				email,
				status: ONLINE,
				isActive: true,
				coordinates: [23.4, 42.75],
			});
			expect(await login(A.username, 'carrier-password-2')).toEqual(
				expect.any(String),
			);
			expect(await login(A.username)).toBeNull();
		} finally {
			carrierAppA.close();
		}
	});

	it("lets an admin change carrier A's record", async () => {
		const A = await carrierWithLogin();
		const adminToken = await defaultAdminToken();
		const admin = new PyroClient({ token: adminToken });
		const deviceId = new ObjectId().toHexString();
		const socketEmail = `carrier_a_${unique()}@example.com`;
		const graphqlEmail = `carrier_a_${unique()}@example.com`;

		try {
			await admin.call('carrier', 'updateStatus', A.carrierId, BLOCKED);
			await admin.call('carrier', 'updateActivity', A.carrierId, false);
			await admin.call(
				'carrier',
				'updateEmail',
				A.carrierId,
				socketEmail,
			);
			expect((await savedCarrier(A.carrierId)).email).toBe(socketEmail);
			await admin.call(
				'carrier',
				'updateGeoLocation',
				A.carrierId,
				elsewhere(),
			);
			await admin.call('carrier', 'updateById', A.carrierId, {
				firstName: 'Carla',
				devicesIds: [deviceId],
			});

			expect(
				await gqlOutcome(
					mutations.updateCarrier,
					{ id: A.carrierId, updateInput: { lastName: 'Courier' } },
					adminToken,
				),
			).toBe('done');
			expect(
				await gqlOutcome(
					mutations.updateCarrierEmail,
					{ id: A.carrierId, email: graphqlEmail },
					adminToken,
				),
			).toBe('done');

			expect(await savedCarrier(A.carrierId)).toEqual({
				firstName: 'Carla',
				lastName: 'Courier',
				username: A.username,
				email: graphqlEmail,
				status: BLOCKED,
				isActive: false,
				coordinates: [23.4, 42.75],
				devicesIds: [deviceId],
			});
		} finally {
			admin.close();
		}
	});

	it('lets a store login edit its own carrier with updateCarrier (the merchant app), but not over the carrier listeners', async () => {
		const A = await carrierWithLogin();
		// its own carrier, assigned by an admin (T-3002, T-3025):
		// carrier-record-own-store.e2e-spec.ts
		const warehouse = await createWarehouse(undefined, {
			hasRestrictedCarriers: true,
			carriersIds: [A.carrierId],
		});
		const { warehouseLogin } = await gqlData<{
			warehouseLogin: { token: string };
		}>(
			`mutation Login($username: String!) {
				warehouseLogin(username: $username, password: "store-password") { token }
			}`,
			{ username: warehouse.username },
			ANONYMOUS,
		);
		const merchantApp = new PyroClient({ token: warehouseLogin.token });

		try {
			expect(
				await gqlOutcome(
					mutations.updateCarrier,
					{ id: A.carrierId, updateInput: { firstName: 'Carlo' } },
					warehouseLogin.token,
				),
			).toBe('done');
			// the merchant app does not call these
			expect(
				await outcome(
					merchantApp.call(
						'carrier',
						'updateStatus',
						A.carrierId,
						BLOCKED,
					),
				),
			).toBe('Not allowed: carrier.updateStatus');

			expect(await savedCarrier(A.carrierId)).toMatchObject({
				firstName: 'Carlo',
				status: OFFLINE,
			});
		} finally {
			merchantApp.close();
		}
	});
});
