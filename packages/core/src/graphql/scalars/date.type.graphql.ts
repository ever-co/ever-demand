import { GraphQLError, GraphQLScalarType, print, ValueNode } from 'graphql';
import { Kind } from 'graphql/language';

/** The date of a literal, or a validation error when it is no valid date. */
function literalDate(value: string | number, ast: ValueNode): Date {
	const date = new Date(value);

	if (Number.isNaN(date.getTime())) {
		throw new GraphQLError(
			`Date cannot represent an invalid date: ${print(ast)}`,
			{ nodes: ast },
		);
	}

	return date;
}

export const DateScalar = new GraphQLScalarType({
	name: 'Date',
	parseValue(value: string | number | Date) {
		return new Date(value); // value from the client
	},
	serialize(value: { getTime: () => void }) {
		return value.getTime(); // value sent to the client
	},
	// A date written in the query itself. A literal `null` never gets here:
	// graphql-js passes it on as `null` ("clear the date"), so anything else
	// that is no date fails the request instead of turning into `null`.
	parseLiteral(ast) {
		if (ast.kind === Kind.STRING) {
			return literalDate(ast.value, ast);
		}

		if (ast.kind === Kind.INT) {
			// the digits of the literal as a string: epoch milliseconds
			return literalDate(Number(ast.value), ast);
		}

		throw new GraphQLError(
			`Date cannot represent a non string or integer value: ${print(ast)}`,
			{ nodes: ast },
		);
	},
});
