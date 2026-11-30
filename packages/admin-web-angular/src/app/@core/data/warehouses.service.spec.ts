import { TestBed } from '@angular/core/testing';
import { Apollo } from 'apollo-angular';
import { ApolloTestingController } from 'apollo-angular/testing';
import { firstValueFrom } from 'rxjs';
import Warehouse from '@modules/server.common/entities/Warehouse';
import {
	expectOperation,
	setupApolloTesting,
} from '../../../testing/apollo-testing';
import { DEFAULT_OPTIONS } from '../../graphql/graphql.providers';
import { WarehousesService } from './warehouses.service';

describe('WarehousesService (GraphQL)', () => {
	let service: WarehousesService;
	let controller: ApolloTestingController;

	beforeEach(() => {
		({ controller } = setupApolloTesting([WarehousesService]));
		service = TestBed.inject(WarehousesService);
	});

	afterEach(() => controller.verify());

	it('hasExistingStores() asks the API and unwraps the flag', async () => {
		const result = firstValueFrom(service.hasExistingStores());
		(await expectOperation(controller, 'HasExistingStores')).flush({
			data: { hasExistingStores: true },
		});
		await expect(result).resolves.toBe(true);
	});

	it('getStores() sends the paging options and maps to Warehouse entities', async () => {
		const result = firstValueFrom(
			service.getStores({ skip: 10, limit: 5 }),
		);
		const op = await expectOperation(controller, 'AllWarehouses');
		expect(op.operation.variables).toEqual({
			pagingOptions: { skip: 10, limit: 5 },
		});

		op.flush({
			data: {
				warehouses: [
					{
						_id: 'w1',
						_createdAt: '2026-11-01T00:00:00.000Z',
						name: 'Store 1',
						contactEmail: 'store@ever.co',
						contactPhone: '123',
						logo: 'http://logo/1.png',
						username: 'store1',
						usedCarriersIds: [],
						carriersIds: [],
						geoLocation: {
							city: 'Sofia',
							streetAddress: 'Vitosha',
							house: '1',
						},
					},
				],
			},
		});

		const stores = await result;
		expect(stores).toHaveLength(1);
		expect(stores[0]).toBeInstanceOf(Warehouse);
		expect(stores[0].name).toBe('Store 1');
		expect(stores[0].geoLocation.city).toBe('Sofia');
	});

	it('getCountExistingCustomers() unwraps total and perStore', async () => {
		const result = firstValueFrom(service.getCountExistingCustomers());
		(await expectOperation(controller, 'GetCountExistingCustomers')).flush({
			data: {
				getCountExistingCustomers: {
					total: 6,
					perStore: [{ storeId: 'w1', customersCount: 6 }],
				},
			},
		});
		await expect(result).resolves.toEqual({
			total: 6,
			perStore: [{ storeId: 'w1', customersCount: 6 }],
		});
	});

	it('removeByIds() sends the ids', async () => {
		const result = firstValueFrom(service.removeByIds(['w1', 'w2']));
		const op = await expectOperation(controller, 'RemoveByIds');
		expect(op.operation.variables).toEqual({ ids: ['w1', 'w2'] });
		op.flush({ data: { removeWarehousesByIds: null } });
		await expect(result).resolves.toBeTruthy();
	});

	it('removeProductsById() sends the store id and the product ids of removeWarehouseProducts', async () => {
		const result = firstValueFrom(
			service.removeProductsById('w1', ['p1', 'p2']),
		);
		const op = await expectOperation(controller, 'RemoveProductsByIds');
		expect(op.operation.variables).toEqual({
			warehouseId: 'w1',
			productsIds: ['p1', 'p2'],
		});
		op.flush({ data: { removeWarehouseProducts: true } });
		await expect(result).resolves.toMatchObject({
			data: { removeWarehouseProducts: true },
		});
	});

	it('removeProductsById() fails when the server refuses, with the app mutate errorPolicy "all"', async () => {
		// the app's defaults (graphql.providers.ts): a refused mutation
		// resolves with the errors instead of failing
		const apollo = TestBed.inject(Apollo);
		apollo.client.defaultOptions = {
			...apollo.client.defaultOptions,
			mutate: { ...DEFAULT_OPTIONS.mutate, fetchPolicy: 'no-cache' },
		} as any;

		const result = firstValueFrom(
			service.removeProductsById('w1', ['not-an-id']),
		);
		const op = await expectOperation(controller, 'RemoveProductsByIds');
		op.flush({
			errors: [{ message: 'There is no product with the id not-an-id!' }],
		});

		await expect(result).rejects.toThrow(
			'There is no product with the id not-an-id!',
		);
	});
});
