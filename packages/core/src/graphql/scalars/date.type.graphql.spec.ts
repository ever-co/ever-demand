import {
	graphql,
	GraphQLObjectType,
	GraphQLSchema,
	GraphQLString,
	parseValue as parseValueNode,
} from 'graphql';

// Jest resolves './date.type.graphql' to the schema file of that name next to
// the module, so the module is required by its full file name.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { DateScalar } =
	require('./date.type.graphql.ts') as typeof import('./date.type.graphql');

/**
 * A date written inline in a query (a literal, not a variable) goes through
 * parseLiteral. It must reach the resolver as that date, and a value that is
 * no date must fail the request instead of turning into `null`, which the
 * promotion update reads as "clear this date".
 */
describe('Date scalar', () => {
	const ISO = '2026-12-31T00:00:00.000Z';
	const EPOCH = Date.parse(ISO);

	describe('parseLiteral', () => {
		const parseLiteral = (literal: string) =>
			DateScalar.parseLiteral(parseValueNode(literal), undefined);

		it('parses an ISO date string', () => {
			const date = parseLiteral(`"${ISO}"`);

			expect(date).toBeInstanceOf(Date);
			expect((date as Date).toISOString()).toBe(ISO);
		});

		it('parses a date-only string like a variable does', () => {
			expect((parseLiteral('"2026-12-31"') as Date).toISOString()).toBe(
				(DateScalar.parseValue('2026-12-31') as Date).toISOString(),
			);
		});

		it('parses an epoch number in milliseconds', () => {
			const date = parseLiteral(String(EPOCH));

			expect(date).toBeInstanceOf(Date);
			expect((date as Date).toISOString()).toBe(ISO);
		});

		it.each([
			['a string that is no date', '"not a date"'],
			['an empty string', '""'],
			['an epoch number out of range', '9000000000000000000'],
		])('refuses %s', (_name, literal) => {
			expect(() => parseLiteral(literal)).toThrow(
				'Date cannot represent an invalid date',
			);
		});

		it.each([
			['a boolean', 'true'],
			['a float', '1.5'],
			['an object', '{ at: "2026-12-31" }'],
			['a list', `["${ISO}"]`],
			['an enum value', 'TODAY'],
		])('refuses %s', (_name, literal) => {
			expect(() => parseLiteral(literal)).toThrow(
				'Date cannot represent a non string or integer value',
			);
		});
	});

	describe('in a query', () => {
		// Echoes what the resolver receives for a Date argument.
		const schema = new GraphQLSchema({
			query: new GraphQLObjectType({
				name: 'Query',
				fields: {
					echo: {
						type: GraphQLString,
						args: { at: { type: DateScalar } },
						resolve: (_root, { at }) =>
							at === undefined
								? 'undefined'
								: at === null
									? 'null'
									: (at as Date).toISOString(),
					},
				},
			}),
		});

		const run = (
			source: string,
			variableValues?: Record<string, unknown>,
		) => graphql({ schema, source, variableValues });

		it('passes an inline date string to the resolver as that date', async () => {
			const res = await run(`{ echo(at: "${ISO}") }`);

			expect(res.errors).toBeUndefined();
			expect(res.data?.echo).toBe(ISO);
		});

		it('passes an inline epoch number to the resolver as that date', async () => {
			const res = await run(`{ echo(at: ${EPOCH}) }`);

			expect(res.errors).toBeUndefined();
			expect(res.data?.echo).toBe(ISO);
		});

		it.each([
			['a bad string', '"garbage"'],
			['a boolean', 'false'],
		])(
			'fails the request on an inline %s and never runs the resolver',
			async (_name, literal) => {
				const res = await run(`{ echo(at: ${literal}) }`);

				expect(res.data).toBeUndefined();
				expect(res.errors?.[0]?.message).toContain(
					'Date cannot represent',
				);
			},
		);

		it('still passes an inline null as null (clears the date)', async () => {
			const res = await run('{ echo(at: null) }');

			expect(res.errors).toBeUndefined();
			expect(res.data?.echo).toBe('null');
		});

		it('keeps a date sent as a variable working', async () => {
			const res = await run('query Q($at: Date) { echo(at: $at) }', {
				at: ISO,
			});

			expect(res.errors).toBeUndefined();
			expect(res.data?.echo).toBe(ISO);
		});
	});
});
