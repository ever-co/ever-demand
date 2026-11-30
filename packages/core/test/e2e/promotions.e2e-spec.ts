import { MongoClient, ObjectId } from 'mongodb';
import { createProduct, createWarehouse, gql, unique } from './helpers';
import { DB_NAME, MONGO_URL } from './server';

/**
 * Promotion writes through the GraphQL API the merchant app uses: a negative
 * price, an end before the start or an unparseable date is refused with an
 * error and nothing is stored, while valid creates and partial updates keep
 * working. The database is the judge.
 */
describe('promotions: server-side checks of price and active dates', () => {
	const CREATE = `mutation C($p: PromotionInput) { createPromotion(createInput: $p) { _id } }`;
	const UPDATE = `mutation U($id: String, $p: PromotionInput) { updatePromotion(id: $id, updateInput: $p) { _id } }`;
	const FROM = '2026-12-10T00:00:00.000Z';
	const TO = '2026-12-20T00:00:00.000Z';

	let mongo: MongoClient;
	let storeId: string;
	let productId: string;

	const promotions = () => mongo.db(DB_NAME).collection('promotions');

	function input(title: string, extra: Record<string, unknown> = {}) {
		return {
			title: [{ locale: 'en-US', value: title }],
			warehouse: { _id: storeId },
			product: productId,
			active: true,
			purchasesCount: 0,
			promoPrice: 9,
			...extra,
		};
	}

	/** A valid promotion created through the API; returns its id. */
	async function created(extra: Record<string, unknown> = {}) {
		const res = await gql(CREATE, { p: input(`Promo ${unique()}`, extra) });
		expect(res.errors).toBeUndefined();
		return res.data.createPromotion._id as string;
	}

	function stored(id: string) {
		return promotions().findOne({ _id: new ObjectId(id) });
	}

	beforeAll(async () => {
		mongo = await MongoClient.connect(MONGO_URL);
		storeId = (await createWarehouse()).id;
		productId = (await createProduct()).id;
	});

	afterAll(async () => {
		await mongo?.close();
	});

	describe('createPromotion', () => {
		it.each([
			['a negative price', { promoPrice: -5 }, 'Invalid promo price'],
			[
				'an end before the start',
				{ activeFrom: TO, activeTo: FROM },
				'Invalid active period',
			],
			[
				'an unparseable date',
				{ activeFrom: 'not a date' },
				'Invalid activeFrom',
			],
		])(
			'refuses %s with an error and stores nothing',
			async (_name, extra, error) => {
				const title = `Bad ${unique()}`;
				const res = await gql(CREATE, { p: input(title, extra) });

				expect(res.errors?.[0]?.message).toContain(error);
				expect(
					await promotions().countDocuments({ 'title.value': title }),
				).toBe(0);
			},
		);

		it('stores a valid promotion and answers with its id', async () => {
			const id = await created({
				promoPrice: 0,
				activeFrom: FROM,
				activeTo: FROM,
			});

			expect((await stored(id))?.promoPrice).toBe(0);
		});
	});

	describe('updatePromotion', () => {
		it.each([
			['a negative price', { promoPrice: -1 }, 'Invalid promo price'],
			[
				'an end before the stored start',
				{ activeTo: '2026-12-01T00:00:00.000Z' },
				'Invalid active period',
			],
			[
				'a start after the stored end',
				{ activeFrom: '2026-12-25T00:00:00.000Z' },
				'Invalid active period',
			],
			[
				'an unparseable date',
				{ activeTo: 'garbage' },
				'Invalid activeTo',
			],
		])(
			'refuses %s and keeps the stored promotion',
			async (_name, update, error) => {
				const id = await created({ activeFrom: FROM, activeTo: TO });
				const res = await gql(UPDATE, { id, p: update });

				expect(res.errors?.[0]?.message).toContain(error);

				const promotion = await stored(id);
				expect(promotion?.promoPrice).toBe(9);
				expect(promotion?.activeFrom.toISOString()).toBe(FROM);
				expect(promotion?.activeTo.toISOString()).toBe(TO);
			},
		);

		it('keeps partial updates of the price or of one date working', async () => {
			const id = await created({ activeFrom: FROM, activeTo: TO });

			expect(
				(await gql(UPDATE, { id, p: { promoPrice: 4.5 } })).errors,
			).toBeUndefined();
			expect(
				(
					await gql(UPDATE, {
						id,
						p: { activeTo: '2026-12-31T00:00:00.000Z' },
					})
				).errors,
			).toBeUndefined();

			const promotion = await stored(id);
			expect(promotion?.promoPrice).toBe(4.5);
			expect(promotion?.activeFrom.toISOString()).toBe(FROM);
			expect(promotion?.activeTo.toISOString()).toBe(
				'2026-12-31T00:00:00.000Z',
			);
		});

		it('sets the start of a promotion that has no end', async () => {
			const id = await created();

			expect(
				(await gql(UPDATE, { id, p: { activeFrom: FROM } })).errors,
			).toBeUndefined();
			expect((await stored(id))?.activeFrom.toISOString()).toBe(FROM);
		});

		it('keeps the full update of the merchant app working', async () => {
			const id = await created({ activeFrom: FROM, activeTo: TO });
			const res = await gql(UPDATE, {
				id,
				p: input(`Edited ${unique()}`, {
					image: '',
					promoPrice: 7,
					activeFrom: '2026-12-11T09:30:00.000Z',
					activeTo: '2026-12-25T09:30:00.000Z',
				}),
			});

			expect(res.errors).toBeUndefined();
			expect((await stored(id))?.promoPrice).toBe(7);
		});

		it('never leaves a reversed window after overlapping one-sided edits', async () => {
			const id = await created({ activeFrom: FROM, activeTo: TO });

			await Promise.all([
				gql(UPDATE, {
					id,
					p: { activeFrom: '2026-12-18T00:00:00.000Z' },
				}),
				gql(UPDATE, {
					id,
					p: { activeTo: '2026-12-12T00:00:00.000Z' },
				}),
			]);

			const promotion = await stored(id);
			expect(promotion?.activeTo.getTime()).toBeGreaterThanOrEqual(
				promotion?.activeFrom.getTime(),
			);
		});
	});

	/**
	 * A date written in the query itself (a literal, not a variable) is
	 * stored like the same date sent as a variable, and a value that is no
	 * date is refused and leaves the stored dates alone: it must never turn
	 * into `null`, which an update reads as "clear this date".
	 */
	describe('updatePromotion with a date written inline', () => {
		const inlineUpdate = (id: string, fields: string) =>
			gql(
				`mutation { updatePromotion(id: ${JSON.stringify(id)}, updateInput: { ${fields} }) { _id } }`,
			);

		it('stores an inline date string', async () => {
			const id = await created({ activeFrom: FROM, activeTo: TO });
			const res = await inlineUpdate(
				id,
				'activeTo: "2026-12-31T00:00:00.000Z"',
			);

			expect(res.errors).toBeUndefined();

			const promotion = await stored(id);
			expect(promotion?.activeFrom.toISOString()).toBe(FROM);
			expect(promotion?.activeTo?.toISOString()).toBe(
				'2026-12-31T00:00:00.000Z',
			);
		});

		it('stores an inline epoch number in milliseconds', async () => {
			const id = await created({ activeFrom: FROM, activeTo: TO });
			const res = await inlineUpdate(
				id,
				`activeTo: ${Date.parse('2026-12-30T00:00:00.000Z')}`,
			);

			expect(res.errors).toBeUndefined();
			expect((await stored(id))?.activeTo?.toISOString()).toBe(
				'2026-12-30T00:00:00.000Z',
			);
		});

		it.each([
			['a string that is no date', 'activeTo: "garbage"'],
			['a boolean', 'activeTo: true'],
		])('refuses %s and keeps the stored dates', async (_name, fields) => {
			const id = await created({ activeFrom: FROM, activeTo: TO });
			const res = await inlineUpdate(id, fields);

			// refused by the schema or by the promotion checks
			expect(res.errors?.[0]?.message).toMatch(
				/Date cannot represent|Invalid activeTo/,
			);

			const promotion = await stored(id);
			expect(promotion?.activeFrom.toISOString()).toBe(FROM);
			expect(promotion?.activeTo?.toISOString()).toBe(TO);
		});

		it('still clears the end on an inline null', async () => {
			const id = await created({ activeFrom: FROM, activeTo: TO });
			const res = await inlineUpdate(id, 'activeTo: null');

			expect(res.errors).toBeUndefined();

			const promotion = await stored(id);
			expect(promotion?.activeFrom.toISOString()).toBe(FROM);
			expect(promotion?.activeTo ?? null).toBeNull();
		});
	});
});
