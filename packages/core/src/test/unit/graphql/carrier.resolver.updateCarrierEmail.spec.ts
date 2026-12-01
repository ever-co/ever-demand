import 'reflect-metadata';

// Keep the heavy service graph (mongoose models, env, router wiring) out of
// this unit test: only `updateCarrierEmail()` is exercised, against a stub.
jest.mock('../../../services/carriers', () => ({ CarriersService: class {} }));
jest.mock('../../../services/devices', () => ({ DevicesService: class {} }));
jest.mock('../../../services/warehouses', () => ({
	WarehousesCarriersService: class {},
}));

import { CarrierResolver } from '../../../graphql/carriers/carrier.resolver';

describe('CarrierResolver.updateCarrierEmail (T-2996)', () => {
	it('changes the email of the carrier the `id` argument names, as the schema calls it', async () => {
		const updateEmail = jest.fn(async (id: string, email: string) => ({
			id,
			email,
		}));
		const resolver = new CarrierResolver(
			{ updateEmail } as any,
			{} as any,
			{} as any,
		);

		// the arguments as GraphQL passes them: by their schema names
		// (updateCarrierEmail(id: String!, email: String!)); GraphQLAccessGuard
		// checks a carrier login against the same `id`
		const args: Record<string, unknown> = {
			id: 'carrier-1',
			email: 'carrier@example.com',
		};

		await expect(
			resolver.updateCarrierEmail(undefined, args as any),
		).resolves.toEqual({ id: 'carrier-1', email: 'carrier@example.com' });
		expect(updateEmail.mock.calls).toEqual([
			['carrier-1', 'carrier@example.com'],
		]);
	});
});
